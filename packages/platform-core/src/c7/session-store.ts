import {
  AgUiEventProjector,
  type AgUiEvent,
  type AgUiProjectionPolicy,
  type AgUiViewer,
} from '@dsh/shared';
import type {
  C7DeltaPage,
  C7IngestOutcome,
  C7NormalizedEvent,
  C7SessionStoreOptions,
  C7Snapshot,
  C7StreamItem,
} from './c7.types.js';
import { C7StateAccumulator } from './state.js';

export class C7SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`C7 session not found: ${sessionId}`);
    this.name = 'C7SessionNotFoundError';
  }
}

export class C7ProjectionContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'C7ProjectionContextError';
  }
}

/** 毒消息占位 eventId：同 sequence 后续出现任何真实事件都视为身份冲突。 */
const QUARANTINED_EVENT_ID = '<c7:quarantined>';

interface CanonicalRecord {
  event: C7NormalizedEvent['event'];
  warnings: readonly string[];
}

interface ProjectedRecord {
  cursor: number;
  canonicalSequence: number;
  event: AgUiEvent;
}

interface ProjectionState {
  viewer: AgUiViewer;
  policy: AgUiProjectionPolicy;
  projector: AgUiEventProjector;
  records: ProjectedRecord[];
  /** 最新投递游标；0 表示无投影事件。 */
  cursor: number;
  firstCursor: number;
  dropped: number;
}

interface Subscriber {
  cursor: number;
  listener: (item: C7StreamItem) => void;
}

interface SessionState {
  sessionId: string;
  canonical: CanonicalRecord[];
  firstSequence: number;
  lastSequence: number;
  historyTruncated: boolean;
  /** 缺口事件：sequence 不连续时暂存，等 catch-up 补齐后按序应用。 */
  buffer: Map<number, C7NormalizedEvent>;
  /** 已确认无法 normalize 的 sequence；只跳过该 sequence，仍保持 resync/quarantine。 */
  quarantined: Map<number, string>;
  sequenceIds: Map<number, string>;
  eventIds: Map<string, number>;
  resyncRequired: boolean;
  resyncReason: string | null;
  terminalConflicts: number;
  consistencyConflicts: number;
  toolCallsCapability: boolean;
  state: C7StateAccumulator;
  projection: ProjectionState | null;
  subscribers: Set<Subscriber>;
}

/**
 * C7 内存 session store。
 *
 * - 不落盘、不写 NATS；所有状态可从 JetStream replay 重建；
 * - sequence 连续才推进 lastSequence，缺口必须显式 resync，绝不静默跳号；
 * - 毒消息按 sequence 隔离（quarantine），后续合法消息仍可消费，但 resync 保留；
 * - 投影按 viewer 懒初始化，避免在 NATS ingest 时凭空猜测 owner；
 * - 每个查询/SSE 客户端有独立 cursor，互不影响。
 */
export class C7SessionStore {
  private readonly sessions = new Map<string, SessionState>();
  private readonly maxEventsPerSession: number;
  private readonly maxProjectedEventsPerSession: number;

  constructor(options: C7SessionStoreOptions) {
    if (options.maxEventsPerSession <= 0 || options.maxProjectedEventsPerSession <= 0) {
      throw new Error('C7 session store limits must be positive');
    }
    this.maxEventsPerSession = options.maxEventsPerSession;
    this.maxProjectedEventsPerSession = options.maxProjectedEventsPerSession;
  }

