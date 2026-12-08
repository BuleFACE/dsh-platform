/**
 * B32-I12 · 引擎桥运行时层插件清单（只读）。
 *
 * 口径（台账 §5 · I12 / 设计 v2.5 §3.6-1）：
 *   - 桥把「运行时层里现在到底有哪些包」摊平成一张只读清单：包名、版本、校验值；
 *   - 控制面（platform-core `plugin/`）拿这张清单把插件判成「可用 / 未内置」，
 *     未内置的插件不允许进预设；
 *   - **只读**：不装包、不写盘、不碰 `node_modules` 结构，运行期安装插件不在本批（设计 §3.6-4）。
 *
 * 扫法：`<runtimeDir>/node_modules` 一层 + `@scope/*` 一层，逐个读包自己的 `package.json`。
 * `runtimeDir` 就是 `DSH_RUNTIME_DIR`（rc.3 发行闭包根，见 `config.ts` 的 preset 段）。
 * 校验值取 `package.json` **原始字节**的 sha256：同版本同内容必得同值，控制面登记时存的就是它，
 * 重启后重扫仍可逐字比对（不用包内其它文件，避免把 node 版本/文件时间带进判定）。
 *
 * 扫不动（未配 `DSH_RUNTIME_DIR`、目录不存在、无权读）→ `scanned=false` + 空清单。
 * 这是台账写死的降级口径：由控制面把判定降级为「全部未内置」，
 * **不许**把「空清单」当成「全部可用」。
 */

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, type Dirent } from 'node:fs';
import path from 'node:path';

/** 清单端点路径（`http-server.ts` 只追加一段路由注册，常量归本文件）。 */
export const RUNTIME_CATALOG_PATH = '/v1/runtime/catalog';

/** 清单一条：包名 / 版本 / 校验值（`sha256:<64 hex>`）。 */
export interface RuntimeCatalogEntry {
  name: string;
  version: string;
  checksum: string;
}

/** 扫描结果：`scanned=false` 时 `entries` 必为空，`reason` 说明为什么扫不动。 */
export interface RuntimeCatalogScan {
  scanned: boolean;
  runtimeDir: string;
  entries: RuntimeCatalogEntry[];
  reason?: string;
}

/** 默认上限：运行时闭包撑死几百个包，超过这个数说明扫错目录了，宁可截断也不无限读盘。 */
const DEFAULT_MAX_ENTRIES = 2000;

/** `sha256:<hex>`；空内容也算合法（哈希为空串的摘要），不做特例。 */
export function checksumOf(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 读一个包目录；`package.json` 缺失/不是合法 JSON/不是对象 → 返回 null（跳过该目录，不中断整次扫描）。
 * 包名以 `package.json` 的 `name` 为准，缺失时回落到目录名（`@scope/pkg` 回落成 `pkg` 会失真，
 * 所以 scope 目录下的回落名带上 scope）。
 */
function readPackageEntry(dir: string, fallbackName: string): RuntimeCatalogEntry | null {
  let raw: Buffer;
  try {
    raw = readFileSync(path.join(dir, 'package.json'));
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  const record = isPlainRecord(parsed) ? parsed : {};
  const name = typeof record.name === 'string' && record.name.trim() !== '' ? record.name.trim() : fallbackName;
  const version = typeof record.version === 'string' ? record.version.trim() : '';
  return { name, version, checksum: checksumOf(raw) };
}

/** 目录项是目录或软链都算候选：运行时层用 pnpm 布局时包是软链，`isDirectory()` 对软链为 false。 */
function isPackageDirLike(dirent: { isDirectory(): boolean; isSymbolicLink(): boolean }): boolean {
  return dirent.isDirectory() || dirent.isSymbolicLink();
}

function collectEntries(nodeModules: string, maxEntries: number): RuntimeCatalogEntry[] {
  const byName = new Map<string, RuntimeCatalogEntry>();
  const dirents: Dirent[] = readdirSync(nodeModules, { withFileTypes: true });

  for (const dirent of dirents) {
    if (byName.size >= maxEntries) break;
    const name = dirent.name;
    if (name.startsWith('.')) continue; // .bin / .pnpm 等非包目录
    if (!isPackageDirLike(dirent)) continue;

    const full = path.join(nodeModules, name);
    if (name.startsWith('@')) {
      // scope 目录：下一层才是包
      let scoped: Dirent[];
      try {
        scoped = readdirSync(full, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of scoped) {
        if (byName.size >= maxEntries) break;
        if (!isPackageDirLike(child)) continue;
        const entry = readPackageEntry(path.join(full, child.name), `${name}/${child.name}`);
        if (entry !== null && !byName.has(entry.name)) byName.set(entry.name, entry);
      }
      continue;
    }

    const entry = readPackageEntry(full, name);
    if (entry !== null && !byName.has(entry.name)) byName.set(entry.name, entry);
  }

  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * 扫描运行时层，返回只读清单。
 *
 * `runtimeDir` 为空 → `scanned=false`（未配置，不是「没有插件」）；
 * `<runtimeDir>/node_modules` 不可读 → `scanned=false` + reason；
 * 读到部分包（个别 `package.json` 坏）→ `scanned=true`，坏的那些跳过并在 reason 里留一句。
 */
export function scanRuntimeCatalog(options: {
  runtimeDir: string | undefined;
  maxEntries?: number;
}): RuntimeCatalogScan {
  const runtimeDir = (options.runtimeDir ?? '').trim();
  if (runtimeDir === '') {
    return {
      scanned: false,
      runtimeDir: '',
      entries: [],
      reason: 'DSH_RUNTIME_DIR 未配置：运行时层根未知，清单不可扫',
    };
  }
  const nodeModules = path.join(runtimeDir, 'node_modules');
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  try {
    const entries = collectEntries(nodeModules, maxEntries);
    return { scanned: true, runtimeDir, entries };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      scanned: false,
      runtimeDir,
      entries: [],
      reason: `${nodeModules} 不可读：${message}`,
    };
  }
}
