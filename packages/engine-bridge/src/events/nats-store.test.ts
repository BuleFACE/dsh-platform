import { describe, expect, it, vi } from "vitest";
import type { CanonicalEventLike, Unsubscribe } from "./store.js";
import { SessionSequenceGapError } from "./store.js";
import { natsMessageId } from "./nats-transport.js";
import {
  EventStoreUnavailableError,
  NatsEventStore,
  NatsEventStoreProtocolError,
  NatsHeaderCasError,
  SessionWriterConflictError,
  type NatsEventStoreTransport,
  type NatsHeaderEntry,
  type NatsPublishResult,
  type NatsSessionHeader,
} from "./nats-store.js";

interface FakeSubscriber {
  readonly onEvent: (event: unknown) => void;
  readonly onError: (error: unknown) => void;
}

class FakeTransport implements NatsEventStoreTransport {
  private readonly headers = new Map<string, NatsHeaderEntry>();
  private readonly eventsById = new Map<string, CanonicalEventLike>();
  private readonly indexes = new Map<string, CanonicalEventLike>();
  private readonly stream: CanonicalEventLike[] = [];
  private readonly streamSequences = new Map<string, number>();
  private readonly subscribers = new Map<string, Set<FakeSubscriber>>();
  private nextStreamSequence = 1;

  ensureCalls = 0;
  publishCalls = 0;
  fetchCalls = 0;
  closeCalls = 0;
  failPublish = 0;
  failPutIndex = 0;
  failFetch = 0;
  failReadHeader = 0;
  publishGate: Promise<void> | null = null;

  async ensure(): Promise<void> {
    this.ensureCalls += 1;
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
  }

  async readHeader(sessionId: string): Promise<NatsHeaderEntry | null> {
    if (this.failReadHeader > 0) {
      this.failReadHeader -= 1;
      throw new Error("read header boom");
    }
    return this.headers.get(sessionId) ?? null;
  }

  async createHeader(sessionId: string, header: NatsSessionHeader): Promise<NatsHeaderEntry> {
    if (this.headers.has(sessionId)) throw new NatsHeaderCasError();
    const entry = { revision: 1, header };
    this.headers.set(sessionId, entry);
    return entry;
  }

  async updateHeader(
    sessionId: string,
    header: NatsSessionHeader,
    revision: number,
  ): Promise<NatsHeaderEntry> {
    const current = this.headers.get(sessionId);
    if (current === undefined || current.revision !== revision) throw new NatsHeaderCasError();
    const entry = { revision: revision + 1, header };
    this.headers.set(sessionId, entry);
    return entry;
  }

  async getEventIndex(sessionId: string, eventId: string): Promise<CanonicalEventLike | null> {
    return this.indexes.get(`${sessionId}/${eventId}`) ?? null;
  }

  async putEventIndex(event: CanonicalEventLike): Promise<void> {
    if (this.failPutIndex > 0) {
      this.failPutIndex -= 1;
      throw new Error("put index boom");
    }
    this.indexes.set(`${event.sessionId}/${event.eventId}`, event);
  }

  async publish(sessionId: string, event: CanonicalEventLike): Promise<NatsPublishResult> {
    this.publishCalls += 1;
    if (this.publishGate !== null) await this.publishGate;
    if (this.failPublish > 0) {
      this.failPublish -= 1;
      throw new Error("publish boom");
    }
    const existing = this.eventsById.get(event.eventId);
    if (existing !== undefined) {
      return { duplicate: true, streamSequence: this.streamSequences.get(event.eventId) ?? 0 };
    }
    const sequence = this.nextStreamSequence;
    this.nextStreamSequence += 1;
    this.eventsById.set(event.eventId, event);
    this.streamSequences.set(event.eventId, sequence);
    this.stream.push(event);
    this.notifyLive(sessionId, event);
    return { duplicate: false, streamSequence: sequence };
  }

  async fetchEvents(sessionId: string): Promise<readonly unknown[]> {
    this.fetchCalls += 1;
    if (this.failFetch > 0) {
      this.failFetch -= 1;
      throw new Error("fetch boom");
    }
    return this.stream.filter((event) => event.sessionId === sessionId);
  }

