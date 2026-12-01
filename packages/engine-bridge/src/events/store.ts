export interface CanonicalEventInput {
  readonly eventId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly type: string;
  readonly sequence?: number;
  readonly payload: unknown;
  readonly occurredAt?: string;
  readonly [field: string]: unknown;
}

export type CanonicalEventLike = CanonicalEventInput & { readonly sequence: number };

export type CanonicalEventListener = (event: CanonicalEventLike) => unknown;
export type Unsubscribe = () => void;

export interface CanonicalEventStore {
  append(event: CanonicalEventInput): Promise<CanonicalEventLike>;
  replay(sessionId: string, afterSequence?: number): Promise<readonly CanonicalEventLike[]>;
  subscribe(sessionId: string, listener: CanonicalEventListener, afterSequence?: number): Unsubscribe;
  subscribe(sessionId: string, afterSequence: number, listener: CanonicalEventListener): Unsubscribe;
  latestSequence(sessionId: string): Promise<number>;
}

export class SessionSequenceGapError extends Error {
  readonly code = "SESSION_SEQ_GAP";
  readonly sessionId: string;
  readonly expectedSequence: number;
  readonly actualSequence: number;

  constructor(sessionId: string, expectedSequence: number, actualSequence: number) {
    super(`session ${sessionId} expected sequence ${expectedSequence}, received ${actualSequence}`);
    this.name = "SessionSequenceGapError";
    this.sessionId = sessionId;
    this.expectedSequence = expectedSequence;
    this.actualSequence = actualSequence;
  }
}

interface SessionState {
  readonly events: CanonicalEventLike[];
  tail: Promise<void>;
}

interface Subscription {
  cursor: number;
  active: boolean;
  draining: boolean;
  readonly queue: CanonicalEventLike[];
  readonly listener: CanonicalEventListener;
}

interface StoreOptions {
  readonly onSubscriberError?: (error: unknown, event: CanonicalEventLike) => void;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === "object" && value !== null || typeof value === "function")
    && typeof (value as { readonly then?: unknown }).then === "function";
}

function requireNonEmptyString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function requireCursor(value: unknown, label: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < -1) {
    throw new TypeError(`${label} must be a safe integer greater than or equal to -1`);
  }
}

function validateInput(value: unknown): CanonicalEventInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("event must be an object");
  }
  const event = value as Record<string, unknown>;
  requireNonEmptyString(event.eventId, "event.eventId");
  requireNonEmptyString(event.sessionId, "event.sessionId");
  requireNonEmptyString(event.runId, "event.runId");
  requireNonEmptyString(event.type, "event.type");
  if (!("payload" in event)) throw new TypeError("event.payload is required");
  if (event.sequence !== undefined) {
    if (!Number.isSafeInteger(event.sequence) || (event.sequence as number) < 0) {
      throw new TypeError("event.sequence must be a non-negative safe integer");
    }
  }
  if (event.occurredAt !== undefined && typeof event.occurredAt !== "string") {
    throw new TypeError("event.occurredAt must be a string");
  }
  return {
    ...event,
    eventId: event.eventId,
    sessionId: event.sessionId,
    runId: event.runId,
    type: event.type,
    payload: event.payload,
  };
}

/** Process-local canonical event store with per-session ordered append queues. */
export class InMemoryEventStore implements CanonicalEventStore {
  private readonly sessions = new Map<string, SessionState>();
  private readonly eventsById = new Map<string, CanonicalEventLike>();
  private readonly pendingById = new Map<string, Promise<CanonicalEventLike>>();
  private readonly subscribers = new Map<string, Set<Subscription>>();
  private readonly onSubscriberError: StoreOptions["onSubscriberError"];

  constructor(options: StoreOptions = {}) {
    this.onSubscriberError = options.onSubscriberError;
  }

