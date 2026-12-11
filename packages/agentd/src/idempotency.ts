/**
 * B33-I07 · 命令幂等与结果 KV（`dsh_command_state`）。
 *
 * 口径对齐《B33-命令面契约》：
 * - §5：至少一次投递；重复投递由 `commandId` 幂等表兜住；
 * - §6：KV create 语义（创建失败＝已存在，直接读既有状态返回，**不覆盖**）；
 *   状态闭集 `accepted / running / succeeded / failed / timeout`，
 *   `accepted → running → 终态`，不允许回写覆盖既有终态；
 * - §2.3：命令状态过期**只认 KV 桶级 `ttl=24h`**；现场 server 2.10.29 拒逐消息 TTL
 *   开关，本模块不写、也不依赖任何逐消息 TTL 字段。
 *
 * 单飞口径：同一 `commandId` 在本进程内只跑一条在途执行；后到者挂载同一在途结果。
 * 跨进程（前一实例崩溃留下的 accepted/running 记录）由本实例接管续跑。
 */
import type { KV, StorageType } from 'nats';
import type { DlqReason } from './dlq.js';
import type {
  CommandEnvelope,
  CommandOutcome,
  CommandResultRef,
  CommandStateRecord,
  CommandStateStatus,
  IdempotencyDecision,
  IdempotencyHook,
} from './types.js';

/** 结果状态桶名（契约 §2.1 `dsh_command_state`）。 */
export const DEFAULT_STATE_KV_NAME = 'dsh_command_state';
/** 桶级 ttl 24h（契约 §2.1/§2.3）；这是命令状态唯一允许的过期口径。 */
export const STATE_KV_TTL_MS = 24 * 60 * 60 * 1_000;
/** 桶 history=1（契约 §2.1）。 */
export const STATE_KV_HISTORY = 1;

/**
 * 命令状态存储端口（便于测试注入假实现；生产实现为 `NatsCommandStateStore`）。
 * 键即 `<commandId>`（契约 §2.1），值为 `CommandStateRecord` 的 JSON。
 */
export interface CommandStateStore {
  /** 按 `commandId` 读既有记录；未命中 / 脏数据返回 `null`。 */
  get(commandId: string): Promise<CommandStateRecord | null>;
  /** KV create 语义：键已存在则不覆盖，返回既有记录（`created=false`）。 */
  create(commandId: string, record: CommandStateRecord): Promise<{ record: CommandStateRecord; created: boolean }>;
  /** 状态推进写（accepted → running → 终态）；终态保护由服务层兜底。 */
  put(commandId: string, record: CommandStateRecord): Promise<void>;
}

/** 终态判定：`succeeded / timeout / cancelled` 为终态；`failed` 仅永久失败（`retryable=false`）为终态。 */
export function isTerminal(record: CommandStateRecord): boolean {
  return (
    record.status === 'succeeded' ||
    record.status === 'timeout' ||
    record.status === 'cancelled' ||
    (record.status === 'failed' && !record.retryable)
  );
}

/**
 * 死信原因 → KV 错误码（B33-I22-r3）。
 * 仓内无现成 DLQ 错误码表，按 `DLQ_<REASON 大写下划线>` 统一命名；**新增错误码，需契约线登记**。
 * `error.message` 保留死信 reason 原文，不在此翻译或改写。
 */
export function dlqErrorCode(reason: DlqReason): string {
  switch (reason) {
    case 'invalid-subject':
      return 'DLQ_INVALID_SUBJECT';
    case 'invalid-envelope':
      return 'DLQ_INVALID_ENVELOPE';
    case 'org-mismatch':
      return 'DLQ_ORG_MISMATCH';
    case 'max-deliver-exceeded':
      return 'DLQ_MAX_DELIVER_EXCEEDED';
  }
}

function encode(record: CommandStateRecord): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(record));
}

function decode(raw: Uint8Array): CommandStateRecord | null {
  const text = new TextDecoder().decode(raw);
  try {
    return JSON.parse(text) as CommandStateRecord;
  } catch {
    return null;
  }
}

