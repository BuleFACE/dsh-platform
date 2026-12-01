/**
 * 工作区存档（M2.6）端口与类型定义。
 *
 * 边界：本模块为 platform-core 内部组件，不进对外 OpenAI 兼容契约；
 * 存档后端端口（ArchiveStore）在此抽象，本地磁盘实现随段 1 落地，MinIO 实现留段 2。
 * 不引入新三方依赖：打包用 Node 内置 tar(ustar) + zlib(zstd)。
 */

/** 会话存档状态：idle 未产生 / ok 最近一次归档或恢复成功 / failing 最近一次失败（不阻塞 turn）。 */
export type ArchiveStatus = 'idle' | 'ok' | 'failing';

/** 归档模式：full 全量工作区 + 会话状态；partial-out-only 超限时仅打包 out/ 产物目录。 */
export type ArchiveMode = 'full' | 'partial-out-only';

/** 归档内单条文件条目。 */
export interface ArchiveFileEntry {
  /** 归档内 POSIX 相对路径（namespace 前缀区分来源）。 */
  path: string;
  /** 来源命名空间：workspace 为 /workspace/<sid>，session-state 为 /root/.dsh 会话状态。 */
  namespace: 'workspace' | 'session-state';
  /** 文件原始字节数。 */
  size: number;
}

/**
 * 一代归档的清单（manifest）。
 * complete=false 或缺 manifest 的代视为“不完整代”：restore/list 一律跳过，不作为回退目标。
 */
export interface ArchiveManifest {
  sessionId: string;
  /** 代次号，从 1 起递增；同一 sessionId 单调不减。 */
  generation: number;
  mode: ArchiveMode;
  /** ISO8601 创建时间。 */
  createdAt: string;
  /** 归档载荷（tar.zst）sha256 hex；restore 前校验，不一致即判该代损坏。 */
  checksum: string;
  files: ArchiveFileEntry[];
  /** 打包前原始文件总字节（超限判定与观测用）。 */
  rawBytes: number;
  /** 压缩后归档载荷字节数。 */
  archiveBytes: number;
  /** 完整代标记：载荷与 manifest 均落盘后才置 true。 */
  complete: boolean;
  /**
   * 清单独立完整性摘要（HMAC-SHA256，密钥为部署侧 archive.internalToken）。
   * 与载荷 checksum 分离：只改载荷可被 checksum 拦截；载荷+清单共改时，
   * 清单摘要无密钥无法重算，restore 先验清单摘要再验载荷。旧格式清单可缺省（兼容读取）。
   */
  manifestDigest?: string;
}

/** prune / GC 单代失败明细。 */
export interface PruneFailure {
  generation: number;
  /** 失败原因（异常文本或 S3 状态码）。 */
  reason: string;
  /** 失败发生时刻 ISO8601。 */
  failedAt: string;
}

/** prune / GC 结果报告：删除、墓碑、失败分项上报，不再静默吞错。 */
export interface PruneReport {
  /** 成功物理删除的代数。 */
  deleted: number;
  /** 已写墓碑（列表跳过、载荷留待 GC 重试）的代数。 */
  tombstoned: number;
  /** 失败明细；非空时调用方应置 failing 并上报。 */
  failures: PruneFailure[];
}

/** 产物上传引用（本地为 file:// 稳定路径；段 2 MinIO 实现返回对象 URL）。 */
export interface ArchiveArtifactRef {
  sessionId: string;
  /** 稳定引用：同内容去重后引用不变。 */
  ref: string;
  /** 内容 sha256 hex。 */
  checksum: string;
  size: number;
  /** 命中既有内容条目（去重）时为 true。 */
  deduplicated: boolean;
}

/** 产物清单条目（listArtifacts 返回，不含载荷字节）。 */
export interface ArchiveArtifactMeta {
  /** 归档内 POSIX 相对路径（out/ 下相对路径）。 */
  relPath: string;
  /** 内容 sha256 hex。 */
  checksum: string;
  size: number;
  /** 稳定引用（file:// 或 s3://）。 */
  ref: string;
}

