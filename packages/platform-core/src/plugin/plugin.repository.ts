/**
 * B32-I12 · 插件登记仓储（设计 v2.5 §3.6-1）。
 *
 * 边界（台账 §5 · I12 / 红线段）：
 *   - 只做「登记 + 可用性判定」：记包名（`package`）、版本、校验值，并记录控制面判出的「可用 / 未内置」；
 *   - **不装包**：运行期插件安装需要持久缓存卷，与本批「不新增持久卷」冲突，本条一字节不碰安装链；
 *   - 判定依据是引擎桥的只读清单（`GET /v1/runtime/catalog`），控制面不自己看引擎进程的运行时层
 *     （两边不在同一进程，设计 §6 风险 2 已点名）。
 *
 * 段 1 仓储为内存实现（`InMemoryPluginRepository`）；PG 表结构与迁移归后续集成段，
 * 与 I13 同口径：控制器/端口先行，持久化另立 issue。
 */

import { generateUlid } from '@dsh/shared';

/** 引擎桥清单一条（与 `engine-bridge/src/runtime-catalog.ts` 的 `RuntimeCatalogEntry` 同形）。 */
export interface RuntimePluginEntry {
  name: string;
  version: string;
  checksum: string;
}

/** 清单快照：`scanned=false` 表示桥那边扫不动（未配运行时根/不可读）。 */
export interface RuntimeCatalogSnapshot {
  scanned: boolean;
  entries: RuntimePluginEntry[];
  reason?: string;
}

/**
 * 清单端口：控制器只依赖这一面，测试注入假清单，生产由模块装配 HTTP 实现。
 * 每次判定都重新取一次快照——引擎侧的包会随镜像更新，读过一次不代表永远有效。
 */
export interface RuntimeCatalogPort {
  scan(): Promise<RuntimeCatalogSnapshot>;
}

/**
 * `active` = 允许写进预设；`disabled` = 已登记但未内置（或运维显式停用）。
 * 「未内置不能进预设」就落在这一位上：非 builtin 的记录不许被置成 `active`。
 */
export type PluginStatus = 'active' | 'disabled';

export interface RegisteredPlugin {
  pluginId: string;
  /** 预设清单里引用的名字（`manifest.plugins[].name`）。 */
  name: string;
  /** 包名或包路径（`manifest.plugins[].package`）；判定内置按它比对清单。 */
  package: string;
  version: string;
  /** `sha256:<64 hex>`；与桥清单里同名字段的算法一致（`package.json` 原始字节）。 */
  checksum: string;
  /** 控制面判定：桥清单里有这个包（且名字一致）为 true。 */
  builtin: boolean;
  status: PluginStatus;
  createdAt: string;
  updatedAt: string;
}

export interface PluginCreateInput {
  name: string;
  package: string;
  version: string;
  checksum: string;
  status?: PluginStatus;
}

export interface PluginUpdateInput {
  name?: string;
  package?: string;
  version?: string;
  checksum?: string;
  status?: PluginStatus;
}

/** 仓储端口：控制器只依赖这一面。 */
export interface PluginRepository {
  create(input: PluginCreateInput & { builtin: boolean; status: PluginStatus }): Promise<RegisteredPlugin>;
  get(pluginId: string): Promise<RegisteredPlugin | null>;
  list(): Promise<RegisteredPlugin[]>;
  update(
    pluginId: string,
    patch: PluginUpdateInput & { builtin?: boolean },
  ): Promise<RegisteredPlugin>;
  remove(pluginId: string): Promise<void>;
}

/** `name` 冲突：调用方回 409，不把仓储原文抛给客户端。 */
export class PluginNameConflictError extends Error {
  constructor(name: string) {
    super(`插件名冲突：${name} 已登记`);
    this.name = 'PluginNameConflictError';
  }
}

/** 记录不存在：控制器归一 404。 */
export class PluginNotFoundError extends Error {
  constructor(pluginId: string) {
    super(`插件不存在：${pluginId}`);
    this.name = 'PluginNotFoundError';
  }
}

