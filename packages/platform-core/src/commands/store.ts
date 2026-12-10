/**
 * B33-I08 · 命令状态只读端口 + 命令发布端口。
 *
 * 口径（契约 §6 / §2.1）：
 * - 查询数据源**只能是 `dsh_command_state` KV**（G-3 F3：会话台账与真相源不同步是既有现状，
 *   不许把 `GET /v1/sessions` 台账当数据源）；
 * - 门面只读 KV、只 publish 命令流；不写状态、不判幂等、不维护状态机（归 I07 worker 侧）；
 * - `resultRef.lastSequence` 骨架阶段为 `null`（回填归 I11）；读侧必须容忍 `null`。
 */

import { TextDecoder, TextEncoder } from 'node:util';
import { headers as natsHeaders, type MsgHdrs } from 'nats';

import { COMMAND_MSG_TTL_HEADER, COMMAND_MSG_TTL_VALUE } from './config.js';

/** 命令状态机状态闭集（契约 §6：accepted → running → 终态；`cancelled` 为 cancel 命令终态，L05 起消费侧落盘）。 */
export type CommandStateStatus =
  | 'accepted'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'timeout'
  | 'cancelled';

export interface CommandResultRef {
  sessionId: string;
  /** 取自 `dsh_session_headers`；读不到为 `null`（不估算、不偏移）。 */
  lastSequence: number | null;
  /** 头部序号可读状态：`ok` 取到合法序号；`unavailable` 读不到（`lastSequence=null`）。缺省按 ok 兼容旧记录。 */
  state?: 'ok' | 'unavailable';
}

export interface CommandError {
  code: string;
  message: string;
}

/** `dsh_command_state` KV 值形状（契约 §6 + 补充三条；与 agentd `CommandStateRecord` 同构）。 */
export interface CommandStateRecord {
  status: CommandStateStatus;
  attempt: number;
  startedAt: string | null;
  endedAt: string | null;
  resultRef: CommandResultRef | null;
  error: CommandError | null;
  /** 附加内部字段：软失败可重投续跑（`failed + retryable=true`）；不进命令信封。 */
  retryable: boolean;
}

/** 结果状态只读端口（测试注入假实现；生产实现为 NATS KV 适配）。 */
export interface CommandStateStore {
  /** 按 `commandId` 读既有记录；未命中 / 脏数据返回 `null`。 */
  get(commandId: string): Promise<CommandStateRecord | null>;
}

/** 命令发布端口（测试注入假实现；生产实现为 JetStream publish）。 */
export interface CommandPublisher {
  publish(
    subject: string,
    envelope: unknown,
    msgId: string,
  ): Promise<{ seq: number; duplicate?: boolean }>;
}

/**
 * `GET /v1/commands/{id}` 对外视图（只透出状态机字段，不回显信封原文）。
 * `retryable` 是 KV 记录内部字段（软/硬失败区分），**不透出到对外视图**：
 * 幂等已由 commandId 兜住，透出会诱导调用方拿同一 id 乱重投（契约 §6 / §7.1）。
 */
export interface CommandStateView {
  commandId: string;
  status: CommandStateStatus;
  attempt: number;
  startedAt: string | null;
  endedAt: string | null;
  resultRef: CommandResultRef | null;
  error: CommandError | null;
}

/** KV 记录 → REST 视图；字段一一对应，不补造、不推断事件序号；内部 `retryable` 不外透。 */
export function toCommandView(commandId: string, record: CommandStateRecord): CommandStateView {
  return {
    commandId,
    status: record.status,
    attempt: record.attempt,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    resultRef: record.resultRef,
    error: record.error,
  };
}

/**
 * 已发布未消费窗口的 `accepted` 视图（KV 尚无记录时兜底）。
 * 口径：`attempt` 按既有缺省 1；`startedAt/endedAt/resultRef/error` 一律 null——
 * **不补造** `resultRef.lastSequence`；KV 记录一旦落地，读侧一律以 KV 为准。
 */
export function acceptedCommandView(commandId: string, attempt = 1): CommandStateView {
  return {
    commandId,
    status: 'accepted',
    attempt,
    startedAt: null,
    endedAt: null,
    resultRef: null,
    error: null,
  };
}

/**
 * 已发布命令本地台账（门面进程内）：仅用于「已发布未消费」窗口的 accepted 视图判定。
 * 门面不写状态 KV、不维护状态机；台账条目惰性过期，窗口与命令在途 TTL 对齐。
 */
export interface PublishedCommandRegistry {
  /** 命令发布成功后记一笔（Msg-Id = commandId）。 */
  markPublished(commandId: string): void;
  /** 该 commandId 是否在本进程内确已发布（窗口内）。 */
  isPublished(commandId: string): boolean;
}

/** 在途窗口与命令 TTL 对齐（config `COMMAND_MSG_TTL_VALUE=300s`）；过期条目惰性清理。 */
const PUBLISHED_TTL_MS = Number.parseInt(COMMAND_MSG_TTL_VALUE, 10) * 1000;