  sessionIds(): string[] {
    return Array.from(this.sessions.keys());
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** 授权通过但 NATS 尚无事件的 session 也应有空 snapshot；不创建任何持久状态。 */
  openSession(sessionId: string): void {
    this.getOrCreate(sessionId);
  }

  ingest(normalized: C7NormalizedEvent): C7IngestOutcome {
    const event = normalized.event;
    const session = this.getOrCreate(event.sessionId);
    return this.ingestInto(session, normalized);
  }

  ingestBatch(events: readonly C7NormalizedEvent[]): C7IngestOutcome[] {
    return events.map((event) => this.ingest(event));
  }

  /**
   * catch-up 合并。只有同时满足以下条件才清除 resync：
   * - catchUpComplete=true（consumer 无 pending、未触上限/超时/错误）；
   * - 返回事件覆盖 lastSequence+1（空 session 允许空结果）；
   * - drain 后 buffer 为空、历史未截断、无 quarantine/冲突。
   */
  ingestCatchUp(
    sessionId: string,
    events: readonly C7NormalizedEvent[],
    catchUpComplete: boolean,
  ): C7IngestOutcome {
    const session = this.getOrCreate(sessionId);
    // coverage 必须针对 catch-up 开始前缺失的首个 sequence；
    // drain 之后再取 lastSequence+1 会把“已补齐”误判为“未覆盖”。
    const baseLastSequence = session.lastSequence;
    for (const event of events) {
      if (event.event.sessionId !== sessionId) continue;
      if (this.isIdentityConflict(session, event.event.sequence, event.event.eventId)) {
        this.recordIdentityConflict(session, event.event.sequence);
        continue;
      }
      if (event.event.sequence <= session.lastSequence) continue;
      if (session.buffer.has(event.event.sequence)) continue;
      this.rememberIdentity(session, event.event.sequence, event.event.eventId);
      session.buffer.set(event.event.sequence, event);
    }

    this.drain(session);
    const expected = baseLastSequence + 1;
    const deliveredSequences = events
      .filter((event) => event.event.sessionId === sessionId)
      .map((event) => event.event.sequence)
      .sort((left, right) => left - right);
    // “补齐”判定：
    // - complete=true 表示 consumer 已无 pending，NATS 中不存在更多事件；
    // - 空结果只在空 session（expected=0）时成立；
    // - 有结果时，最早 sequence 必须覆盖缺口起点，最晚 sequence 不得回退到
    //   baseLastSequence 之前，否则说明 retention 截断或读取不一致。
    const coverage =
      deliveredSequences.length === 0
        ? expected === 0
        : deliveredSequences[0]! <= expected &&
          deliveredSequences[deliveredSequences.length - 1]! >= baseLastSequence;
    const bufferEmpty = session.buffer.size === 0;

    if (!catchUpComplete) {
      this.setResync(session, 'catch-up-incomplete');
    } else if (!coverage) {
      this.setResync(session, `catch-up-does-not-cover:${expected}`);
    } else if (!bufferEmpty) {
      this.setResync(session, `catch-up-gap:${expected}`);
    }

    if (
      catchUpComplete &&
      coverage &&
      bufferEmpty &&
      !session.historyTruncated &&
      this.canClearResync(session)
    ) {
      this.clearResyncState(session);
    }

    return {
      status: this.isResyncRequired(session) ? 'resyncing' : 'applied',
      canonicalSequence: session.lastSequence,
      expectedSequence: session.lastSequence + 1,
    };
  }

  /**
   * 毒消息隔离：只跳过指定 sequence，保持永久 resync；后续 valid 事件继续处理。
   * 若 poison sequence 尚未到达，则先记录，等缺口补齐到它时再跳过。
   */
  markPoison(sessionId: string, sequence: number, reason: string): C7IngestOutcome {
    const session = this.getOrCreate(sessionId);
    if (!Number.isInteger(sequence) || sequence < 0) {
      return {
        status: 'ignored',
        canonicalSequence: session.lastSequence,
        expectedSequence: session.lastSequence + 1,
        receivedSequence: sequence,
      };
    }
    if (sequence <= session.lastSequence) {
      return {
        status: 'duplicate',
        canonicalSequence: session.lastSequence,
        expectedSequence: session.lastSequence + 1,
        receivedSequence: sequence,
      };
    }
    if (!session.quarantined.has(sequence)) {
      session.quarantined.set(sequence, reason);
      session.sequenceIds.set(sequence, QUARANTINED_EVENT_ID);
      this.setResync(session, `poison-event:${sequence}:${reason}`);
    }
    this.drain(session);
    return {
      status: this.isResyncRequired(session) ? 'resyncing' : 'ignored',
      canonicalSequence: session.lastSequence,
      expectedSequence: session.lastSequence + 1,
      receivedSequence: sequence,
    };
  }

  markResync(sessionId: string, reason: string): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined) return;
    this.setResync(session, reason);
  }

  markAllResync(reason: string): void {
    for (const session of this.sessions.values()) this.setResync(session, reason);
  }

  clearResync(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined) return;
    if (!this.canClearResync(session)) return;
    this.clearResyncState(session);
  }

  ensureProjection(sessionId: string, viewer: AgUiViewer, policy: AgUiProjectionPolicy): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined) throw new C7SessionNotFoundError(sessionId);
    if (session.projection !== null) {
      const existing = session.projection.viewer;
      if (
        existing.orgId !== viewer.orgId ||
        existing.principal.type !== viewer.principal.type ||
        existing.principal.id !== viewer.principal.id
      ) {
        throw new C7ProjectionContextError('projection viewer does not match the established session owner');
      }
      return;
    }

    const projector = new AgUiEventProjector({ viewer, policy, allowThinking: false });
    const projection: ProjectionState = {
      viewer,
      policy,
      projector,
      records: [],
      cursor: 0,
      firstCursor: 1,
      dropped: 0,
    };
    session.projection = projection;
    session.toolCallsCapability = (policy.allowedToolNames?.length ?? 0) > 0;
    for (const record of session.canonical) {
      this.projectRecord(session, record.event, false);
    }
  }

  snapshot(sessionId: string): C7Snapshot {
    const session = this.sessions.get(sessionId);
    if (session === undefined) throw new C7SessionNotFoundError(sessionId);
    return this.buildSnapshot(session);
  }

  /** 按投影 cursor 分页；cursor 是 AG-UI SSE 的 opaque 投递游标。 */
  delta(sessionId: string, afterCursor: number, limit: number): C7DeltaPage {
    const session = this.sessions.get(sessionId);
    if (session === undefined) throw new C7SessionNotFoundError(sessionId);
    const projection = session.projection;
    if (projection === null) {
      return this.emptyPage(session, 0, true);
    }

    const safeLimit = Math.max(1, Math.min(Math.trunc(limit), this.maxProjectedEventsPerSession));
    if (this.isStaleCursor(session, projection, afterCursor)) {
      return this.emptyPage(session, projection.cursor, true);
    }

    const remaining = projection.records.filter((record) => record.cursor > afterCursor);
    if (remaining.length === 0) {
      return this.emptyPage(session, afterCursor, false);
    }

    // 同一 canonical 事件可能产生多个 AG-UI frame，分页只能在事件边界切分：
    // 否则 nextAfterSequence 会指向只投递了一半的事件，按 sequence 续读会
    // 静默跳过该事件剩余 frame。这里按事件分组选页；单个事件超过 limit
    // 时整组返回，保证任何 pageSize 下都能前进且不拆帧。
    const groups: ProjectedRecord[][] = [];
    for (const record of remaining) {
      const current = groups[groups.length - 1];
      if (current !== undefined && current[current.length - 1]!.canonicalSequence === record.canonicalSequence) {
        current.push(record);
      } else {
        groups.push([record]);
      }
    }

    const selected: ProjectedRecord[] = [];
    for (const group of groups) {
      if (selected.length > 0 && selected.length + group.length > safeLimit) break;
      selected.push(...group);
    }

    const last = selected[selected.length - 1]!;
    const nextCursor = last.cursor;
    // selected 只包含完整事件（或起始 cursor 落在事件中间时，返回该事件的
    // 全部剩余 frame），因此 last.canonicalSequence 是本页完整覆盖的水位。
    const nextAfterSequence = last.canonicalSequence;
    return {
      sessionId,
      events: selected.map((record) => record.event),
      cursor: nextCursor,
      canonicalSequence: session.lastSequence,
      nextAfterSequence,
      hasMore: projection.records.some((record) => record.cursor > nextCursor),
      resyncRequired: this.isResyncRequired(session),
    };
  }

  /**
   * 按 canonical sequence 分页：一页只包含 sequence > afterSequence 的完整事件
   * （同一 canonical 事件的多个 AG-UI frame 不会被拆到两页）。
   */
  deltaBySequence(sessionId: string, afterSequence: number, limit: number): C7DeltaPage {
    const session = this.sessions.get(sessionId);
    if (session === undefined) throw new C7SessionNotFoundError(sessionId);
    const projection = session.projection;
    if (projection === null) {
      return this.emptyPage(session, 0, true);
    }
    if (this.isStaleSequence(session, projection, afterSequence)) {
      return this.emptyPage(session, projection.cursor, true);
    }

    const safeLimit = Math.max(1, Math.min(Math.trunc(limit), this.maxProjectedEventsPerSession));
    const records = projection.records.filter(
      (record) => record.canonicalSequence > afterSequence,
    );
    const selected: ProjectedRecord[] = [];
    let lastSequence = afterSequence;
    let counted = 0;
    for (const record of records) {
      if (record.canonicalSequence !== lastSequence) {
        if (counted >= safeLimit) break;
        counted += 1;
        lastSequence = record.canonicalSequence;
      }
      selected.push(record);
    }
    const nextCursor =
      selected.length > 0 ? selected[selected.length - 1]!.cursor : projection.cursor;
    const nextAfterSequence =
      selected.length > 0 ? lastSequence : Math.max(afterSequence, session.lastSequence);
    return {
      sessionId,
      events: selected.map((record) => record.event),
      cursor: nextCursor,
      canonicalSequence: session.lastSequence,
      nextAfterSequence,
      hasMore: records.some((record) => record.canonicalSequence > lastSequence),
      resyncRequired: this.isResyncRequired(session),
    };
  }

  /** 校验 afterCursor 对应的 canonical sequence；cursor=0 返回 -1（首个事件之前）。 */
  canonicalSequenceAtCursor(sessionId: string, cursor: number): number | undefined {
    const session = this.sessions.get(sessionId);
    if (session === undefined) throw new C7SessionNotFoundError(sessionId);
    const projection = session.projection;
    if (projection === null) return undefined;
    if (!Number.isInteger(cursor) || cursor < 0 || cursor > projection.cursor) return undefined;
    if (cursor === 0) return -1;
    return projection.records.find((record) => record.cursor === cursor)?.canonicalSequence;
  }

  /**
   * 订阅投影事件。cursor 过期/有缺口时先发 snapshot（resync），再转 live。
   * 返回的函数只移除 C7 订阅者；绝不触发 run cancel 或领域状态写入。
   */
  subscribe(
    sessionId: string,
    afterCursor: number,
    listener: (item: C7StreamItem) => void,
    options: { sendInitialResync?: boolean } = {},
  ): () => void {
    const session = this.sessions.get(sessionId);
    if (session === undefined) throw new C7SessionNotFoundError(sessionId);
    const projection = session.projection;
    if (projection === null) throw new C7ProjectionContextError('projection must be initialized before subscribe');

    const subscriber: Subscriber = { cursor: afterCursor, listener };
    if (this.isStaleCursor(session, projection, afterCursor)) {
      subscriber.cursor = projection.cursor;
      if (options.sendInitialResync !== false) {
        listener({ kind: 'resync', snapshot: this.buildSnapshot(session) });
      }
    } else {
      for (const record of projection.records) {
        if (record.cursor <= subscriber.cursor) continue;
        subscriber.cursor = record.cursor;
        listener({ kind: 'event', cursor: record.cursor, event: record.event });
      }
    }

    session.subscribers.add(subscriber);
    return () => {
      session.subscribers.delete(subscriber);
    };
  }

  /** 按 canonical sequence 恢复：回放 sequence > afterSequence 的全部投影 frame。 */
  subscribeAfterSequence(
    sessionId: string,
    afterSequence: number,
    listener: (item: C7StreamItem) => void,
    options: { sendInitialResync?: boolean } = {},
  ): () => void {
    const session = this.sessions.get(sessionId);
    if (session === undefined) throw new C7SessionNotFoundError(sessionId);
    const projection = session.projection;
    if (projection === null) throw new C7ProjectionContextError('projection must be initialized before subscribe');

    const subscriber: Subscriber = { cursor: 0, listener };
    if (this.isStaleSequence(session, projection, afterSequence)) {
      subscriber.cursor = projection.cursor;
      if (options.sendInitialResync !== false) {
        listener({ kind: 'resync', snapshot: this.buildSnapshot(session) });
      }
    } else {
      for (const record of projection.records) {
        if (record.canonicalSequence <= afterSequence) continue;
        subscriber.cursor = record.cursor;
        listener({ kind: 'event', cursor: record.cursor, event: record.event });
      }
      if (subscriber.cursor === 0) subscriber.cursor = projection.cursor;
    }

    session.subscribers.add(subscriber);
    return () => {
      session.subscribers.delete(subscriber);
    };
  }

  /** 排障用：只暴露计数与稳定 reason，不返回 payload。 */
  diagnostics(sessionId: string): {
    canonicalEvents: number;
    bufferedEvents: number;
    quarantinedEvents: number;
    projectedEvents: number;
    droppedProjections: number;
    resyncRequired: boolean;
    resyncReason: string | null;
    terminalConflicts: number;
    consistencyConflicts: number;
    firstSequence: number;
    lastSequence: number;
  } {
    const session = this.sessions.get(sessionId);
    if (session === undefined) throw new C7SessionNotFoundError(sessionId);
    return {
      canonicalEvents: session.canonical.length,
      bufferedEvents: session.buffer.size,
      quarantinedEvents: session.quarantined.size,
      projectedEvents: session.projection?.records.length ?? 0,
      droppedProjections: session.projection?.dropped ?? 0,
      resyncRequired: this.isResyncRequired(session),
      resyncReason: session.resyncReason,
      terminalConflicts: session.terminalConflicts,
      consistencyConflicts: session.consistencyConflicts,
      firstSequence: session.firstSequence,
      lastSequence: session.lastSequence,
    };
  }

  private getOrCreate(sessionId: string): SessionState {
    const existing = this.sessions.get(sessionId);
    if (existing !== undefined) return existing;
    const created: SessionState = {
      sessionId,
      canonical: [],
      firstSequence: -1,
      lastSequence: -1,
      historyTruncated: false,
      buffer: new Map(),
      quarantined: new Map(),
      sequenceIds: new Map(),
      eventIds: new Map(),
      resyncRequired: false,
      resyncReason: null,
      terminalConflicts: 0,
      consistencyConflicts: 0,
      toolCallsCapability: false,
      state: new C7StateAccumulator(),
      projection: null,
      subscribers: new Set(),
    };
    this.sessions.set(sessionId, created);
    return created;
  }

  private ingestInto(session: SessionState, normalized: C7NormalizedEvent): C7IngestOutcome {
    const sequence = normalized.event.sequence;
    if (this.isIdentityConflict(session, sequence, normalized.event.eventId)) {
      return this.recordIdentityConflict(session, sequence);
    }
    if (sequence <= session.lastSequence) {
      return {
        status: 'duplicate',
        canonicalSequence: session.lastSequence,
        expectedSequence: session.lastSequence + 1,
        receivedSequence: sequence,
      };
    }
    if (sequence > session.lastSequence + 1) {
      this.rememberIdentity(session, sequence, normalized.event.eventId);
      session.buffer.set(sequence, normalized);
      this.setResync(session, `sequence-gap:${session.lastSequence + 1}..${sequence - 1}`);
      return {
        status: session.resyncRequired ? 'gap' : 'resyncing',
        canonicalSequence: session.lastSequence,
        expectedSequence: session.lastSequence + 1,
        receivedSequence: sequence,
      };
    }

    this.apply(session, normalized);
    this.drain(session);
    return {
      status: 'applied',
      canonicalSequence: session.lastSequence,
      expectedSequence: session.lastSequence + 1,
      receivedSequence: sequence,
    };
  }

  private drain(session: SessionState): void {
    let next = session.lastSequence + 1;
    for (;;) {
      const buffered = session.buffer.get(next);
      if (buffered !== undefined) {
        session.buffer.delete(next);
        this.apply(session, buffered);
        next += 1;
        continue;
      }
      if (session.quarantined.has(next)) {
        // 只跳过已确认无法 normalize 的 sequence；quarantine 永久保留并维持 resync。
        session.lastSequence = next;
        next += 1;
        continue;
      }
      break;
    }
  }

  private apply(session: SessionState, normalized: C7NormalizedEvent): void {
    const event = normalized.event;
    if (event.sequence !== session.lastSequence + 1) {
      // 防御性：drain 只按连续 sequence 调用；这里再校验一次，绝不跳号。
      this.rememberIdentity(session, event.sequence, event.eventId);
      session.buffer.set(event.sequence, normalized);
      this.setResync(session, `unexpected-sequence:${event.sequence}`);
      return;
    }
    session.canonical.push({ event, warnings: normalized.warnings });
    session.firstSequence = session.canonical[0]!.event.sequence;
    session.lastSequence = event.sequence;
    this.rememberIdentity(session, event.sequence, event.eventId);
    this.trimCanonical(session);

    const stateResult = session.state.apply(event);
    if (stateResult.terminalConflict !== undefined) {
      session.terminalConflicts += 1;
      this.setResync(
        session,
        `terminal-conflict:${stateResult.terminalConflict.incomingType}`,
      );
    }
    if (session.projection !== null) this.projectRecord(session, event, true);
  }

  private projectRecord(
    session: SessionState,
    event: C7NormalizedEvent['event'],
    notify: boolean,
  ): void {
    const projection = session.projection;
    if (projection === null) return;
    const result = projection.projector.project(event);
    if (result.events.length === 0) {
      projection.dropped += result.dropped.length;
      return;
    }
    const created: ProjectedRecord[] = [];
    for (const projected of result.events) {
      projection.cursor += 1;
      const record: ProjectedRecord = {
        cursor: projection.cursor,
        canonicalSequence: event.sequence,
        event: projected,
      };
      projection.records.push(record);
      created.push(record);
    }
    if (notify) {
      for (const record of created) this.notifyRecord(session, record);
    }
    this.trimProjected(session);
  }

  private notifyRecord(session: SessionState, record: ProjectedRecord): void {
    for (const subscriber of Array.from(session.subscribers)) {
      if (record.cursor <= subscriber.cursor) continue;
      subscriber.cursor = record.cursor;
      try {
        subscriber.listener({ kind: 'event', cursor: record.cursor, event: record.event });
      } catch {
        session.subscribers.delete(subscriber);
      }
    }
  }

  private notifyResync(session: SessionState): void {
    if (session.subscribers.size === 0) return;
    const snapshot = this.buildSnapshot(session);
    for (const subscriber of Array.from(session.subscribers)) {
      subscriber.cursor = snapshot.cursor;
      try {
        subscriber.listener({ kind: 'resync', snapshot });
      } catch {
        session.subscribers.delete(subscriber);
      }
    }
  }

  private buildSnapshot(session: SessionState): C7Snapshot {
    return {
      sessionId: session.sessionId,
      cursor: session.projection?.cursor ?? 0,
      canonicalSequence: session.lastSequence,
      resyncRequired: this.isResyncRequired(session),
      state: session.state.snapshot(session.toolCallsCapability),
    };
  }

  private emptyPage(session: SessionState, cursor: number, resyncRequired: boolean): C7DeltaPage {
    return {
      sessionId: session.sessionId,
      events: [],
      cursor,
      canonicalSequence: session.lastSequence,
      nextAfterSequence: Math.max(0, session.lastSequence),
      hasMore: false,
      resyncRequired,
    };
  }

  private isResyncRequired(session: SessionState): boolean {
    return (
      session.resyncRequired ||
      session.historyTruncated ||
      session.quarantined.size > 0 ||
      session.terminalConflicts > 0 ||
      session.consistencyConflicts > 0
    );
  }

  private canClearResync(session: SessionState): boolean {
    return (
      !session.historyTruncated &&
      session.quarantined.size === 0 &&
      session.terminalConflicts === 0 &&
      session.consistencyConflicts === 0
    );
  }

  private setResync(session: SessionState, reason: string): void {
    const changed = !session.resyncRequired || session.resyncReason !== reason;
    session.resyncRequired = true;
    session.resyncReason = reason;
    if (changed) this.notifyResync(session);
  }

  private clearResyncState(session: SessionState): void {
    if (!session.resyncRequired) return;
    if (!this.canClearResync(session)) return;
    session.resyncRequired = false;
    session.resyncReason = null;
    this.notifyResync(session);
  }

  private isStaleCursor(
    session: SessionState,
    projection: ProjectionState,
    afterCursor: number,
  ): boolean {
    if (!Number.isInteger(afterCursor) || afterCursor < 0) return true;
    if (afterCursor > projection.cursor) return true;
    if (this.isResyncRequired(session)) return true;
    if (projection.records.length > 0 && afterCursor < projection.firstCursor - 1) return true;
    return false;
  }

  private isStaleSequence(
    session: SessionState,
    projection: ProjectionState,
    afterSequence: number,
  ): boolean {
    if (!Number.isInteger(afterSequence) || afterSequence < 0) return true;
    if (afterSequence > session.lastSequence) return true;
    if (this.isResyncRequired(session)) return true;
    if (session.lastSequence < 0) return afterSequence !== 0;
    if (
      projection.records.length > 0 &&
      afterSequence < projection.records[0]!.canonicalSequence - 1
    ) {
      return true;
    }
    return false;
  }

  private isIdentityConflict(
    session: SessionState,
    sequence: number,
    eventId: string,
  ): boolean {
    const knownSequenceId = session.sequenceIds.get(sequence);
    if (knownSequenceId !== undefined && knownSequenceId !== eventId) return true;
    const knownEventSequence = session.eventIds.get(eventId);
    if (knownEventSequence !== undefined && knownEventSequence !== sequence) return true;
    return false;
  }

  private recordIdentityConflict(session: SessionState, sequence: number): C7IngestOutcome {
    session.consistencyConflicts += 1;
    this.setResync(session, `sequence-event-id-conflict:${sequence}`);
    return {
      status: 'conflict',
      canonicalSequence: session.lastSequence,
      expectedSequence: session.lastSequence + 1,
      receivedSequence: sequence,
    };
  }

  private rememberIdentity(session: SessionState, sequence: number, eventId: string): void {
    session.sequenceIds.set(sequence, eventId);
    session.eventIds.set(eventId, sequence);
  }

  private trimCanonical(session: SessionState): void {
    if (session.canonical.length <= this.maxEventsPerSession) return;
    const removed = session.canonical.length - this.maxEventsPerSession;
    const dropped = session.canonical.splice(0, removed);
    for (const record of dropped) {
      const sequence = record.event.sequence;
      session.sequenceIds.delete(sequence);
      if (session.eventIds.get(record.event.eventId) === sequence) {
        session.eventIds.delete(record.event.eventId);
      }
    }
    session.firstSequence = session.canonical[0]?.event.sequence ?? -1;
    session.historyTruncated = true;
  }

  private trimProjected(session: SessionState): void {
    const projection = session.projection;
    if (projection === null) return;
    if (projection.records.length <= this.maxProjectedEventsPerSession) return;
    const removed = projection.records.length - this.maxProjectedEventsPerSession;
    projection.records.splice(0, removed);
    projection.firstCursor = projection.records[0]?.cursor ?? projection.cursor + 1;
  }
}