  async subscribeLive(
    sessionId: string,
    onEvent: (event: unknown) => void,
    onError: (error: unknown) => void,
  ): Promise<Unsubscribe> {
    let listeners = this.subscribers.get(sessionId);
    if (listeners === undefined) {
      listeners = new Set();
      this.subscribers.set(sessionId, listeners);
    }
    const listener: FakeSubscriber = { onEvent, onError };
    listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners?.delete(listener);
    };
  }

  get liveSubscriberCount(): number {
    let count = 0;
    for (const listeners of this.subscribers.values()) count += listeners.size;
    return count;
  }

  inject(event: CanonicalEventLike): void {
    this.eventsById.set(event.eventId, event);
    this.stream.push(event);
    this.notifyLive(event.sessionId, event);
  }

  emitError(sessionId: string, error: unknown): void {
    for (const listener of this.subscribers.get(sessionId) ?? []) {
      listener.onError(error);
    }
  }

  private notifyLive(sessionId: string, event: CanonicalEventLike): void {
    for (const listener of [...(this.subscribers.get(sessionId) ?? [])]) {
      listener.onEvent(event);
    }
  }
}

function event(
  sessionId: string,
  eventId: string,
  payload: Record<string, unknown> = { n: eventId },
  sequence?: number,
): {
  eventId: string;
  sessionId: string;
  runId: string;
  type: string;
  payload: unknown;
  sequence?: number;
} {
  return {
    eventId,
    sessionId,
    runId: "run-1",
    type: "text.delta",
    payload,
    ...(sequence === undefined ? {} : { sequence }),
  };
}