/** CAS 冲突识别（10071 = wrong last sequence；10058 = key exists）；口径沿用 engine-bridge。 */
function isCasConflict(error: unknown): boolean {
  const candidate = error as {
    code?: unknown;
    api_error?: { code?: unknown; err_code?: unknown; description?: unknown };
    message?: unknown;
  };
  const apiCode = candidate?.api_error?.err_code ?? candidate?.api_error?.code;
  if (apiCode === 10071 || apiCode === 10058) return true;
  return (
    typeof candidate?.message === 'string' &&
    /wrong last sequence|wronglastsequence|key exists/i.test(candidate.message)
  );
}

/** 生成 accepted 初始记录（attempt=1，尚未开始 / 尚未结束）。`orgId` 取自命令主题，落盘供交叉核对。 */
export function makeAcceptedRecord(envelope: CommandEnvelope, orgId?: string): CommandStateRecord {
  return {
    status: 'accepted',
    attempt: 1,
    startedAt: null,
    endedAt: null,
    resultRef: { sessionId: envelope.sessionId, lastSequence: null },
    error: null,
    retryable: false,
    ...(orgId === undefined ? {} : { orgId }),
  };
}

/** 处理器产出 → 终态记录（保留前次 attempt / startedAt，回填 endedAt / error / resultRef）。 */
export function toTerminalRecord(
  envelope: CommandEnvelope,
  outcome: CommandOutcome,
  prev: CommandStateRecord,
): CommandStateRecord {
  const now = new Date().toISOString();
  const status: CommandStateStatus =
    outcome.status === 'succeeded'
      ? 'succeeded'
      : outcome.status === 'timeout'
        ? 'timeout'
        : outcome.status === 'cancelled'
          ? 'cancelled'
          : 'failed';
  const resultRef: CommandResultRef = outcome.resultRef ?? {
    sessionId: envelope.sessionId,
    lastSequence: null,
  };
  return {
    ...prev,
    status,
    attempt: prev.attempt,
    startedAt: prev.startedAt ?? now,
    endedAt: now,
    resultRef,
    error: outcome.error ?? null,
    retryable: outcome.retryable,
  };
}

/** NATS JetStream KV 实现（桶由 I05 资源脚本 / I11 initContainer 确保；worker 只读写）。 */
export class NatsCommandStateStore implements CommandStateStore {
  private constructor(private readonly kv: KV) {}

  /**
   * 打开 `dsh_command_state` 桶。桶已存在时打开既有桶；桶级 `ttl=24h`、`history=1`
   * 为契约口径，创建时随选项带入；既有桶以服务端配置为准。
   */
  static async open(
    js: { views: { kv(name: string, opts?: Partial<{ ttl: number; history: number; storage: StorageType }>): Promise<KV> } },
    bucket: string,
    storage: StorageType,
  ): Promise<NatsCommandStateStore> {
    const kv = await js.views.kv(bucket, { ttl: STATE_KV_TTL_MS, history: STATE_KV_HISTORY, storage });
    return new NatsCommandStateStore(kv);
  }

  async get(commandId: string): Promise<CommandStateRecord | null> {
    const entry = await this.kv.get(commandId);
    if (entry === null || entry.value.length === 0) return null;
    return decode(entry.value);
  }

  async create(commandId: string, record: CommandStateRecord): Promise<{ record: CommandStateRecord; created: boolean }> {
    try {
      await this.kv.create(commandId, encode(record));
      return { record, created: true };
    } catch (error) {
      if (!isCasConflict(error)) throw error;
      const existing = await this.get(commandId);
      if (existing === null) throw error;
      return { record: existing, created: false };
    }
  }

  async put(commandId: string, record: CommandStateRecord): Promise<void> {
    await this.kv.put(commandId, encode(record));
  }
}

interface FlightEntry {
  record: CommandStateRecord;
  settled: Promise<CommandOutcome>;
  resolve: (outcome: CommandOutcome) => void;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * 幂等服务：KV 状态落盘 + 进程内单飞。实现 `IdempotencyHook` 端口，
 * worker 在同一层挂载，不另起消费循环（沿用 I06 的 sid 串行链 + inflight 上限拓扑）。
 */
export class IdempotencyService implements IdempotencyHook {
  private readonly flights = new Map<string, FlightEntry>();

