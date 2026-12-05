import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { RenderProfilePatchResult } from './profile-render.js';
import type { PoolKey } from './sdk-host.js';

/**
 * B30-I10 · 预设 profile patch 落盘与生效判定。
 *
 * 口径（草案 §4.3 I10、决策 D-7/D-8、I01 进程级裁决）：
 *  - 落盘对象：I09 渲染产物 `{ profileName, patchYamlText }`；本模块只做「写到该预设自己的
 *    `cordis.patch.yml` ＋ 版本记录 ＋ 生效判定」，不重新渲染、不查库、不读 env。
 *  - 增量写：文件内属于本预设的受管区段（begin/end 注释标记之间）整体替换；区段之外的手写条目、
 *    注释、无关段逐字保留。按行切片，不做 YAML 反序列化重排，避免改动用户手写内容。
 *  - 版本记录：revision = sha256(渲染产物文本)；受管区段内写回 revision 与 rendered-at 时间戳。
 *    同输入二次落盘：区段内 revision 已一致 → 直接跳过写盘，也不触发重启（幂等，无 diff）。
 *  - 生效路径（I01 裁决）：插件 patch 仅在进程重启后生效，**禁 HMR**。落盘有新变更时，按池键
 *    `(profile, modelRoute)` 回调注入的 `restarter` 定位唯一常驻进程重启；池内无该键时按 I12
 *    既有语义记 `not-in-pool`（下次 acquire 冷启动读新 patch），本模块不自造旁路拉起。
 *  - 失败安全：写前把原文件备份为 `<file>.bak`；新内容先写同目录临时文件再 `rename` 原子替换；
 *    写盘异常时原文件保持不动，临时文件清理。
 *
 * 边界：不导入 `@dsh/shared`（对照 profile-render.ts 文件头口径）；SdkHost 的接线归 I13，
 * 本条只定义回调面，不改 `sdk-host.ts` / `runner.ts` / `http-server.ts` / `main.ts`。
 */

/** 落盘请求：I09 渲染产物 ＋ 进程池键所需的模型路由（profile 取渲染产物的 profileName）。 */
export interface PersistPatchRequest {
  readonly result: RenderProfilePatchResult;
  /** 模型路由标识：进 I12 池键 `modelRoute`，与 profile 共同定位唯一常驻进程。 */
  readonly modelRoute: string;
}

/** 重启动作结果：`restarted`＝按池键定位到进程并已触发重启；`not-in-pool`＝池内无该键（不旁路）。 */
export type RestartAction = 'restarted' | 'not-in-pool';

export interface RestartResult {
  readonly action: RestartAction;
  readonly poolKey: PoolKey;
}

/**
 * 进程重启回调面：由 I13 接线到 SdkHost；本条不持有宿主实例。
 * 池内无该键时返回 `not-in-pool`，禁止在本模块内自行冷拉起旁路。
 */
export type ProcessRestarter = (key: PoolKey) => RestartResult | Promise<RestartResult>;

export type PersistStatus = 'created' | 'written' | 'up-to-date';

/** 落盘结果回执。 */
export interface PersistOutcome {
  /** `created`＝原文件不存在；`written`＝原文件存在且受管区段被替换；`up-to-date`＝无变更跳过。 */
  readonly status: PersistStatus;
  readonly poolKey: PoolKey;
  /** 落盘产物内容哈希（sha256 全量 hex）。 */
  readonly revision: string;
  /** 生效口径恒为 `restart-required`：I01 裁决禁 HMR，本条不提供热生效路径。 */
  readonly activation: 'restart-required';
  /** 重启回调结果；`up-to-date`（无变更不重启）或未注入 restarter 时为 null。 */
  readonly restart: RestartResult | null;
  readonly patchPath: string;
}

export type ProfileStoreErrorCode = 'INVALID_ARGUMENT' | 'PERSIST_FAILED';

export class ProfileStoreError extends Error {
  readonly code: ProfileStoreErrorCode;

  constructor(code: ProfileStoreErrorCode, message: string) {
    super(message);
    this.name = 'ProfileStoreError';
    this.code = code;
  }
}

/** 文件系统最小面（默认实现包 node:fs；单测可注入失败 seam 验证失败安全）。 */
export interface ProfileStoreFs {
  exists(path: string): boolean;
  read(path: string): string;
  writeTmp(path: string, content: string): void;
  rename(tmp: string, target: string): void;
  backup(target: string, backupPath: string): void;
  ensureDir(dir: string): void;
  remove(path: string): void;
}

export interface ProfileStoreOptions {
  /** 进程重启回调（I13 接线）；缺省不落盘后不重启，仅记录变更。 */
  readonly restarter?: ProcessRestarter;
  /** 注入时钟（测试用）；缺省 `Date.now`。 */
  readonly now?: () => number;
  /** 注入文件系统面（测试用）；缺省 node:fs 同步 API。 */
  readonly fs?: ProfileStoreFs;
}

const defaultFs: ProfileStoreFs = {
  exists: (pathValue) => existsSync(pathValue),
  read: (pathValue) => readFileSync(pathValue, 'utf8'),
  writeTmp: (pathValue, content) => writeFileSync(pathValue, content, 'utf8'),
  rename: (tmp, target) => renameSync(tmp, target),
  backup: (target, backupPath) => copyFileSync(target, backupPath),
  ensureDir: (dir) => mkdirSync(dir, { recursive: true }),
  remove: (pathValue) => rmSync(pathValue, { force: true }),
};

const MARKER_BEGIN_RE = /^# dsh-store: begin profile="(.*)" revision="([0-9a-f]{64})"/;
const MARKER_END_RE = /^# dsh-store: end profile="(.*)"/;