  append(event: CanonicalEventInput): Promise<CanonicalEventLike> {
    if (typeof event === "object" && event !== null && typeof event.eventId === "string") {
      const existing = this.eventsById.get(event.eventId);
      if (existing !== undefined) return Promise.resolve(existing);
      const pending = this.pendingById.get(event.eventId);
      if (pending !== undefined) return pending;
    }

    let input: CanonicalEventInput;
    try {
      input = validateInput(event);
    } catch (error) {
      return Promise.reject(error);
    }

    const state = this.sessionState(input.sessionId);
    const operation = state.tail.then(() => this.appendCommitted(state, input));
    state.tail = operation.then(
      () => undefined,
      () => undefined,
    );
    this.pendingById.set(input.eventId, operation);
    const clearPending = () => {
      if (this.pendingById.get(input.eventId) === operation) {
        this.pendingById.delete(input.eventId);
      }
    };
    void operation.then(clearPending, clearPending);
    return operation;
  }

  async replay(sessionId: string, afterSequence = -1): Promise<readonly CanonicalEventLike[]> {
    requireNonEmptyString(sessionId, "sessionId");
    requireCursor(afterSequence, "afterSequence");
    const events = this.sessions.get(sessionId)?.events ?? [];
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
    requireNonEmptyString(sessionId, "sessionId");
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
      cursor,
      active: true,
      draining: false,
      queue: [],
      listener,
    };
    const history = this.sessions.get(sessionId)?.events ?? [];
    for (const event of history) {
      if (event.sequence > cursor) subscription.queue.push(event);
    }
    ownerListeners.add(subscription);
    this.drain(subscription);

    return () => {
      if (!subscription.active) return;
      subscription.active = false;
      subscription.queue.length = 0;
      ownerListeners.delete(subscription);
      if (ownerListeners.size === 0) this.subscribers.delete(sessionId);
    };
  }

  async latestSequence(sessionId: string): Promise<number> {
    requireNonEmptyString(sessionId, "sessionId");
    return this.sessions.get(sessionId)?.events.at(-1)?.sequence ?? -1;
  }

  private sessionState(sessionId: string): SessionState {
    let state = this.sessions.get(sessionId);
    if (state === undefined) {
      state = { events: [], tail: Promise.resolve() };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private appendCommitted(state: SessionState, input: CanonicalEventInput): CanonicalEventLike {
    const existing = this.eventsById.get(input.eventId);
    if (existing !== undefined) return existing;

    const sequence = state.events.length;
    if (input.sequence !== undefined && input.sequence !== sequence) {
      throw new SessionSequenceGapError(input.sessionId, sequence, input.sequence);
    }
    const event: CanonicalEventLike = Object.freeze({ ...input, sequence });
    state.events.push(event);
    this.eventsById.set(event.eventId, event);

    const listeners = this.subscribers.get(event.sessionId);
    if (listeners !== undefined) {
      for (const subscription of [...listeners]) {
        if (!subscription.active || event.sequence <= subscription.cursor) continue;
        subscription.queue.push(event);
        this.drain(subscription);
      }
    }
    return event;
  }

  private drain(subscription: Subscription): void {
    if (!subscription.active || subscription.draining) return;
    subscription.draining = true;

    const loop = (): void => {
      if (!subscription.active) {
        subscription.draining = false;
        return;
      }
      let delivering: CanonicalEventLike | undefined;
      try {
        while (subscription.queue.length > 0) {
          const currentEvent = subscription.queue.shift();
          if (currentEvent === undefined) break;
          delivering = currentEvent;
          subscription.cursor = currentEvent.sequence;
          const result = subscription.listener(currentEvent);
          if (isThenable(result)) {
            void Promise.resolve(result).then(
              () => {
                subscription.draining = false;
                loop();
              },
              (error: unknown) => {
                this.reportSubscriberError(error, currentEvent);
                subscription.draining = false;
                loop();
              },
            );
            return;
          }
        }
      } catch (error) {
        if (delivering !== undefined) this.reportSubscriberError(error, delivering);
      }
      subscription.draining = false;
      if (subscription.active && subscription.queue.length > 0) loop();
    };

    loop();
  }

  private reportSubscriberError(error: unknown, event: CanonicalEventLike): void {
    try {
      this.onSubscriberError?.(error, event);
    } catch {
      // Error observers cannot change an already committed canonical event.
    }
  }
}