/** 进程内内存台账实现（测试可注入替身；生产由控制器缺省装配）。 */
export class InMemoryPublishedCommandRegistry implements PublishedCommandRegistry {
  private readonly published = new Map<string, number>();

  markPublished(commandId: string): void {
    this.published.set(commandId, Date.now());
    this.prune();
  }

  isPublished(commandId: string): boolean {
    this.prune();
    return this.published.has(commandId);
  }

  private prune(): void {
    const cutoff = Date.now() - PUBLISHED_TTL_MS;
    for (const [id, at] of this.published) {
      if (at < cutoff) this.published.delete(id);
    }
  }
}

/** 结果引用容错：非对象 / 缺 sessionId 按未命中返回 null；`state` 仅在闭集内透出，其余原样保留 `lastSequence`。 */
function normalizeResultRef(raw: unknown): CommandResultRef | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.sessionId !== 'string' || record.sessionId === '') return null;
  const lastSequence =
    typeof record.lastSequence === 'number' && Number.isSafeInteger(record.lastSequence)
      ? record.lastSequence
      : null;
  const state = record.state === 'ok' || record.state === 'unavailable' ? record.state : undefined;
  return {
    sessionId: record.sessionId,
    lastSequence,
    ...(state === undefined ? {} : { state }),
  };
}

/** 脏数据容错：非对象 / 缺状态闭集值的记录按未命中返回 null（读侧不猜）。 */
function normalizeRecord(raw: unknown): CommandStateRecord | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const status = value.status;
  const allowed: readonly unknown[] = ['accepted', 'running', 'succeeded', 'failed', 'timeout', 'cancelled'];
  if (typeof status !== 'string' || !allowed.includes(status)) return null;
  const resultRef = normalizeResultRef(value.resultRef);
  const error =
    value.error === null || value.error === undefined ? null : (value.error as CommandError);
  return {
    status: status as CommandStateStatus,
    attempt: typeof value.attempt === 'number' && Number.isInteger(value.attempt) ? value.attempt : 1,
    startedAt: typeof value.startedAt === 'string' ? value.startedAt : null,
    endedAt: typeof value.endedAt === 'string' ? value.endedAt : null,
    resultRef,
    error,
    retryable: value.retryable === true,
  };
}

/** nats.js KV 的最小结构类型（避免耦合 nats 导出的 KV 类型名，与 projector 同口径）。 */
export interface CommandKvLike {
  get(key: string): Promise<{ value: Uint8Array } | null>;
}

/** nats.js JetStream 最小面：publish + views.kv（≥2.29 KV 挂在 views 下）。 */
export interface CommandJetStreamLike {
  publish(
    subject: string,
    payload: Uint8Array,
    options?: { msgID?: string; timeout?: number; headers?: MsgHdrs },
  ): Promise<{ seq: number; duplicate?: boolean }>;
  views: { kv(name: string): Promise<CommandKvLike> };
}

/** NATS KV 只读适配（桶由 I05 资源脚本 / I11 initContainer 确保；门面只打开既有桶）。 */
export class NatsCommandStateStore implements CommandStateStore {
  private constructor(private readonly kv: CommandKvLike) {}

  static async open(js: Pick<CommandJetStreamLike, 'views'>, bucket: string): Promise<NatsCommandStateStore> {
    const kv = await js.views.kv(bucket);
    return new NatsCommandStateStore(kv);
  }

  async get(commandId: string): Promise<CommandStateRecord | null> {
    const entry = await this.kv.get(commandId);
    if (entry === null || entry.value.length === 0) return null;
    try {
      return normalizeRecord(JSON.parse(new TextDecoder().decode(entry.value)));
    } catch {
      return null;
    }
  }
}

/**
 * JetStream publish 适配（Msg-Id = commandId，服务端按 duplicate_window 去重）。
 *
 * C10：每条命令带在途 TTL header `Nats-TTL=300s`（常量出，不散落字面量）；
 * 服务端不支持 per-msg TTL 时由发布报错暴露，**不做静默降级**——门面不在此判断能力位。
 */
export class JetStreamCommandPublisher implements CommandPublisher {
  private readonly encoder = new TextEncoder();

  constructor(private readonly js: Pick<CommandJetStreamLike, 'publish'>, private readonly timeoutMs = 5_000) {}

  async publish(
    subject: string,
    envelope: unknown,
    msgId: string,
  ): Promise<{ seq: number; duplicate?: boolean }> {
    const payload = this.encoder.encode(JSON.stringify(envelope));
    const headers: MsgHdrs = natsHeaders();
    headers.set(COMMAND_MSG_TTL_HEADER, COMMAND_MSG_TTL_VALUE);
    return this.js.publish(subject, payload, { msgID: msgId, timeout: this.timeoutMs, headers });
  }
}
