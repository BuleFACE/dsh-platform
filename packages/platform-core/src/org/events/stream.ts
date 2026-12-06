/**
 * B29-I30 · `ORG_EVENTS` 建流 + 启动兜底（v2 §4.1）。
 *
 * 为什么要有这条：I29 只交付了领域信封（`OrgEvent` 校验 + subject 推导），**没有任何人建流**——
 * 第一个 publish 组织事件的进程会各自 create，参数各写各的；晚到的进程看到「流已存在」就不管了，
 * 于是 max_age/上限全凭第一个人的心情。本条把流配置收成一份常量并在启动期对齐。
 *
 * 口径：
 *   - stream 名 `ORG_EVENTS`，subjects `dsh.org.>`（I29 的 `buildNatsSubject` 产出就是这个前缀）；
 *   - `retention: limits` + `discard: old`：超限**丢最旧的**，绝不阻塞写入（组织事件是「最新状态」语义，
 *     丢老的比让管家写不进去好）；
 *   - `max_age` 7 天：演示与排障窗口够用；KV/CQRS 的真相源是 PG，NATS 只承载「事件流」；
 *   - `storage: file` + `num_replicas: 1`：dsh23 是单节点 k3s，给 3 副本只会一直 pending；
 *   - `duplicate_window` 2 分钟：配合 I29 的 `idempotency_key`（`Nats-Msg-Id`）去重；
 *   - `allow_msg_ttl: true`：打开流级 per-message TTL 开关（服务端 ≥2.11），消息可各自带 TTL，
 *     不带 TTL 的消息仍按 `max_age` 等流级策略保留。
 *
 * 幂等三态：不存在 → 建；存在且配置一致 → 什么都不做；存在但漂移（max_age / max_bytes / subjects /
 * discard / storage / replicas）→ `update`。**只对齐本条关心的字段**，其余字段（如 `allow_rollup_hdrs`）
 * 保持库里现有值，不做整配置覆盖——`update` 是整体替换语义，先合并再提交。
 *
 * 接线：本条不碰模块（`org.module.ts` 属 I28）。启动期由 I28/I45 调 `ensureOrgEventsStream(conn)`；
 * 返回 `{action: 'created'|'updated'|'unchanged'}` 便于启动日志与断言。
 */

import {
  DiscardPolicy,
  RetentionPolicy,
  StorageType,
  type NatsConnection,
  type StreamConfig,
} from 'nats';

export const ORG_EVENTS_STREAM = 'ORG_EVENTS';
/** I29 的 `buildNatsSubject` 产出 `dsh.org.<org>.<domain>.<name>`。 */
export const ORG_EVENTS_SUBJECTS = ['dsh.org.>'] as const;
export const NANOS_PER_MS = 1_000_000;
export const ORG_EVENTS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** 256 MiB：单节点 k3s 的 /var 不大，够演示与 7 天窗口。 */
export const ORG_EVENTS_MAX_BYTES = 256 * 1024 * 1024;
export const ORG_EVENTS_DUPLICATE_WINDOW_MS = 2 * 60 * 1000;
export const ORG_EVENTS_REPLICAS = 1;

/**
 * 目标配置：只声明本条关心的字段（`StreamConfig` 里另有 12 个 nats 侧必填项，
 * 它们由服务端默认值兜底，不在这里编造）。
 *
 * `allow_msg_ttl` 是服务端 ≥2.11 的流级开关；nats 2.29.3 客户端类型尚未声明该字段，
 * 这里在交叉类型里显式补一个可选布尔位，避免对象字面量被 TS 当成未知属性拒掉。
 */
export type OrgEventsStreamConfig = Pick<StreamConfig, 'name' | 'subjects'> &
  Partial<StreamConfig> & { allow_msg_ttl?: boolean };

/** 目标配置（唯一的真相；`mergeStreamConfig` 只做「带进已有配置」的合并）。 */
export function buildOrgEventsStreamConfig(): OrgEventsStreamConfig {
  return {
    name: ORG_EVENTS_STREAM,
    subjects: [...ORG_EVENTS_SUBJECTS],
    retention: RetentionPolicy.Limits,
    discard: DiscardPolicy.Old,
    storage: StorageType.File,
    num_replicas: ORG_EVENTS_REPLICAS,
    max_age: ORG_EVENTS_MAX_AGE_MS * NANOS_PER_MS,
    max_bytes: ORG_EVENTS_MAX_BYTES,
    duplicate_window: ORG_EVENTS_DUPLICATE_WINDOW_MS * NANOS_PER_MS,
    allow_msg_ttl: true,
  };
}

export type OrgEventsStreamAction = 'created' | 'updated' | 'unchanged';

export interface OrgEventsStreamResult {
  action: OrgEventsStreamAction;
  /** 对齐后的实际配置（`updated` / `unchanged` 时是服务端返回值）。 */
  config: StreamConfig;
  /** 漂移字段名（`unchanged` 时为空）。 */
  drifted: string[];
}

/**
 * 单测 seam：只依赖 nats.js **流管理子面**的四个方法，不碰真连接。
 *
 * 注意形状：真客户端是 `(await conn.jetstreamManager()).streams`，不是 manager 顶层。
 * `ensureOrgEventsStream` 的生产分支取的正是 `.streams`；注入 seam 走 `options.manager`（直接给这个子面）。
 */