/**
 * 存档存储端口（后端可替换：本地磁盘 / MinIO）。
 * 段 1 仅落地本地实现；MinIO 实现留段 2，接口字段保持稳定。
 */
export interface ArchiveStore {
  /** 写入一代归档载荷与清单；generation 由服务层分配。 */
  putGeneration(sessionId: string, manifest: ArchiveManifest, payload: Buffer): Promise<void>;
  /** 读取某一代；不存在或清单损坏返回 null。 */
  readGeneration(
    sessionId: string,
    generation: number,
  ): Promise<{ manifest: ArchiveManifest; payload: Buffer } | null>;
  /** 列出某会话全部代（含不完整代，complete 标记由清单给出），按代次升序。 */
  listGenerations(sessionId: string): Promise<ArchiveManifest[]>;
  /** 上传产物到 artifacts 命名空间；按内容 sha256 去重，返回稳定引用。 */
  putArtifact(sessionId: string, relPath: string, data: Buffer): Promise<ArchiveArtifactRef>;
  /** 按内容寻址读取产物字节；不存在或清单损坏返回 null。 */
  readArtifact(sessionId: string, checksum: string): Promise<Buffer | null>;
  /** 列出某会话全部产物元数据（不含载荷字节）；无产物返回空列表。 */
  listArtifacts(sessionId: string): Promise<ArchiveArtifactMeta[]>;
  /**
   * 仅保留最近 retain 代（完整/不完整一并计入），更早的代删除。
   * 删除失败必须写墓碑并通过报告上报，禁止 `.catch(() => undefined)` 静默吞掉。
   */
  pruneGenerations(sessionId: string, retain: number): Promise<PruneReport>;
  /**
   * 墓碑 / 孤儿载荷 GC 重试：对已墓碑代次重试删除残留载荷；成功后回收墓碑。
   * 不传 sessionId 时扫描该后端全部会话。返回本轮删除/墓碑/失败报告。
   */
  gcTombstones(sessionId?: string): Promise<PruneReport>;
}

/** 归档服务构造选项；可调值全部走 Options + 默认，config 键清单见回执，最终统一接线。 */
export interface ArchiveServiceOptions {
  /** 会话工作区根（Pod 内 /workspace）。 */
  workspaceRoot: string;
  /** DSH 会话状态目录（Pod 内 /root/.dsh）。 */
  stateRoot: string;
  /** 存档存储端口实现。 */
  store: ArchiveStore;
  /** 单会话归档原始字节上限；超限降级为 partial-out-only。默认 200 MiB。 */
  maxArchiveBytes: number;
  /** 保留最近代次数；更早的代在归档成功后清理。默认 10。 */
  retainedGenerations: number;
  /** 时钟注入（测试可控）。 */
  clock?: () => number;
  /** 日志钩子；缺省静默。 */
  logger?: ArchiveLogger;
  /** 清单 HMAC 密钥（部署侧 archive.internalToken）；缺省为空串，仅做载荷摘要兜底。 */
  manifestSecret?: string;
  /**
   * 平台 sid → 归档存储键别名解析（读路径用）。
   * 适配器 registry 持有平台 sid ↔ 桥会话 id 双 id；归档产物落在桥会话 id 名下，
   * 按平台 sid 回查时经此解析到桥 id。返回 undefined 时调用方回退原 sid。
   */
  sessionAliasResolver?: (platformSid: string) => string | undefined;
}

export interface ArchiveLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
  info?(message: string, fields?: Record<string, unknown>): void;
}

/** archive() 返回结果。 */
export interface ArchiveResult {
  sessionId: string;
  generation: number;
  mode: ArchiveMode;
  checksum: string;
  files: ArchiveFileEntry[];
  rawBytes: number;
  archiveBytes: number;
  status: ArchiveStatus;
}

/** restore() 返回结果；回退上一完整代时 fallbackUsed=true。 */
export interface RestoreResult {
  sessionId: string;
  restored: boolean;
  generation: number | null;
  mode?: ArchiveMode;
  filesRestored: number;
  fallbackUsed: boolean;
  message?: string;
}

/** 会话 id 合法字符集（与 bridge/scheduler 既有口径一致）。 */
export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