  constructor(private readonly store: CommandStateStore) {}

  async preProcess(envelope: CommandEnvelope, orgId?: string): Promise<IdempotencyDecision> {
    const commandId = envelope.commandId;
    const existing = await this.store.get(commandId);
    if (existing !== null) return this.decideExisting(envelope, existing);

    const flight = this.flights.get(commandId);
    if (flight !== undefined) {
      return { kind: 'attach', wait: flight.settled, record: flight.record };
    }

    const record = makeAcceptedRecord(envelope, orgId);
    const created = await this.store.create(commandId, record);
    if (!created.created) {
      const rel = await this.store.get(commandId);
      if (rel !== null) return this.decideExisting(envelope, rel);
    }
    return this.registerRun(commandId, record);
  }

  async markRunning(envelope: CommandEnvelope, record: CommandStateRecord): Promise<void> {
    const next: CommandStateRecord = {
      ...record,
      status: 'running',
      startedAt: record.startedAt ?? new Date().toISOString(),
    };
    await this.store.put(envelope.commandId, next);
  }

  async settle(
    envelope: CommandEnvelope,
    outcome: CommandOutcome,
    record: CommandStateRecord,
  ): Promise<CommandStateRecord> {
    const next = toTerminalRecord(envelope, outcome, record);
    // 终态保护：既有终态不被回写覆盖（契约 §6）。
    const current = await this.store.get(envelope.commandId);
    if (current !== null && isTerminal(current) && !sameTerminal(current, next)) {
      return current;
    }
    await this.store.put(envelope.commandId, next);
    const flight = this.flights.get(envelope.commandId);
    flight?.resolve(outcome);
    return next;
  }

  /**
   * 死信落定终态回写（B33-I22-r3）：把该 commandId 置 `failed` / `retryable=false`，
   * `error` 带死信原因（code 见 `dlqErrorCode`，message 保留 reason 原文）。
   *
   * - 终态保护：既有终态不被回写覆盖（与 `settle()` 同一 `isTerminal` 判定）；
   * - 记录不存在时按 accepted 初始记录兜底落一条（死信路径此前可能未走过 preProcess）；
   * - 回写后 resolve 同 commandId 的在途挂载条目，避免 attach 等待悬挂；
   * - KV 读写异常向上抛，由 worker 侧兜底告警，**不阻止死信发布与 TERM**（死信留痕优先）。
   */
  async settleDlqTerminal(
    envelope: CommandEnvelope,
    reason: DlqReason,
  ): Promise<CommandStateRecord | null> {
    const current = await this.store.get(envelope.commandId);
    if (current !== null && isTerminal(current)) return current;
    const record = current ?? makeAcceptedRecord(envelope);
    const outcome: CommandOutcome = {
      status: 'failed',
      retryable: false,
      error: { code: dlqErrorCode(reason), message: reason },
    };
    const next = toTerminalRecord(envelope, outcome, record);
    await this.store.put(envelope.commandId, next);
    const flight = this.flights.get(envelope.commandId);
    flight?.resolve(outcome);
    return next;
  }

  release(commandId: string): void {
    this.flights.delete(commandId);
  }

  private decideExisting(
    envelope: CommandEnvelope,
    existing: CommandStateRecord,
  ): IdempotencyDecision {
    if (isTerminal(existing)) return { kind: 'replay', record: existing };
    const flight = this.flights.get(envelope.commandId);
    if (flight !== undefined) return { kind: 'attach', wait: flight.settled, record: existing };
    // 前一实例崩溃 / 上次可重试失败留下的中间态：本实例接管续跑，attempt 计一次新尝试。
    return this.registerRun(envelope.commandId, { ...existing, attempt: existing.attempt + 1 });
  }

  private registerRun(commandId: string, record: CommandStateRecord): IdempotencyDecision {
    const d = deferred<CommandOutcome>();
    this.flights.set(commandId, { record, settled: d.promise, resolve: d.resolve });
    return { kind: 'run', record };
  }
}

function sameTerminal(a: CommandStateRecord, b: CommandStateRecord): boolean {
  return a.status === b.status && a.retryable === b.retryable;
}