function createStore(
  transport: FakeTransport,
  options: {
    writerId?: string;
    now?: () => number;
    leaseTtlMs?: number;
    closeTimeoutMs?: number;
  } = {},
): NatsEventStore {
  return new NatsEventStore(transport, {
    writerId: options.writerId ?? "writer-1",
    leaseTtlMs: options.leaseTtlMs ?? 1_000,
    ...(options.closeTimeoutMs === undefined ? {} : { closeTimeoutMs: options.closeTimeoutMs }),
    now: options.now ?? (() => 0),
  });
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("NatsEventStore", () => {
  it("为同一 session 连续分配 sequence，eventId 幂等，并按 cursor replay", async () => {
    const transport = new FakeTransport();
    const store = createStore(transport);

    const first = await store.append(event("s1", "e0"));
    const second = await store.append(event("s1", "e1"));
    expect([first.sequence, second.sequence]).toEqual([0, 1]);

    const duplicate = await store.append(event("s1", "e0", { changed: true }));
    expect(duplicate.sequence).toBe(0);
    expect(duplicate.payload).toEqual({ n: "e0" });
    expect(transport.publishCalls).toBe(2);

    const replay = await store.replay("s1", 0);
    expect(replay.map((item) => item.sequence)).toEqual([1]);
    expect(await store.latestSequence("s1")).toBe(1);
    expect(await store.latestSequence("missing")).toBe(-1);

    await expect(store.append(event("s1", "bad", { n: 1 }, 5))).rejects.toBeInstanceOf(
      SessionSequenceGapError,
    );
  });

  it("并发 append 仍按调用顺序串行分配连续 sequence", async () => {
    const transport = new FakeTransport();
    const store = createStore(transport);

    const appended = await Promise.all([
      store.append(event("s1", "e0")),
      store.append(event("s1", "e1")),
      store.append(event("s1", "e2")),
    ]);
    expect(appended.map((item) => item.sequence)).toEqual([0, 1, 2]);
    expect((await store.replay("s1")).map((item) => item.eventId)).toEqual(["e0", "e1", "e2"]);
  });

  it("同 session 单写者：租约未过期拒绝他人，过期后 CAS 接管并递增 epoch", async () => {
    const transport = new FakeTransport();
    let now = 0;
    const writerA = createStore(transport, { writerId: "writer-a", now: () => now });
    const writerB = createStore(transport, { writerId: "writer-b", now: () => now });

    await writerA.append(event("s1", "a0"));
    await expect(writerB.append(event("s1", "b0"))).rejects.toBeInstanceOf(
      SessionWriterConflictError,
    );

    now = 1_001;
    const b1 = await writerB.append(event("s1", "b1"));
    expect(b1.sequence).toBe(1);

    now = 1_100;
    await expect(writerA.append(event("s1", "a1"))).rejects.toBeInstanceOf(
      SessionWriterConflictError,
    );

    now = 2_002;
    const a1 = await writerA.append(event("s1", "a1"));
    expect(a1.sequence).toBe(2);
    expect((await writerA.replay("s1")).map((item) => item.eventId)).toEqual(["a0", "b1", "a1"]);
  });

  it("publish 失败不伪造成功；下一次 append 通过 pending 恢复并保持连续", async () => {
    const transport = new FakeTransport();
    const store = createStore(transport);
    transport.failPublish = 1;

    await expect(store.append(event("s1", "e0"))).rejects.toBeInstanceOf(
      EventStoreUnavailableError,
    );

    const second = await store.append(event("s1", "e1"));
    expect(second.sequence).toBe(1);
    expect((await store.replay("s1")).map((item) => item.eventId)).toEqual(["e0", "e1"]);
    expect(transport.publishCalls).toBe(3);
  });

  it("publish 后索引写入失败：恢复时从 stream 找到事件，不重复发布", async () => {
    const transport = new FakeTransport();
    const store = createStore(transport);
    transport.failPutIndex = 1;

    await expect(store.append(event("s1", "e0"))).rejects.toBeInstanceOf(
      EventStoreUnavailableError,
    );
    const second = await store.append(event("s1", "e1"));
    expect(second.sequence).toBe(1);
    expect((await store.replay("s1")).map((item) => item.eventId)).toEqual(["e0", "e1"]);
    expect(transport.publishCalls).toBe(2);
  });

  it("订阅先回放 backlog，再按 live 顺序串行调用异步 listener，unsubscribe 幂等", async () => {
    const transport = new FakeTransport();
    const store = createStore(transport);
    await store.append(event("s1", "e0"));
    await store.append(event("s1", "e1"));
    await store.append(event("s1", "e2"));

    const received: number[] = [];
    let active = 0;
    let maxActive = 0;
    const unsubscribe = store.subscribe(
      "s1",
      async (item) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        received.push(item.sequence);
        active -= 1;
      },
      0,
    );

    await vi.waitFor(() => expect(received).toEqual([1, 2]));
    await store.append(event("s1", "e3"));
    await store.append(event("s1", "e4"));
    await vi.waitFor(() => expect(received).toEqual([1, 2, 3, 4]));
    expect(maxActive).toBe(1);

    unsubscribe();
    unsubscribe();
    await store.append(event("s1", "e5"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(received).toEqual([1, 2, 3, 4]);
  });

  it("listener 异常被隔离，后续事件继续投递", async () => {
    const transport = new FakeTransport();
    const errors: Array<{ eventId: string; message: string }> = [];
    const store = new NatsEventStore(transport, {
      writerId: "writer-1",
      onSubscriberError: (error, item) => {
        errors.push({
          eventId: item.eventId,
          message: error instanceof Error ? error.message : String(error),
        });
      },
    });
    await store.append(event("s1", "e0"));
    await store.append(event("s1", "e1"));

    const received: string[] = [];
    const unsubscribe = store.subscribe("s1", (item) => {
      if (item.sequence === 0) throw new Error("listener boom");
      received.push(item.eventId);
    });

    await vi.waitFor(() => expect(received).toEqual(["e1"]));
    expect(errors).toEqual([{ eventId: "e0", message: "listener boom" }]);
    unsubscribe();
  });

  it("stream 中 sequence 冲突或缺口时 replay 报错，不返回伪造顺序", async () => {
    const transport = new FakeTransport();
    const store = createStore(transport);
    transport.inject({
      eventId: "x0",
      sessionId: "s1",
      runId: "run-1",
      type: "text.delta",
      sequence: 0,
      payload: {},
    });
    transport.inject({
      eventId: "x1",
      sessionId: "s1",
      runId: "run-1",
      type: "text.delta",
      sequence: 0,
      payload: {},
    });
    await expect(store.replay("s1")).rejects.toBeInstanceOf(NatsEventStoreProtocolError);

    transport.inject({
      eventId: "y0",
      sessionId: "s2",
      runId: "run-1",
      type: "text.delta",
      sequence: 0,
      payload: {},
    });
    transport.inject({
      eventId: "y2",
      sessionId: "s2",
      runId: "run-1",
      type: "text.delta",
      sequence: 2,
      payload: {},
    });
    await expect(store.replay("s2")).rejects.toBeInstanceOf(SessionSequenceGapError);
  });

  it("传输层失败与 store 关闭：错误上抛，不静默丢弃或承认成功", async () => {
    const transport = new FakeTransport();
    const store = createStore(transport);
    transport.failFetch = 1;
    await expect(store.replay("s1")).rejects.toBeInstanceOf(EventStoreUnavailableError);

    transport.failReadHeader = 1;
    await expect(store.append(event("s1", "e0"))).rejects.toBeInstanceOf(
      EventStoreUnavailableError,
    );

    await store.close();
    await expect(store.append(event("s1", "e1"))).rejects.toBeInstanceOf(
      EventStoreUnavailableError,
    );
  });

  it("订阅 transport 错误被上报，且 transport 重复投递同一 eventId 只交付一次", async () => {
    const transport = new FakeTransport();
    const errors: unknown[] = [];
    const store = new NatsEventStore(transport, {
      writerId: "writer-1",
      onSubscriberError: (error) => errors.push(error),
    });
    const received: string[] = [];
    const unsubscribe = store.subscribe("s1", (item) => received.push(item.eventId));

    await vi.waitFor(() => expect(transport.liveSubscriberCount).toBe(1));
    const duplicate: CanonicalEventLike = {
      eventId: "e0",
      sessionId: "s1",
      runId: "run-1",
      type: "text.delta",
      sequence: 0,
      payload: {},
    };
    transport.inject(duplicate);
    transport.inject(duplicate);
    transport.emitError("s1", new Error("live boom"));

    await vi.waitFor(() => expect(received).toEqual(["e0"]));
    expect(errors.some((error) => error instanceof Error && error.message === "live boom")).toBe(true);
    unsubscribe();
  });

  it("发布 envelope 的 writerEpoch 来自 Header，忽略调用方伪造值", async () => {
    const transport = new FakeTransport();
    let now = 0;
    const writerA = createStore(transport, { writerId: "writer-a", now: () => now });
    const forged = {
      ...event("s1", "a0"),
      writerEpoch: 999,
    };
    const first = await writerA.append(forged);
    expect(first.writerEpoch).toBe(1);

    const writerB = createStore(transport, { writerId: "writer-b", now: () => now });
    now = 1_001;
    const second = await writerB.append(event("s1", "b1"));
    expect(second.writerEpoch).toBe(2);

    const replayed = await writerA.replay("s1");
    expect(replayed.map((item) => item.writerEpoch)).toEqual([1, 2]);
  });

  it("close 有界等待在途 append 完成后才关闭 transport", async () => {
    const transport = new FakeTransport();
    const store = createStore(transport, { closeTimeoutMs: 1_000 });
    const gate = deferred();
    transport.publishGate = gate.promise;

    const append = store.append(event("s1", "e0"));
    await vi.waitFor(() => expect(transport.publishCalls).toBe(1));

    let closed = false;
    const closing = store.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(false);

    gate.resolve();
    await expect(append).resolves.toMatchObject({ sequence: 0 });
    await closing;
    expect(closed).toBe(true);
    expect(transport.closeCalls).toBe(1);
  });

  it("close 等待超限后仍会关闭 transport，不让进程无限挂起", async () => {
    const transport = new FakeTransport();
    const store = createStore(transport, { closeTimeoutMs: 30 });
    const gate = deferred();
    transport.publishGate = gate.promise;

    const append = store.append(event("s1", "e0"));
    await vi.waitFor(() => expect(transport.publishCalls).toBe(1));

    const startedAt = Date.now();
    await store.close();
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeLessThan(1_000);
    expect(transport.closeCalls).toBe(1);

    gate.resolve();
    await append.catch(() => undefined);
  });

  it("close 有界等待在途异步 listener 投递", async () => {
    const transport = new FakeTransport();
    const store = createStore(transport, { closeTimeoutMs: 2_000 });
    await store.append(event("s1", "e0"));

    const gate = deferred();
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const unsubscribe = store.subscribe("s1", async () => {
      markStarted();
      await gate.promise;
    });
    await started;

    let closed = false;
    const closing = store.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(false);

    gate.resolve();
    await closing;
    expect(closed).toBe(true);
    unsubscribe();
  });
});

describe("NATS message id", () => {
  it("按 session 作用域生成，避免跨 session 误去重", () => {
    expect(natsMessageId("session.one", "evt_1")).toBe("session.one:evt_1");
    expect(natsMessageId("session.two", "evt_1")).toBe("session.two:evt_1");
  });
});