export interface StreamsManagerLike {
  info(name: string): Promise<{ config: StreamConfig }>;
  add(config: StreamConfig): Promise<{ config: StreamConfig }>;
  update(name: string, config: StreamConfig): Promise<{ config: StreamConfig }>;
}

export interface EnsureOrgEventsOptions {
  /** 启动期重试次数（NATS 可能比 platform-core 晚就绪）。默认 3。 */
  attempts?: number;
  /** 重试间隔毫秒。默认 500。 */
  retryDelayMs?: number;
  /** 注入 manager（测试用）；生产走 `connection.jetstreamManager()`。 */
  manager?: () => Promise<StreamsManagerLike>;
  sleep?: (ms: number) => Promise<void>;
}

/** 本条关心的对齐字段。其它字段一律保留服务端现值。 */
const DRIFT_FIELDS = ['subjects', 'retention', 'discard', 'storage', 'num_replicas', 'max_age', 'max_bytes', 'duplicate_window', 'allow_msg_ttl'] as const;

function normSubjects(subjects: string[] | undefined): string[] {
  return [...(subjects ?? [])].sort();
}

/** 比较目标与现有配置，返回漂移字段名（按 DRIFT_FIELDS 顺序，便于快照断言）。 */
export function diffStreamConfig(actual: StreamConfig, desired: OrgEventsStreamConfig): string[] {
  const drifted: string[] = [];
  const current = actual as unknown as Record<string, unknown>;
  const target = desired as unknown as Record<string, unknown>;
  for (const field of DRIFT_FIELDS) {
    if (field === 'subjects') {
      const a = normSubjects(actual.subjects);
      const d = normSubjects(desired.subjects);
      if (JSON.stringify(a) !== JSON.stringify(d)) drifted.push(field);
      continue;
    }
    // nats 的枚举成员就是字符串值（'old' / 'file' / 'limits'），与 server 返回值可直接比
    if (current[field] !== target[field]) drifted.push(field);
  }
  return drifted;
}

/** 合并：以服务端现有配置为底，只覆盖本条关心的字段（`update` 是整体替换，必须先合并）。 */
export function mergeStreamConfig(actual: StreamConfig, desired: OrgEventsStreamConfig): StreamConfig {
  return { ...actual, ...desired, name: actual.name || desired.name };
}

function isStreamMissing(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const apiError = error as { code?: unknown; api_error?: { code?: unknown; err_code?: unknown } };
  if (apiError.code === '404' || apiError.code === 404) return true;
  const inner = apiError.api_error;
  if (inner !== undefined && (inner.code === 404 || inner.err_code === 10059)) return true;
  // nats.js 抛的是 JetStreamApiError，message 里带 "stream not found"
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' && /stream not found/i.test(message);
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 建流/对齐配置（幂等）。NATS 未就绪时按 `attempts` 退避重试；用尽则抛最后一次错误。
 */
export async function ensureOrgEventsStream(
  connection: Pick<NatsConnection, 'jetstreamManager'>,
  options: EnsureOrgEventsOptions = {},
): Promise<OrgEventsStreamResult> {
  const attempts = options.attempts ?? 3;
  const retryDelayMs = options.retryDelayMs ?? 500;
  const sleep = options.sleep ?? defaultSleep;
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new Error(`ensureOrgEventsStream：attempts 非法（${String(options.attempts)}）`);
  }
  const desired = buildOrgEventsStreamConfig();

  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const manager = options.manager
        ? await options.manager()
        // 真 nats 客户端的流管理在 `JetStreamManager.streams` 上（`info/add/update` 不在 manager 顶层）。
        // 这条 `.streams` 是 I30 首版漏掉的一环：注入 seam 恰好长成了顶层形状，单测全绿、真机必炸。
        : ((await connection.jetstreamManager()) as unknown as { streams: StreamsManagerLike }).streams;
      return await ensureOnce(manager, desired);
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await sleep(retryDelayMs * attempt);
    }
  }
  throw new Error(
    `ORG_EVENTS 建流失败（尝试 ${attempts} 次）：${lastError instanceof Error ? lastError.message : String(lastError)}`,
    { cause: lastError },
  );
}

async function ensureOnce(manager: StreamsManagerLike, desired: OrgEventsStreamConfig): Promise<OrgEventsStreamResult> {
  let existing: StreamConfig | undefined;
  try {
    existing = (await manager.info(ORG_EVENTS_STREAM)).config;
  } catch (error) {
    if (!isStreamMissing(error)) throw error;
  }
  if (existing === undefined) {
    const created = await manager.add(desired as StreamConfig);
    return { action: 'created', config: created.config, drifted: [] };
  }
  const drifted = diffStreamConfig(existing, desired);
  if (drifted.length === 0) return { action: 'unchanged', config: existing, drifted: [] };

  const merged = mergeStreamConfig(existing, desired);
  const updated = await manager.update(ORG_EVENTS_STREAM, merged);
  return { action: 'updated', config: updated.config, drifted };
}