interface ManagedRegion {
  beginLine: number;
  endLine: number;
  revision: string;
}

function markerEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function markerUnescape(value: string): string {
  return value.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

function digestOf(yaml: string): string {
  return createHash('sha256').update(yaml, 'utf8').digest('hex');
}

/** 在分行文本里定位本预设的受管区段；无 begin/end 配对返回 null。 */
function findRegion(lines: readonly string[], profile: string): ManagedRegion | null {
  for (let i = 0; i < lines.length; i += 1) {
    const beginMatch = lines[i]?.match(MARKER_BEGIN_RE) ?? null;
    if (beginMatch === null) continue;
    const beginProfile = markerUnescape(beginMatch[1] ?? '');
    if (beginProfile !== profile) continue;
    for (let j = i + 1; j < lines.length; j += 1) {
      const endMatch = lines[j]?.match(MARKER_END_RE) ?? null;
      if (endMatch === null) continue;
      const endProfile = markerUnescape(endMatch[1] ?? '');
      if (endProfile === profile) {
        return { beginLine: i, endLine: j, revision: beginMatch[2] ?? '' };
      }
    }
  }
  return null;
}

function renderBlock(profile: string, revision: string, renderedAt: string, yaml: string): string {
  const begin = `# dsh-store: begin profile="${markerEscape(profile)}" revision="${revision}" rendered-at="${renderedAt}"`;
  const end = `# dsh-store: end profile="${markerEscape(profile)}"`;
  const body = yaml.replace(/\s+$/, '');
  return `${[begin, body, end].join('\n')}\n`;
}

/** 拼装：区段外文本逐字保留，只在受管区段位置插入新块；衔接处补空白行，不吞掉原有内容。 */
function compose(beforeRaw: string, block: string, afterRaw: string): string {
  let head = beforeRaw;
  if (head !== '') {
    if (!head.endsWith('\n')) head += '\n';
    if (!head.endsWith('\n\n')) head += '\n';
  }
  let tail = afterRaw;
  if (tail !== '' && !tail.startsWith('\n')) tail = `\n${tail}`;
  return head + block + tail;
}

export class ProfileStore {
  private readonly restarter?: ProcessRestarter;
  private readonly now: () => number;
  private readonly fs: ProfileStoreFs;

  constructor(options: ProfileStoreOptions = {}) {
    this.restarter = options.restarter;
    this.now = options.now ?? Date.now;
    this.fs = options.fs ?? defaultFs;
  }

  /**
   * 把渲染产物增量落盘到 `patchPath`；有新变更时按池键触发重启，无变更跳过写盘与重启。
   *
   * @throws {ProfileStoreError} 入参非法或写盘异常（写盘异常时原文件不被破坏）。
   */
  async persist(request: PersistPatchRequest, patchPath: string): Promise<PersistOutcome> {
    const profile = request.result.profileName.trim();
    const modelRoute = request.modelRoute.trim();
    if (profile === '' || modelRoute === '') {
      throw new ProfileStoreError('INVALID_ARGUMENT', 'profileName 与 modelRoute 均不能为空');
    }
    const poolKey: PoolKey = { profile, modelRoute };
    const yaml = request.result.patchYamlText;
    const revision = digestOf(yaml);

    const existing = this.fs.exists(patchPath) ? this.fs.read(patchPath) : null;
    if (existing !== null) {
      const region = findRegion(existing.split('\n'), profile);
      if (region !== null && region.revision === revision) {
        return {
          status: 'up-to-date',
          poolKey,
          revision,
          activation: 'restart-required',
          restart: null,
          patchPath,
        };
      }
    }

    const newText = this.composeFromExisting(existing, profile, revision, yaml);
    this.atomicWrite(patchPath, existing, newText);

    let restart: RestartResult | null = null;
    if (this.restarter !== undefined) {
      restart = await this.restarter(poolKey);
    }

    const status: PersistStatus = existing === null ? 'created' : 'written';
    return { status, poolKey, revision, activation: 'restart-required', restart, patchPath };
  }

  /** 回读受管区段记录的 revision；文件不存在或区段缺失返回 null。 */
  readRevision(patchPath: string, profile: string): string | null {
    if (!this.fs.exists(patchPath)) return null;
    const region = findRegion(this.fs.read(patchPath).split('\n'), profile);
    return region?.revision ?? null;
  }

  private composeFromExisting(
    existing: string | null,
    profile: string,
    revision: string,
    yaml: string,
  ): string {
    const renderedAt = new Date(this.now()).toISOString();
    const block = renderBlock(profile, revision, renderedAt, yaml);
    if (existing === null) return block;
    const lines = existing.split('\n');
    const region = findRegion(lines, profile);
    if (region === null) return compose(existing, block, '');
    const before = lines.slice(0, region.beginLine).join('\n');
    const after = lines.slice(region.endLine + 1).join('\n');
    return compose(before, block, after);
  }

  private atomicWrite(patchPath: string, existing: string | null, newText: string): void {
    const dir = path.dirname(patchPath);
    this.fs.ensureDir(dir);
    // 写前备份原文件；备份失败直接抛错，不触碰目标文件。
    if (existing !== null) {
      this.fs.backup(patchPath, `${patchPath}.bak`);
    }
    const tmp = path.join(dir, `${path.basename(patchPath)}.${randomUUID()}.tmp`);
    try {
      this.fs.writeTmp(tmp, newText);
      this.fs.rename(tmp, patchPath);
    } catch (error) {
      this.fs.remove(tmp);
      throw new ProfileStoreError(
        'PERSIST_FAILED',
        `落盘失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
