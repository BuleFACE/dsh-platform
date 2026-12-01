import {
  SessionSequenceGapError,
  type CanonicalEventInput,
  type CanonicalEventListener,
  type CanonicalEventLike,
  type CanonicalEventStore,
  type Unsubscribe,
} from "./store.js";

/**
 * NATS JetStream canonical event store.
 *
 * 设计要点（与 06 §2/§4 对齐）：
 * - subject：`<subjectPrefix>.<sessionId>.event`；stream 只负责事件持久化，
 *   JetStream stream sequence 不替代业务 sequence。
 * - 业务 sequence：session 内从 0 连续，由 Header KV 的 CAS 更新分配；
 *   同一 session 只允许一个 writerId 写入，writer 租约过期后由新 writer 接管并递增 epoch。
 * - eventId 幂等：`Nats-Msg-Id=eventId` 去重（受 JetStream duplicate window 限制）；另外
 *   在 KV 中保存 eventId -> event 索引，避免跨进程重启后的重复追加。
 * - 崩溃窗口：先 CAS 写入 pending（含完整 event），再 publish，再写 eventId 索引，
 *   最后 CAS 提交 lastSequence。任一步崩溃后，下一次 append 会先按 pending 恢复：
 *   若事件已在 stream 中则只补提交，不重复发布；若不在则重发。该恢复只能保证
 *   "已成功 append 的调用不产生重复业务 sequence"，不能提供 Temporal 式 Durable Execution。
 */

export interface NatsPendingEvent {
  /** 已分配业务 sequence 的完整事件。 */
  readonly event: CanonicalEventLike;
  readonly createdAt: string;
}

export interface NatsSessionHeader {
  readonly version: 1;
  readonly sessionId: string;
  readonly writerId: string;
  readonly writerEpoch: number;
  /** epoch ms；过期后允许其它 writer 通过 CAS 接管。 */
  readonly leaseExpiresAt: number;
  /** 已提交的最后业务 sequence；无事件为 -1。 */
  readonly lastSequence: number;
  readonly pending?: NatsPendingEvent;
}

export interface NatsHeaderEntry {
  readonly revision: number;
  readonly header: NatsSessionHeader;
}

export interface NatsPublishResult {
  readonly duplicate: boolean;
  readonly streamSequence: number;
}

/**
 * 传输层抽象。真实实现见 `nats-transport.ts`；单测用内存 fake 覆盖 CAS、
 * 断线、重连和失败注入，不需要外部 NATS 服务。
 */
export interface NatsEventStoreTransport {
  ensure(): Promise<void>;
  readHeader(sessionId: string): Promise<NatsHeaderEntry | null>;
  createHeader(sessionId: string, header: NatsSessionHeader): Promise<NatsHeaderEntry>;
  updateHeader(sessionId: string, header: NatsSessionHeader, revision: number): Promise<NatsHeaderEntry>;
  getEventIndex(sessionId: string, eventId: string): Promise<CanonicalEventLike | null>;
  putEventIndex(event: CanonicalEventLike): Promise<void>;
  publish(sessionId: string, event: CanonicalEventLike): Promise<NatsPublishResult>;
  /** 按 stream 顺序返回该 session 的全部事件，供 replay/恢复使用。 */
  fetchEvents(sessionId: string): Promise<readonly unknown[]>;
  /** 建立 live 订阅；返回幂等关闭函数。 */
  subscribeLive(
    sessionId: string,
    onEvent: (event: unknown) => void,
    onError: (error: unknown) => void,
  ): Promise<Unsubscribe>;
  close?(): Promise<void>;
}

export interface NatsEventStoreOptions {
  readonly writerId: string;
  readonly writerEpoch?: number;
  readonly leaseTtlMs?: number;
  /** close 等待在途 append/异步订阅投递的上限（ms）；默认 5000。 */
  readonly closeTimeoutMs?: number;
  readonly now?: () => number;
  readonly onSubscriberError?: (error: unknown, event: CanonicalEventLike) => void;
}

export class EventStoreUnavailableError extends Error {
  readonly code = "EVENT_STORE_UNAVAILABLE" as const;
  override readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "EventStoreUnavailableError";
    this.cause = cause;
  }
}

export class SessionWriterConflictError extends Error {
  readonly code = "SESSION_WRITER_CONFLICT" as const;
  readonly sessionId: string;
  readonly activeWriterId: string;
  readonly activeWriterEpoch: number;
  readonly retryAfterMs: number;

