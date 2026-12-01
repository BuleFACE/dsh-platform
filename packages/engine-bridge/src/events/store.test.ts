import { describe, expect, it, vi } from "vitest";
import {
  InMemoryEventStore,
  SessionSequenceGapError,
  type CanonicalEventInput,
  type CanonicalEventStore,
} from "./store.js";

function input(eventId: string, overrides: Partial<CanonicalEventInput> = {}): CanonicalEventInput {
  return {
    eventId,
    sessionId: "session-1",
    runId: "run-1",
    type: "text.delta",
    payload: { text: eventId },
    ...overrides,
  };
}

describe("InMemoryEventStore", () => {
  it("assigns continuous zero-based sequences and serializes concurrent session appends", async () => {
    const store: CanonicalEventStore = new InMemoryEventStore();
    const appended = await Promise.all(
      Array.from({ length: 25 }, (_, index) => store.append(input(`event-${index}`))),
    );

    expect(appended.map((event) => event.sequence)).toEqual(
      Array.from({ length: 25 }, (_, index) => index),
    );
    expect(await store.latestSequence("session-1")).toBe(24);
    expect((await store.replay("session-1")).map((event) => event.eventId)).toEqual(
      Array.from({ length: 25 }, (_, index) => `event-${index}`),
    );

    const other = await store.append(input("other-0", { sessionId: "session-2" }));
    expect(other.sequence).toBe(0);
    expect(await store.latestSequence("session-2")).toBe(0);
    expect(await store.latestSequence("missing")).toBe(-1);
  });

  it("returns the existing event for duplicate ids before sequence validation", async () => {
    const store = new InMemoryEventStore();
    const first = await store.append(input("same-id"));

    const duplicate = await store.append(
      input("same-id", { sequence: 99, payload: { changed: true } }),
    );
    const pendingDuplicate = await Promise.all([
      store.append(input("pending-id")),
      store.append(input("pending-id", { sessionId: "session-2" })),
    ]);

    expect(duplicate).toBe(first);
    expect(pendingDuplicate[0]).toBe(pendingDuplicate[1]);
    expect(await store.replay("session-1")).toHaveLength(2);
    expect(await store.replay("session-2")).toHaveLength(0);
    expect(await store.latestSequence("session-1")).toBe(1);
  });

  it("replays only events strictly after the cursor and returns a detached array", async () => {
    const store = new InMemoryEventStore();
    await store.append(input("event-0"));
    await store.append(input("event-1"));
    await store.append(input("event-2"));

    expect((await store.replay("session-1", -1)).map((event) => event.sequence)).toEqual([0, 1, 2]);
    expect((await store.replay("session-1", 0)).map((event) => event.sequence)).toEqual([1, 2]);
    expect((await store.replay("session-1", 1)).map((event) => event.sequence)).toEqual([2]);
    expect(await store.replay("session-1", 2)).toEqual([]);
    expect(await store.replay("session-1", 99)).toEqual([]);

    const replay = await store.replay("session-1");
    expect(Object.isFrozen(replay)).toBe(true);
    expect(await store.replay("session-1")).toHaveLength(3);
  });

  it("rejects an external sequence gap without persisting or skipping the missing event", async () => {
    const store = new InMemoryEventStore();
    await store.append(input("event-0", { sequence: 0 }));

    await expect(store.append(input("gap", { sequence: 2 }))).rejects.toMatchObject({
      code: "SESSION_SEQ_GAP",
      sessionId: "session-1",
      expectedSequence: 1,
      actualSequence: 2,
    });
    await expect(store.append(input("gap", { sequence: 2 }))).rejects.toBeInstanceOf(
      SessionSequenceGapError,
    );
    expect(await store.latestSequence("session-1")).toBe(0);
    expect((await store.replay("session-1")).map((event) => event.eventId)).toEqual(["event-0"]);

    const filled = await store.append(input("event-1", { sequence: 1 }));
    expect(filled.sequence).toBe(1);
    await expect(store.append(input("duplicate-sequence", { sequence: 0 }))).rejects.toMatchObject({
      code: "SESSION_SEQ_GAP",
      expectedSequence: 2,
      actualSequence: 0,
    });
  });

  it("subscribes from a cursor, delivers backlog and live events in order, and unsubscribes cleanly", async () => {
    const store = new InMemoryEventStore();
    await store.append(input("event-0"));
    await store.append(input("event-1"));
    await store.append(input("event-2"));
    const seen: string[] = [];
    const unsubscribe = store.subscribe("session-1", (event) => seen.push(event.eventId), 0);

    expect(seen).toEqual(["event-1", "event-2"]);
    await store.append(input("event-3"));
    expect(seen).toEqual(["event-1", "event-2", "event-3"]);

    unsubscribe();
    unsubscribe();
    await store.append(input("event-4"));
    expect(seen).toEqual(["event-1", "event-2", "event-3"]);
  });

  it("supports cursor-first subscriptions and ignores events at or before an advanced cursor", async () => {
    const store = new InMemoryEventStore();
    const seen: number[] = [];
    const unsubscribe = store.subscribe("session-1", 5, (event) => seen.push(event.sequence));

    await store.append(input("event-0"));
    await store.append(input("event-1"));
    expect(seen).toEqual([]);

    unsubscribe();
  });

  it("contains subscriber failures without failing append or starving peer subscribers", async () => {
    const errors: unknown[] = [];
    const store = new InMemoryEventStore({
      onSubscriberError: (error) => errors.push(error),
    });
    const seen: string[] = [];
    store.subscribe("session-1", () => {
      throw new Error("broken subscriber");
    });
    const unsubscribe = store.subscribe("session-1", (event) => seen.push(event.eventId));

    await expect(store.append(input("event-0"))).resolves.toMatchObject({ sequence: 0 });
    expect(errors).toHaveLength(1);
    expect(seen).toEqual(["event-0"]);
    unsubscribe();
  });

  it("keeps asynchronous subscriber delivery ordered and continues after rejection", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const errors: unknown[] = [];
    const store = new InMemoryEventStore({
      onSubscriberError: (error) => errors.push(error),
    });
    const seen: string[] = [];
    store.subscribe("session-1", async (event) => {
      seen.push(`start:${event.eventId}`);
      if (event.eventId === "event-0") await gate;
      if (event.eventId === "event-1") throw new Error("async subscriber failed");
      seen.push(`end:${event.eventId}`);
    });

    await store.append(input("event-0"));
    await store.append(input("event-1"));
    await store.append(input("event-2"));
    expect(seen).toEqual(["start:event-0"]);

    release();
    await vi.waitFor(() => {
      expect(seen).toEqual([
        "start:event-0",
        "end:event-0",
        "start:event-1",
        "start:event-2",
        "end:event-2",
      ]);
    });
    expect(errors).toHaveLength(1);
  });

  it("validates malformed events and cursors", async () => {
    const store = new InMemoryEventStore();
    await expect(store.append({} as CanonicalEventInput)).rejects.toBeInstanceOf(TypeError);
    await expect(store.append(input("bad-seq", { sequence: 1.5 }))).rejects.toBeInstanceOf(TypeError);
    await expect(store.replay("session-1", -2)).rejects.toBeInstanceOf(TypeError);
    await expect(store.latestSequence("")).rejects.toBeInstanceOf(TypeError);
    expect(() => store.subscribe("session-1", -2, () => {})).toThrow(TypeError);
    expect(() => store.subscribe("session-1", 0, null as never)).toThrow(TypeError);
  });
});