/** 未内置插件被要求进预设：控制器归一 409 `PLUGIN_NOT_BUILTIN`（台账点名的错误码）。 */
export class PluginNotBuiltinError extends Error {
  readonly code = 'PLUGIN_NOT_BUILTIN';
  constructor(target: string) {
    super(`未内置插件不能加入预设：${target} 不在运行时层清单内`);
    this.name = 'PluginNotBuiltinError';
  }
}

/**
 * 预设写入前的可用性闸：`active`（= 允许进预设）只对 builtin 记录开放。
 *
 * 这是台账「未内置插件保存进预设时被拒（`PLUGIN_NOT_BUILTIN`）」在控制面的唯一判定点——
 * 控制器的 `POST`（带 `status:"active"`）与 `PATCH`（置 `active`）都走它，判定为假一律 409，
 * 不允许静默降级成 `disabled` 让写预设的人以为生效了。
 */
export function assertUsableInPreset(input: { package: string; builtin: boolean; status: PluginStatus }): void {
  if (input.status === 'active' && !input.builtin) throw new PluginNotBuiltinError(input.package);
}

/** 在清单快照里找这个包；`scanned=false` 的快照一律当「清单里没有」（降级为全部未内置）。 */
export function findCatalogEntry(
  snapshot: RuntimeCatalogSnapshot,
  pkg: string,
): RuntimePluginEntry | null {
  if (!snapshot.scanned) return null;
  const want = pkg.trim();
  return snapshot.entries.find((entry) => entry.name === want) ?? null;
}

function nowIso(now: () => number): string {
  return new Date(now()).toISOString();
}

/** 段 1 内存仓储；`name` 唯一（精确匹配，区分大小写）。 */
export class InMemoryPluginRepository implements PluginRepository {
  private readonly plugins = new Map<string, RegisteredPlugin>();

  constructor(private readonly now: () => number = Date.now) {}

  async create(input: PluginCreateInput & { builtin: boolean; status: PluginStatus }): Promise<RegisteredPlugin> {
    const name = input.name.trim();
    for (const existing of this.plugins.values()) {
      if (existing.name === name) throw new PluginNameConflictError(name);
    }
    const pluginId = `plg_${generateUlid(this.now())}`;
    const ts = nowIso(this.now);
    const record: RegisteredPlugin = {
      pluginId,
      name,
      package: input.package.trim(),
      version: input.version.trim(),
      checksum: input.checksum.trim(),
      builtin: input.builtin,
      status: input.status,
      createdAt: ts,
      updatedAt: ts,
    };
    this.plugins.set(pluginId, record);
    return { ...record };
  }

  async get(pluginId: string): Promise<RegisteredPlugin | null> {
    const record = this.plugins.get(pluginId);
    return record === undefined ? null : { ...record };
  }

  async list(): Promise<RegisteredPlugin[]> {
    return [...this.plugins.values()].map((record) => ({ ...record }));
  }

  async update(
    pluginId: string,
    patch: PluginUpdateInput & { builtin?: boolean },
  ): Promise<RegisteredPlugin> {
    const current = this.plugins.get(pluginId);
    if (current === undefined) throw new PluginNotFoundError(pluginId);
    const next: RegisteredPlugin = {
      ...current,
      name: patch.name !== undefined ? patch.name.trim() : current.name,
      package: patch.package !== undefined ? patch.package.trim() : current.package,
      version: patch.version !== undefined ? patch.version.trim() : current.version,
      checksum: patch.checksum !== undefined ? patch.checksum.trim() : current.checksum,
      builtin: patch.builtin !== undefined ? patch.builtin : current.builtin,
      status: patch.status ?? current.status,
      updatedAt: nowIso(this.now),
    };
    if (next.name !== current.name) {
      for (const existing of this.plugins.values()) {
        if (existing.pluginId !== pluginId && existing.name === next.name) {
          throw new PluginNameConflictError(next.name);
        }
      }
    }
    this.plugins.set(pluginId, next);
    return { ...next };
  }

  async remove(pluginId: string): Promise<void> {
    if (!this.plugins.delete(pluginId)) throw new PluginNotFoundError(pluginId);
  }
}