  constructor(
    sessionId: string,
    activeWriterId: string,
    activeWriterEpoch: number,
    retryAfterMs: number,
  ) {
    super(
      `session ${sessionId} is owned by writer ${activeWriterId} (epoch ${activeWriterEpoch}); retry after ${retryAfterMs}ms`,
    );
    this.name = "SessionWriterConflictError";
    this.sessionId = sessionId;
    this.activeWriterId = activeWriterId;
    this.activeWriterEpoch = activeWriterEpoch;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Transport 用该错误表示 KV CAS/版本冲突；Store 会重新读取并重试。 */
export class NatsHeaderCasError extends Error {
  readonly code = "NATS_HEADER_CAS_CONFLICT" as const;

  constructor(message = "NATS KV compare-and-set conflict") {
    super(message);
    this.name = "NatsHeaderCasError";
  }
}

export class NatsEventStoreProtocolError extends Error {
  readonly code = "EVENT_STORE_PROTOCOL" as const;

  constructor(message: string) {
    super(message);
    this.name = "NatsEventStoreProtocolError";
  }
}

const DEFAULT_LEASE_TTL_MS = 60_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
const MAX_CAS_ATTEMPTS = 8;
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

interface SessionTail {
  tail: Promise<void>;
}

interface Subscription {
  active: boolean;
  ready: boolean;
  cursor: number;
  draining: boolean;
  readonly backlog: CanonicalEventLike[];
  readonly live: CanonicalEventLike[];
  readonly deliveredIds: Set<string>;
  readonly listener: CanonicalEventListener;
}

function requireNonEmptyString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function requireSessionId(value: unknown): asserts value is string {
  requireNonEmptyString(value, "sessionId");
  if (!SESSION_ID_RE.test(value)) {
    throw new TypeError("sessionId contains unsupported characters");
  }
}

function requireCursor(value: unknown, label: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < -1) {
    throw new TypeError(`${label} must be a safe integer greater than or equal to -1`);
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" && value !== null) || typeof value === "function"
  ) && typeof (value as { readonly then?: unknown }).then === "function";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStoredEvent(value: unknown): CanonicalEventLike {
  if (!isPlainRecord(value)) {
    throw new NatsEventStoreProtocolError("stored event must be an object");
  }
  requireNonEmptyString(value.eventId, "event.eventId");
  requireNonEmptyString(value.sessionId, "event.sessionId");
  requireNonEmptyString(value.runId, "event.runId");
  requireNonEmptyString(value.type, "event.type");
  if (!("payload" in value)) {
    throw new NatsEventStoreProtocolError(`stored event ${value.eventId} has no payload`);
  }
  if (
    typeof value.sequence !== "number" ||
    !Number.isSafeInteger(value.sequence) ||
    value.sequence < 0
  ) {
    throw new NatsEventStoreProtocolError(`stored event ${value.eventId} has invalid sequence`);
  }
  return Object.freeze({ ...value, sequence: value.sequence }) as CanonicalEventLike;
}

/** eventId 只保证在 session 内唯一；本地幂等缓存也必须带 session 维度。 */
function eventCacheKey(sessionId: string, eventId: string): string {
  return `${sessionId}\u0000${eventId}`;
}

function validateInput(value: unknown): CanonicalEventInput {
  if (!isPlainRecord(value)) {
    throw new TypeError("event must be an object");
  }
  requireSessionId(value.sessionId);
  requireNonEmptyString(value.eventId, "event.eventId");
  requireNonEmptyString(value.runId, "event.runId");
  requireNonEmptyString(value.type, "event.type");
  if (!("payload" in value)) {
    throw new TypeError("event.payload is required");
  }
  if (value.sequence !== undefined) {
    if (
      typeof value.sequence !== "number" ||
      !Number.isSafeInteger(value.sequence) ||
      value.sequence < 0
    ) {
      throw new TypeError("event.sequence must be a non-negative safe integer");
    }
  }
  if (value.occurredAt !== undefined && typeof value.occurredAt !== "string") {
    throw new TypeError("event.occurredAt must be a string");
  }
  try {
    JSON.stringify(value);
  } catch (error) {
    throw new TypeError(
      `event must be JSON-serializable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return value as CanonicalEventInput;
}

function isCasConflict(error: unknown): boolean {
  return (
    error instanceof NatsHeaderCasError ||
    (isPlainRecord(error) && error.code === "NATS_HEADER_CAS_CONFLICT")
  );
}

function isWriterConflict(error: unknown): boolean {
  return error instanceof SessionWriterConflictError;
}

function validateHeader(value: unknown, sessionId: string): NatsSessionHeader {
  if (!isPlainRecord(value)) {
    throw new NatsEventStoreProtocolError(`header for session ${sessionId} is not an object`);
  }
  if (value.version !== 1 || value.sessionId !== sessionId) {
    throw new NatsEventStoreProtocolError(`header for session ${sessionId} has an unsupported shape`);
  }
  requireNonEmptyString(value.writerId, "header.writerId");
  if (
    typeof value.writerEpoch !== "number" ||
    !Number.isSafeInteger(value.writerEpoch) ||
    value.writerEpoch < 0
  ) {
    throw new NatsEventStoreProtocolError(`header for session ${sessionId} has invalid writerEpoch`);
  }
  if (
    typeof value.leaseExpiresAt !== "number" ||
    !Number.isFinite(value.leaseExpiresAt) ||
    value.leaseExpiresAt < 0
  ) {
    throw new NatsEventStoreProtocolError(`header for session ${sessionId} has invalid leaseExpiresAt`);
  }
  if (
    typeof value.lastSequence !== "number" ||
    !Number.isSafeInteger(value.lastSequence) ||
    value.lastSequence < -1
  ) {
    throw new NatsEventStoreProtocolError(`header for session ${sessionId} has invalid lastSequence`);
  }

  let pending: NatsPendingEvent | undefined;
  if (value.pending !== undefined) {
    if (!isPlainRecord(value.pending)) {
      throw new NatsEventStoreProtocolError(`header for session ${sessionId} has invalid pending`);
    }
    const event = parseStoredEvent(value.pending.event);
    if (event.sessionId !== sessionId) {
      throw new NatsEventStoreProtocolError(`pending event belongs to a different session`);
    }
    if (event.sequence !== value.lastSequence + 1) {
      throw new NatsEventStoreProtocolError(`pending event sequence is not lastSequence + 1`);
    }
    pending = Object.freeze({
      event,
      createdAt: typeof value.pending.createdAt === "string" ? value.pending.createdAt : "",
    });
  }

  return Object.freeze({
    version: 1,
    sessionId,
    writerId: value.writerId,
    writerEpoch: value.writerEpoch,
    leaseExpiresAt: value.leaseExpiresAt,
    lastSequence: value.lastSequence,
    ...(pending === undefined ? {} : { pending }),
  });
}

function validateHeaderEntry(entry: NatsHeaderEntry | null, sessionId: string): NatsHeaderEntry | null {
  if (entry === null) return null;
  if (typeof entry.revision !== "number" || !Number.isSafeInteger(entry.revision)) {
    throw new NatsEventStoreProtocolError(`header revision for session ${sessionId} is invalid`);
  }
  return Object.freeze({ revision: entry.revision, header: validateHeader(entry.header, sessionId) });
}

export class NatsEventStore implements CanonicalEventStore {
  private readonly transport: NatsEventStoreTransport;
  private readonly writerId: string;
  private readonly writerEpoch: number;
  private readonly leaseTtlMs: number;
  private readonly closeTimeoutMs: number;
  private readonly now: () => number;
  private readonly onSubscriberError?: (error: unknown, event: CanonicalEventLike) => void;

  private readonly sessions = new Map<string, SessionTail>();
  private readonly eventsById = new Map<string, CanonicalEventLike>();
  private readonly pendingById = new Map<string, Promise<CanonicalEventLike>>();
  private readonly pendingAppends = new Set<Promise<unknown>>();
  private readonly pendingDrains = new Set<Promise<unknown>>();
  private readonly subscribers = new Map<string, Set<Subscription>>();
  private ensurePromise: Promise<void> | null = null;
  private closing = false;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(transport: NatsEventStoreTransport, options: NatsEventStoreOptions) {
    requireNonEmptyString(options.writerId, "writerId");
    this.transport = transport;
    this.writerId = options.writerId;
    this.writerEpoch = options.writerEpoch ?? 1;
    this.leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.writerEpoch) || this.writerEpoch < 0) {
      throw new TypeError("writerEpoch must be a non-negative safe integer");
    }
    if (!Number.isSafeInteger(this.leaseTtlMs) || this.leaseTtlMs <= 0) {
      throw new TypeError("leaseTtlMs must be a positive safe integer");
    }
    if (!Number.isSafeInteger(this.closeTimeoutMs) || this.closeTimeoutMs <= 0) {
      throw new TypeError("closeTimeoutMs must be a positive safe integer");
    }
    this.now = options.now ?? (() => Date.now());
    this.onSubscriberError = options.onSubscriberError;
  }

  async init(): Promise<void> {
    await this.ensure();
  }

  append(event: CanonicalEventInput): Promise<CanonicalEventLike> {
    if (this.closed || this.closing) {
      return Promise.reject(new EventStoreUnavailableError("event store is closed"));
    }
    if (isPlainRecord(event)) {
      if (typeof event.sessionId === "string" && typeof event.eventId === "string") {
        const key = eventCacheKey(event.sessionId, event.eventId);
        const existing = this.eventsById.get(key);
        if (existing !== undefined) return Promise.resolve(existing);
        const pending = this.pendingById.get(key);
        if (pending !== undefined) return pending;
      }
    }

    let input: CanonicalEventInput;
    try {
      input = validateInput(event);
    } catch (error) {
      return Promise.reject(error);
    }

    const operation = this.trackAppend(this.enqueue(input.sessionId, () => this.appendInternal(input)));
    const cacheKey = eventCacheKey(input.sessionId, input.eventId);
    this.pendingById.set(cacheKey, operation);
    const clearPending = () => {
      if (this.pendingById.get(cacheKey) === operation) {
        this.pendingById.delete(cacheKey);
      }
    };
    void operation.then(clearPending, clearPending);
    return operation;
  }

  async replay(sessionId: string, afterSequence = -1): Promise<readonly CanonicalEventLike[]> {
    requireSessionId(sessionId);
    requireCursor(afterSequence, "afterSequence");
    const events = await this.readAll(sessionId);
    return Object.freeze(events.filter((event) => event.sequence > afterSequence));
  }

  subscribe(
    sessionId: string,
    listener: CanonicalEventListener,
    afterSequence?: number,
  ): Unsubscribe;
  subscribe(
    sessionId: string,
    afterSequence: number,
    listener: CanonicalEventListener,
  ): Unsubscribe;
  subscribe(
    sessionId: string,
    listenerOrCursor: CanonicalEventListener | number,
    cursorOrListener?: number | CanonicalEventListener,
  ): Unsubscribe {
    requireSessionId(sessionId);
    if (this.closed || this.closing) throw new EventStoreUnavailableError("event store is closed");
    let listener: CanonicalEventListener;
    let cursor = -1;
    if (typeof listenerOrCursor === "function") {
      listener = listenerOrCursor;
      if (cursorOrListener !== undefined) {
        requireCursor(cursorOrListener, "afterSequence");
        cursor = cursorOrListener;
      }
    } else {
      requireCursor(listenerOrCursor, "afterSequence");
      if (typeof cursorOrListener !== "function") {
        throw new TypeError("listener must be a function");
      }
      cursor = listenerOrCursor;
      listener = cursorOrListener;
    }

    let listeners = this.subscribers.get(sessionId);
    if (listeners === undefined) {
      listeners = new Set();
      this.subscribers.set(sessionId, listeners);
    }
    const ownerListeners = listeners;
    const subscription: Subscription = {
      active: true,
      ready: false,
      cursor,
      draining: false,
      backlog: [],
      live: [],
      deliveredIds: new Set(),
      listener,
    };
    ownerListeners.add(subscription);

    let liveUnsubscribe: Unsubscribe | undefined;
    const finish = (): void => {
      subscription.active = false;
      subscription.backlog.length = 0;
      subscription.live.length = 0;
      subscription.deliveredIds.clear();
      ownerListeners.delete(subscription);
      if (ownerListeners.size === 0) this.subscribers.delete(sessionId);
      if (liveUnsubscribe !== undefined) void Promise.resolve(liveUnsubscribe()).catch((error: unknown) => {
        this.reportSubscriberError(error);
      });
    };

    void this.openSubscription(sessionId, subscription, (unsubscribe) => {
      liveUnsubscribe = unsubscribe;
      if (!subscription.active) {
        void Promise.resolve(unsubscribe()).catch(() => undefined);
      }
    }).catch((error: unknown) => {
      this.reportSubscriberError(error);
      finish();
    });

    return () => {
      if (!subscription.active && !ownerListeners.has(subscription)) return;
      finish();
    };
  }

  async latestSequence(sessionId: string): Promise<number> {
    requireSessionId(sessionId);
    await this.ensure();
    const entry = await this.readHeader(sessionId);
    if (entry !== null) return entry.header.lastSequence;
    // Header 丢失但 stream 仍有事件时，以 stream 的连续 sequence 恢复最后位置。
    try {
      const events = await this.readAll(sessionId);
      return events.at(-1)?.sequence ?? -1;
    } catch (error) {
      throw this.unavailable(`failed to read latest sequence for session ${sessionId}`, error);
    }
  }

  close(): Promise<void> {
    if (this.closePromise === null) {
      this.closePromise = this.closeInternal();
    }
    return this.closePromise;
  }

  private async closeInternal(): Promise<void> {
    this.closing = true;
    for (const listeners of [...this.subscribers.values()]) {
      for (const subscription of [...listeners]) {
        subscription.active = false;
      }
    }
    this.subscribers.clear();

    // 有界等待在途 append 与异步 listener 投递；超时后继续关闭 transport，
    // 不因单个卡住的调用让进程退出无限挂起。
    const pending = [...this.pendingAppends, ...this.pendingDrains];
    if (pending.length > 0) {
      await this.waitForSettled(pending, this.closeTimeoutMs);
    }

    this.closed = true;
    await this.transport.close?.();
  }

  private trackAppend<T>(operation: Promise<T>): Promise<T> {
    this.pendingAppends.add(operation);
    const remove = (): void => {
      this.pendingAppends.delete(operation);
    };
    void operation.then(remove, remove);
    return operation;
  }

  private trackDrain(operation: Promise<unknown>): void {
    this.pendingDrains.add(operation);
    const remove = (): void => {
      this.pendingDrains.delete(operation);
    };
    void operation.then(remove, remove);
  }

  private async waitForSettled(
    operations: readonly Promise<unknown>[],
    timeoutMs: number,
  ): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref();
    });
    const settled = Promise.allSettled(operations).then(() => true);
    const result = await Promise.race([settled, timeout]);
    if (timer !== undefined) clearTimeout(timer);
    return result;
  }

  private enqueue<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const state = this.sessionTail(sessionId);
    const operation = state.tail.then(task);
    state.tail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private sessionTail(sessionId: string): SessionTail {
    let state = this.sessions.get(sessionId);
    if (state === undefined) {
      state = { tail: Promise.resolve() };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private async ensure(): Promise<void> {
    if (this.closed) throw new EventStoreUnavailableError("event store is closed");
    if (this.ensurePromise === null) {
      this.ensurePromise = this.transport.ensure().catch((error: unknown) => {
        this.ensurePromise = null;
        throw this.unavailable("NATS transport initialization failed", error);
      });
    }
    await this.ensurePromise;
  }

  private async appendInternal(input: CanonicalEventInput): Promise<CanonicalEventLike> {
    const cacheKey = eventCacheKey(input.sessionId, input.eventId);
    const existing = this.eventsById.get(cacheKey);
    if (existing !== undefined) return existing;

    await this.ensure();
    let entry = await this.readHeader(input.sessionId);

    // 跨进程/跨 store 的 eventId 幂等索引；索引缺失时仍由 Msg-Id + stream 扫描兜底。
    const indexed = await this.readEventIndex(input.sessionId, input.eventId);
    if (indexed !== null) {
      this.eventsById.set(cacheKey, indexed);
      return indexed;
    }

    if (entry === null) {
      entry = await this.createInitialHeader(input.sessionId);
    }
    entry = await this.claimWriter(entry);
    entry = await this.recoverPending(input.sessionId, entry);

    const expectedSequence = entry.header.lastSequence + 1;
    if (input.sequence !== undefined && input.sequence !== expectedSequence) {
      throw new SessionSequenceGapError(input.sessionId, expectedSequence, input.sequence);
    }

    const event: CanonicalEventLike = Object.freeze({
      ...input,
      sequence: expectedSequence,
      // writerEpoch 由 store 根据 Header 实际 epoch 注入（含接管后的 epoch），调用方不可伪造。
      writerEpoch: entry.header.writerEpoch,
    });
    const pendingHeader: NatsSessionHeader = {
      ...entry.header,
      writerId: this.writerId,
      writerEpoch: entry.header.writerEpoch,
      leaseExpiresAt: this.now() + this.leaseTtlMs,
      pending: {
        event,
        createdAt: new Date(this.now()).toISOString(),
      },
    };
    entry = await this.updateHeader(input.sessionId, entry, pendingHeader);

    let published: NatsPublishResult;
    try {
      published = await this.transport.publish(input.sessionId, event);
    } catch (error) {
      throw this.unavailable(`publish failed for session ${input.sessionId}`, error);
    }

    // duplicate=true 说明同一 Msg-Id 已在 duplicate window 内入库；仍以 stream 中的
    // 事件为准校验 sequence，避免把"被去重掉的新 sequence"提交为成功。
    if (published.duplicate) {
      const recovered = await this.findEventInStream(input.sessionId, input.eventId);
      if (recovered === null) {
        throw new NatsEventStoreProtocolError(
          `NATS reported duplicate event ${input.eventId} but the event is not readable from the stream`,
        );
      }
      if (recovered.sequence !== expectedSequence) {
        throw new NatsEventStoreProtocolError(
          `event ${input.eventId} already exists at sequence ${recovered.sequence}, expected ${expectedSequence}`,
        );
      }
    }

    try {
      await this.transport.putEventIndex(event);
    } catch (error) {
      throw this.unavailable(`failed to write event id index for ${input.eventId}`, error);
    }

    try {
      entry = await this.updateHeader(input.sessionId, entry, {
        ...pendingHeader,
        lastSequence: expectedSequence,
        pending: undefined,
      });
    } catch (error) {
      if (!isCasConflict(error)) throw this.unavailable("failed to commit session header", error);
      // 另一个 writer 可能已经接管；重新读取，只要事件已提交就返回成功。
      const current = await this.readHeader(input.sessionId);
      if (current !== null && current.header.lastSequence >= expectedSequence) {
        this.eventsById.set(cacheKey, event);
        return event;
      }
      throw this.unavailable("session header commit lost a compare-and-set race", error);
    }

    this.eventsById.set(cacheKey, event);
    this.publishToSubscribers(event);
    return event;
  }

  private publishToSubscribers(event: CanonicalEventLike): void {
    const listeners = this.subscribers.get(event.sessionId);
    if (listeners === undefined) return;
    for (const subscription of [...listeners]) {
      if (!subscription.active) continue;
      if (event.sequence <= subscription.cursor) continue;
      if (subscription.ready) {
        subscription.backlog.push(event);
        this.drain(subscription);
      } else {
        subscription.live.push(event);
      }
    }
  }

  private async openSubscription(
    sessionId: string,
    subscription: Subscription,
    registerLive: (unsubscribe: Unsubscribe) => void,
  ): Promise<void> {
    await this.ensure();
    const liveUnsubscribe = await this.transport.subscribeLive(
      sessionId,
      (raw) => {
        if (!subscription.active) return;
        try {
          const event = parseStoredEvent(raw);
          if (event.sessionId !== sessionId) {
            throw new NatsEventStoreProtocolError(
              `live event ${event.eventId} belongs to session ${event.sessionId}, expected ${sessionId}`,
            );
          }
          if (event.sequence <= subscription.cursor) return;
          if (!subscription.ready) {
            subscription.live.push(event);
            return;
          }
          if (subscription.deliveredIds.has(event.eventId)) return;
          subscription.backlog.push(event);
          this.drain(subscription);
        } catch (error) {
          this.reportSubscriberError(error);
        }
      },
      (error) => this.reportSubscriberError(error),
    );
    registerLive(liveUnsubscribe);
    if (!subscription.active) return;

    const backlog = await this.readAll(sessionId);
    if (!subscription.active) return;

    const merged = new Map<string, CanonicalEventLike>();
    for (const event of backlog) merged.set(event.eventId, event);
    for (const event of subscription.live) merged.set(event.eventId, event);
    subscription.live.length = 0;
    const ordered = [...merged.values()]
      .filter((event) => event.sequence > subscription.cursor)
      .sort((left, right) => left.sequence - right.sequence);
    subscription.backlog.push(...ordered);
    subscription.ready = true;
    this.drain(subscription);
  }

  private drain(subscription: Subscription): void {
    if (!subscription.active || !subscription.ready || subscription.draining) return;
    subscription.draining = true;

    const loop = (): void => {
      if (!subscription.active) {
        subscription.draining = false;
        return;
      }
      let delivering: CanonicalEventLike | undefined;
      try {
        while (subscription.backlog.length > 0) {
          const event = subscription.backlog.shift();
          if (event === undefined) break;
          if (event.sequence <= subscription.cursor) continue;
          if (subscription.deliveredIds.has(event.eventId)) continue;
          subscription.deliveredIds.add(event.eventId);
          subscription.cursor = event.sequence;
          delivering = event;
          const result = subscription.listener(event);
          if (isThenable(result)) {
            const pending = Promise.resolve(result).then(
              () => {
                subscription.draining = false;
                loop();
              },
              (error: unknown) => {
                this.reportSubscriberError(error, event);
                subscription.draining = false;
                loop();
              },
            );
            this.trackDrain(pending);
            return;
          }
        }
      } catch (error) {
        this.reportSubscriberError(error, delivering);
      }
      subscription.draining = false;
      if (subscription.active && subscription.backlog.length > 0) loop();
    };

    loop();
  }

  private reportSubscriberError(error: unknown, event?: CanonicalEventLike): void {
    try {
      this.onSubscriberError?.(error, event ?? ({} as CanonicalEventLike));
    } catch {
      // Observer failures never change committed canonical events.
    }
  }

  private async readHeader(sessionId: string): Promise<NatsHeaderEntry | null> {
    try {
      const entry = await this.transport.readHeader(sessionId);
      return validateHeaderEntry(entry, sessionId);
    } catch (error) {
      if (error instanceof NatsEventStoreProtocolError) throw error;
      throw this.unavailable(`failed to read header for session ${sessionId}`, error);
    }
  }

  private async createInitialHeader(sessionId: string): Promise<NatsHeaderEntry> {
    // Header 丢失但 stream 已有事件时，从事件重建最后 sequence，避免重置为 0 造成覆盖/缺口。
    let lastSequence = -1;
    try {
      const events = await this.readAll(sessionId);
      lastSequence = events.at(-1)?.sequence ?? -1;
    } catch (error) {
      throw this.unavailable(`failed to inspect existing events for session ${sessionId}`, error);
    }

    const header: NatsSessionHeader = {
      version: 1,
      sessionId,
      writerId: this.writerId,
      writerEpoch: this.writerEpoch,
      leaseExpiresAt: this.now() + this.leaseTtlMs,
      lastSequence,
    };
    try {
      const entry = await this.transport.createHeader(sessionId, header);
      return validateHeaderEntry(entry, sessionId) as NatsHeaderEntry;
    } catch (error) {
      if (!isCasConflict(error)) {
        throw this.unavailable(`failed to create header for session ${sessionId}`, error);
      }
      const current = await this.readHeader(sessionId);
      if (current === null) {
        throw this.unavailable(`header creation raced for session ${sessionId}`, error);
      }
      return current;
    }
  }

  private async claimWriter(entry: NatsHeaderEntry): Promise<NatsHeaderEntry> {
    let current = entry;
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const header = current.header;
      if (header.writerId === this.writerId) {
        const renewed: NatsSessionHeader = {
          ...header,
          leaseExpiresAt: this.now() + this.leaseTtlMs,
        };
        try {
          return await this.updateHeader(header.sessionId, current, renewed);
        } catch (error) {
          if (!isCasConflict(error)) throw error;
          const next = await this.readHeader(header.sessionId);
          if (next === null) throw this.unavailable("session header disappeared during renewal");
          current = next;
          continue;
        }
      }

      const retryAfterMs = Math.max(0, header.leaseExpiresAt - this.now());
      if (retryAfterMs > 0) {
        throw new SessionWriterConflictError(
          header.sessionId,
          header.writerId,
          header.writerEpoch,
          retryAfterMs,
        );
      }

      const takeover: NatsSessionHeader = {
        ...header,
        writerId: this.writerId,
        writerEpoch: header.writerEpoch + 1,
        leaseExpiresAt: this.now() + this.leaseTtlMs,
      };
      try {
        return await this.updateHeader(header.sessionId, current, takeover);
      } catch (error) {
        if (!isCasConflict(error)) throw error;
        const next = await this.readHeader(header.sessionId);
        if (next === null) throw this.unavailable("session header disappeared during takeover");
        current = next;
      }
    }
    throw this.unavailable(`session writer takeover for ${entry.header.sessionId} exceeded retries`);
  }

  private async recoverPending(
    sessionId: string,
    entry: NatsHeaderEntry,
  ): Promise<NatsHeaderEntry> {
    let current = entry;
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const pending = current.header.pending;
      if (pending === undefined) return current;

      // 旧版本 pending 可能没有 writerEpoch；重发时按当前 Header 的实际 epoch 补齐，
      // 已在 stream 中的事件以其原样为准，不伪造历史 envelope。
      const pendingEvent: CanonicalEventLike =
        pending.event.writerEpoch === undefined
          ? Object.freeze({ ...pending.event, writerEpoch: current.header.writerEpoch })
          : pending.event;

      const existing = await this.findEventInStream(sessionId, pending.event.eventId);
      if (existing !== null) {
        if (existing.sequence !== pending.event.sequence) {
          throw new NatsEventStoreProtocolError(
            `pending event ${pending.event.eventId} is stored at sequence ${existing.sequence}, expected ${pending.event.sequence}`,
          );
        }
      } else {
        try {
          await this.transport.publish(sessionId, pendingEvent);
        } catch (error) {
          throw this.unavailable(`failed to recover pending event ${pending.event.eventId}`, error);
        }
      }
      const recoveredEvent = existing ?? pendingEvent;

      try {
        await this.transport.putEventIndex(recoveredEvent);
      } catch (error) {
        throw this.unavailable(`failed to repair event id index for ${pending.event.eventId}`, error);
      }

      const committed = {
        ...current.header,
        writerId: this.writerId,
        leaseExpiresAt: this.now() + this.leaseTtlMs,
        lastSequence: pending.event.sequence,
        pending: undefined,
      } satisfies NatsSessionHeader;
      try {
        const next = await this.updateHeader(sessionId, current, committed);
        this.eventsById.set(eventCacheKey(sessionId, pending.event.eventId), recoveredEvent);
        // 崩溃恢复的事件从未经过本次进程的 publish 路径，需补发 live 订阅。
        this.publishToSubscribers(recoveredEvent);
        return next;
      } catch (error) {
        if (!isCasConflict(error)) {
          throw this.unavailable(`failed to commit recovered pending event ${pending.event.eventId}`, error);
        }
        const next = await this.readHeader(sessionId);
        if (next === null) throw this.unavailable("session header disappeared during recovery");
        current = next;
      }
    }
    throw this.unavailable(`pending event recovery for ${sessionId} exceeded retries`);
  }

  private async updateHeader(
    sessionId: string,
    entry: NatsHeaderEntry,
    header: NatsSessionHeader,
  ): Promise<NatsHeaderEntry> {
    try {
      const updated = await this.transport.updateHeader(sessionId, header, entry.revision);
      return validateHeaderEntry(updated, sessionId) as NatsHeaderEntry;
    } catch (error) {
      if (isCasConflict(error) || error instanceof NatsEventStoreProtocolError) throw error;
      throw this.unavailable(`failed to update header for session ${sessionId}`, error);
    }
  }

  private async readEventIndex(sessionId: string, eventId: string): Promise<CanonicalEventLike | null> {
    try {
      const value = await this.transport.getEventIndex(sessionId, eventId);
      if (value === null) return null;
      const event = parseStoredEvent(value);
      if (event.sessionId !== sessionId || event.eventId !== eventId) {
        throw new NatsEventStoreProtocolError(`event id index for ${eventId} is inconsistent`);
      }
      return event;
    } catch (error) {
      if (error instanceof NatsEventStoreProtocolError) throw error;
      throw this.unavailable(`failed to read event id index for ${eventId}`, error);
    }
  }

  private async findEventInStream(
    sessionId: string,
    eventId: string,
  ): Promise<CanonicalEventLike | null> {
    const events = await this.readAll(sessionId);
    return events.find((event) => event.eventId === eventId) ?? null;
  }

  private async readAll(sessionId: string): Promise<CanonicalEventLike[]> {
    await this.ensure();
    let raw: readonly unknown[];
    try {
      raw = await this.transport.fetchEvents(sessionId);
    } catch (error) {
      throw this.unavailable(`failed to replay events for session ${sessionId}`, error);
    }

    const byId = new Map<string, CanonicalEventLike>();
    const bySequence = new Map<number, CanonicalEventLike>();
    for (const item of raw) {
      const event = parseStoredEvent(item);
      if (event.sessionId !== sessionId) {
        throw new NatsEventStoreProtocolError(
          `replayed event ${event.eventId} belongs to session ${event.sessionId}, expected ${sessionId}`,
        );
      }
      const sameId = byId.get(event.eventId);
      if (sameId !== undefined) {
        if (sameId.sequence !== event.sequence) {
          throw new NatsEventStoreProtocolError(`event ${event.eventId} has conflicting sequences`);
        }
        continue;
      }
      const sameSequence = bySequence.get(event.sequence);
      if (sameSequence !== undefined) {
        throw new NatsEventStoreProtocolError(
          `sequence ${event.sequence} is used by both ${sameSequence.eventId} and ${event.eventId}`,
        );
      }
      byId.set(event.eventId, event);
      bySequence.set(event.sequence, event);
    }

    const events = [...byId.values()].sort((left, right) => left.sequence - right.sequence);
    let expected = 0;
    for (const event of events) {
      if (event.sequence !== expected) {
        throw new SessionSequenceGapError(sessionId, expected, event.sequence);
      }
      expected += 1;
    }
    return events;
  }

  private unavailable(message: string, cause?: unknown): EventStoreUnavailableError {
    return new EventStoreUnavailableError(message, cause);
  }
}

export function isSessionWriterConflict(error: unknown): error is SessionWriterConflictError {
  return isWriterConflict(error);
}
