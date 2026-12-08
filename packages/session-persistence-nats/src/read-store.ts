/**
 * B32-I06 · NATS 持久化后端读路径与恢复。
 *
 * 读侧契约：`open`（读句柄）/ `read` / `stat` / `list`；header KV 租约的
 * CAS 接管；序号缺口进损坏分支，返回固定错误码 {@link SESSION_EVENTS_GAP}，
 * 不静默跳过。
 *
 * 租约口径：header 记录带 `owner` / `leaseExpiresAt` / `revision`；写归属由
 * KV 比较并交换（CAS）登记。active owner 未过期时第二次写归属申请拒绝；过期后
 * 另一实例 CAS 成功接管。跨进程租约的续期与旧句柄失权回检归装配层，本文件只
 * 提供读侧与认领原语。`src/index.ts` 导出归 I04，本条不改。
 *
 * 传输端口 {@link NatsReadTransport} 与真实 nats 适配解耦；测试用内存假实现，
 * 不连 JetStream。
 */
import {
  assertStoredId,
  assertVersion,
  SessionAlreadyOwnedError,
  SessionHandleClosedError,
  SessionOwnershipLostError,
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  SessionReadOnlyError,
  validateStoredEvents,
  type SessionHandle,
  type SessionHandleReadResult,
  type SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence';
import {
  SessionLogOffset,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
  type SessionSeedEventState,
} from '@deepseek-ai/dsh-session';
import type { StoredHeaderRecord } from './write-store.js';

/**
 * 序号缺口固定错误码：流内事件从 seq 0 起不连续（缺号），读侧拒绝回放，
 * 不静默跳过中间事件。
 *
 * 口径分层（BD27）：这里校验的 `seq` 是**存储内序**（同一会话内从 0 起的
 * 连续位置）；`eventId` 是**跨层幂等键**（写侧重发去重用）。二者不是一回事，
 * 不能互换：seq 随批次落位变化，eventId 跟随外部事件标识；缺口判定只认 seq。
 */
export const SESSION_EVENTS_GAP = 'SESSION_EVENTS_GAP' as const;

/** header KV 记录在读侧增补的租约与 CAS 字段。 */
export interface LeasedHeaderRecord extends StoredHeaderRecord {
  /** 当前写属主实例标识；`null` 表示无人持有。 */
  readonly owner: string | null;
  /** 租约过期时刻（epoch ms）；`null` 表示未持有。 */
  readonly leaseExpiresAt: number | null;
  /** KV 修订号，CAS 比对基线。 */
  readonly revision: number;
}

/** 流内一条已持久化事件（逻辑 seq + 深快照事件体）。 */
export interface StoredEvent {
  readonly seq: number;
  readonly event: SessionEvent;
}

/** 一次成功认领的写归属凭据。 */
export interface LeaseOwnership {
  readonly sessionId: SessionId;
  readonly owner: string;
  readonly revision: number;
  readonly leaseExpiresAt: number;
}

/**
 * 读路径传输端口：header KV 读 / 列、事件流读回、header CAS 写。
 * 真实 nats 适配由装配层注入；CAS 冲突由实现方抛带 `casConflict` 标记的错误。
 */
export interface NatsReadTransport {
  readHeader(sessionId: SessionId): Promise<LeasedHeaderRecord | null>;
  listHeaders(): Promise<readonly LeasedHeaderRecord[]>;
  readEvents(sessionId: SessionId): Promise<readonly StoredEvent[]>;
  /** CAS 写 header；`expectedRevision` 与存储修订号不符时抛 CAS 冲突错误。 */
  putHeaderCas(
    sessionId: SessionId,
    record: LeasedHeaderRecord,
    expectedRevision: number,
  ): Promise<number>;
}

/** 读侧配置。 */
export interface NatsReadStoreConfig {
  /** 本实例标识（写归属登记用）。 */
  readonly instanceId: string;
  /** 租约有效期 ms。 */
  readonly leaseTtlMs: number;
}

/** CAS 冲突错误（传输端口实现抛出，store 转成归属拒绝）。 */
export class NatsCasConflictError extends Error {
  constructor(readonly sessionId: SessionId, readonly expectedRevision: number) {
    super(`header CAS conflict for "${sessionId}": expected revision ${expectedRevision}`);
    this.name = 'NatsCasConflictError';
  }
}

/**
 * 按 seq（存储内序，非跨层 eventId）升序校验连续无缺口；缺口抛
 * {@link SessionPersistenceCorruptionError}。
 */
function assertNoGap(id: SessionId, events: readonly StoredEvent[]): SessionEvent[] {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  for (let index = 0; index < sorted.length; index += 1) {
    const current = sorted[index];
    if (current === undefined) continue;
    if (current.seq !== index) {
      throw new SessionPersistenceCorruptionError(
        `${SESSION_EVENTS_GAP} session "${id}": event seq gap at index ${index}, expected ${index}, got ${current.seq}（seq 为存储内序；eventId 为跨层幂等键，二者不等价）`,
        { cause: new Error(`gap: missing seq between ${index - 1} and ${current.seq}`) },
      );
    }
  }
  return sorted.map((item) => item.event);
}

/** 读句柄：只观察已持久化日志，不持写归属；变更操作一律拒绝。 */
export class NatsReadHandle implements SessionHandle {
  readonly access = 'read' as const;
  private closed = false;

  constructor(
    readonly id: SessionId,
    readonly header: SessionHeader,
    readonly inheritedEventCount: SessionLogOffset,
    private readonly events: readonly SessionEvent[],
    private readonly release: () => void,
  ) {}

  async read(offset = 0, length?: number): Promise<SessionHandleReadResult> {
    this.assertOpen();
    const start = Number(offset);
    const slice = length === undefined
      ? this.events.slice(start)
      : this.events.slice(start, start + Number(length));
    const eventState: SessionSeedEventState = 'detached';
    return { eventState, events: [...slice] };
  }

  async append(_events: readonly SessionEvent[], _options?: { signal?: AbortSignal }): Promise<void> {
    this.assertOpen();
    throw new SessionReadOnlyError(this.id, 'append');
  }

  async flush(_options?: { signal?: AbortSignal }): Promise<void> {
    this.assertOpen();
    throw new SessionReadOnlyError(this.id, 'flush');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.release();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private assertOpen(): void {
    if (this.closed) throw new SessionHandleClosedError(this.id, 'operation');
  }
}

/**
 * 读侧服务入口：`stat` / `list` / `openRead` / 租约认领。
 * 完整 `SessionPersistence` 子类装配（create/open/flush 合并写侧）归后续集成。
 */
export class NatsReadStore {
  private readonly handles = new Map<SessionId, NatsReadHandle>();

  constructor(
    private readonly transport: NatsReadTransport,
    private readonly config: NatsReadStoreConfig,
  ) {}

  /** 观察一条已存会话的元数据快照；不存在返回 `undefined`。 */
  async stat(sessionId: SessionId): Promise<SessionPersistenceSnapshot | undefined> {
    const record = await this.transport.readHeader(sessionId);
    if (record === null) return undefined;
    assertStoredId(sessionId, record.header);
    assertVersion(record.header);
    return {
      header: record.header,
      revision: SessionPersistenceRevision(`${sessionId}:${record.revision}`),
      eventCount: record.eventCount,
    };
  }

  /** 列出本进程可见的全部已存会话快照，顺序不保证。 */
  async list(): Promise<readonly SessionPersistenceSnapshot[]> {
    const records = await this.transport.listHeaders();
    return records.map((record) => {
      assertStoredId(record.header.id, record.header);
      assertVersion(record.header);
      return {
        header: record.header,
        revision: SessionPersistenceRevision(`${record.header.id}:${record.revision}`),
        eventCount: record.eventCount,
      };
    });
  }

  /**
   * 打开一条已存会话的读句柄。事件流读回后先校验词汇/格式，再校验序号连续；
   * 缺口进损坏分支，不静默跳过。
   */
  async openRead(sessionId: SessionId): Promise<NatsReadHandle> {
    const record = await this.transport.readHeader(sessionId);
    if (record === null) throw new SessionPersistenceNotFoundError(sessionId);
    assertStoredId(sessionId, record.header);
    assertVersion(record.header);
    const stored = await this.transport.readEvents(sessionId);
    const events = validateStoredEvents(record.header, assertNoGap(sessionId, stored));
    const handle = new NatsReadHandle(
      sessionId,
      record.header,
      SessionLogOffset(record.inheritedEventCount),
      events,
      () => this.handles.delete(sessionId),
    );
    this.handles.set(sessionId, handle);
    return handle;
  }

  /**
   * 认领写归属（CAS）。active owner 未过期 → {@link SessionAlreadyOwnedError}；
   * 租约过期或无人持有 → CAS 成功接管，返回新归属凭据。
   * @param now 当前 epoch ms（可注入便于过期测试）。
   */
  async claimLease(sessionId: SessionId, now: number = Date.now()): Promise<LeaseOwnership> {
    const record = await this.transport.readHeader(sessionId);
    if (record === null) throw new SessionPersistenceNotFoundError(sessionId);
    assertStoredId(sessionId, record.header);
    assertVersion(record.header);

    const active = record.owner !== null
      && record.leaseExpiresAt !== null
      && record.leaseExpiresAt > now;
    if (active) throw new SessionAlreadyOwnedError(sessionId);

    const leaseExpiresAt = now + this.config.leaseTtlMs;
    const next: LeasedHeaderRecord = {
      ...record,
      owner: this.config.instanceId,
      leaseExpiresAt,
      revision: record.revision,
    };
    let revision: number;
    try {
      revision = await this.transport.putHeaderCas(sessionId, next, record.revision);
    } catch (error: unknown) {
      if (error instanceof NatsCasConflictError) throw new SessionAlreadyOwnedError(sessionId);
      throw error;
    }
    return { sessionId, owner: this.config.instanceId, revision, leaseExpiresAt };
  }

  /** 校验凭据仍为本实例且租约未过期；失权抛 {@link SessionOwnershipLostError}。 */
  assertActiveOwner(ownership: LeaseOwnership, now: number = Date.now()): void {
    if (ownership.owner !== this.config.instanceId) {
      throw new SessionOwnershipLostError(ownership.sessionId);
    }
    if (ownership.leaseExpiresAt <= now) {
      throw new SessionOwnershipLostError(ownership.sessionId);
    }
  }

  /** 关闭本实例全部读句柄。 */
  async close(): Promise<void> {
    for (const handle of [...this.handles.values()]) await handle.close();
  }
}
