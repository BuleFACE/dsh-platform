import { describe, expect, it, vi } from "vitest";
import {
  createEventTap,
  normalizeAssistantFrame,
  normalizeSessionEvent,
  normalizeSubagentEvent,
} from "../src/adapter.js";
import { apply, inject, name } from "../src/index.js";

function createBus() {
  const handlers = new Map();
  const effects = new Set();
  const effectLabels = [];
  return {
    handlers,
    effects,
    effectLabels,
    effect(setup, label) {
      effectLabels.push(label);
      const dispose = setup();
      let active = true;
      const ownerDispose = () => {
        if (!active) return;
        active = false;
        effects.delete(ownerDispose);
        return dispose();
      };
      effects.add(ownerDispose);
      return ownerDispose;
    },
    on(eventName, handler, options) {
      expect(options).toEqual({ global: true });
      let listeners = handlers.get(eventName);
      if (listeners === undefined) {
        listeners = new Set();
        handlers.set(eventName, listeners);
      }
      listeners.add(handler);
      let active = true;
      return () => {
        if (!active) return false;
        active = false;
        listeners.delete(handler);
        return true;
      };
    },
    emit(eventName, ...args) {
      for (const handler of [...(handlers.get(eventName) ?? [])]) handler(...args);
    },
    count(eventName) {
      return handlers.get(eventName)?.size ?? 0;
    },
    disposeEffects() {
      for (const dispose of [...effects].reverse()) dispose();
    },
  };
}

function sessionEvent(overrides = {}) {
  return {
    type: "assistant/message",
    seq: 0,
    time: 1_700_000_000_123,
    data: {
      turn: 2,
      step: 3,
      message: { role: "assistant", content: [{ type: "text", text: "hello" }] },
      stream: [],
    },
    surfaceOp: "append",
    ...overrides,
  };
}

function assistantPayload(frame) {
  return {
    agent: { id: "session-1", session: { id: "session-1" }, retained: { value: true } },
    frame,
    retained: { value: true },
  };
}

function assistantFrames() {
  return [
    {
      type: "start",
      attemptId: "session-1:1",
      revision: 1,
      turn: 2,
      step: 3,
    },
    {
      type: "chunk",
      attemptId: "session-1:1",
      revision: 2,
      index: 0,
      time: 1_700_000_000_456,
      chunk: { type: "text", text: "hello" },
    },
    {
      type: "end",
      attemptId: "session-1:1",
      revision: 3,
      index: 1,
      outcome: { kind: "committed", eventType: "assistant/message", seq: 12 },
    },
  ];
}

function subagentInfo(overrides = {}) {
  return {
    runId: "subagent-run-1",
    provider: "spawn",
    parentSessionId: "session-1",
    id: "child-session-1",
    local: true,
    ...overrides,
  };
}

describe("alpha.3 raw envelope normalizers", () => {
  it("preserves complete text session events, including long content and metadata", () => {
    const text = "x".repeat(100_000);
    const event = sessionEvent({
      data: {
        turn: 2,
        step: 3,
        message: { role: "assistant", content: [{ type: "text", text }] },
        stream: [{ time: 1, chunk: { type: "text", text } }],
        usage: { inputTokens: 7, outputTokens: 9 },
      },
    });
    const before = JSON.stringify(event);

    const normalized = normalizeSessionEvent({ id: "session-1" }, event, { now: () => 0 });

    expect(normalized).toEqual({
      kind: "session",
      source: "dsh",
      type: "assistant/message",
      sourceSeq: 0,
      sessionId: "session-1",
      turnId: "2",
      stepId: "3",
      subagentRunId: undefined,
      occurredAt: "2023-11-14T22:13:20.123Z",
      payload: event,
    });
    expect(normalized.payload).toBe(event);
    expect(normalized.payload.data.message.content[0].text).toHaveLength(100_000);
    expect(JSON.stringify(event)).toBe(before);
  });

  it("preserves raw tool call arguments and tool result fields", () => {
    const argumentsText = JSON.stringify({ path: "a".repeat(20_000), nested: { keep: true } });
    const call = sessionEvent({
      type: "tool/call",
      seq: 7,
      surfaceOp: undefined,
      data: { turn: 2, step: 3, callId: "call-1", name: "read", arguments: argumentsText },
    });
    const result = sessionEvent({
      type: "tool/result",
      seq: 8,
      data: {
        turn: 2,
        step: 3,
        message: {
          role: "tool",
          toolCallId: "call-1",
          content: [{ type: "text", text: "result" }],
          isError: false,
        },
        meta: { fullDiff: "d".repeat(30_000) },
      },
    });

    expect(normalizeSessionEvent({ id: "session-1" }, call).payload).toBe(call);
    expect(normalizeSessionEvent({ id: "session-1" }, call).payload.data.arguments).toBe(argumentsText);
    expect(normalizeSessionEvent({ id: "session-1" }, result).payload).toBe(result);
    expect(normalizeSessionEvent({ id: "session-1" }, result).payload.data.meta.fullDiff).toHaveLength(30_000);
  });

  it("passes unknown session event payloads through without requiring an object", () => {
    const event = { type: "plugin:example/unknown", seq: 4, time: 1_700_000_000_123, data: null, ignorable: true };
    expect(normalizeSessionEvent({ id: "session-1" }, event)).toMatchObject({
      type: "plugin:example/unknown",
      sourceSeq: 4,
      payload: event,
    });
  });

  it("preserves assistant start, chunk, and end frames with pure attempt correlation", () => {
    const now = () => 1_700_000_001_000;
    const [start, chunk, end] = assistantFrames();
    const startPayload = assistantPayload(start);
    const chunkPayload = assistantPayload(chunk);
    const endPayload = assistantPayload(end);

    expect(normalizeAssistantFrame(startPayload, { now })).toMatchObject({
      type: "agent/assistant-stream",
      sessionId: "session-1",
      turnId: "2",
      stepId: "3",
      sourceSeq: undefined,
      occurredAt: "2023-11-14T22:13:21.000Z",
      payload: { agent: { id: "session-1", sessionId: "session-1" }, frame: start },
    });
    expect(normalizeAssistantFrame(chunkPayload, { now, attempt: { turn: 2, step: 3 } })).toMatchObject({
      turnId: "2",
      stepId: "3",
      occurredAt: "2023-11-14T22:13:20.456Z",
      payload: { agent: { id: "session-1", sessionId: "session-1" }, frame: chunk },
    });
    expect(normalizeAssistantFrame(endPayload, { now, attempt: { turn: 2, step: 3 } })).toMatchObject({
      turnId: "2",
      stepId: "3",
      sourceSeq: 12,
      payload: { agent: { id: "session-1", sessionId: "session-1" }, frame: end },
    });
    expect(normalizeAssistantFrame(endPayload, { now }).payload.frame.outcome).toEqual({
      kind: "committed",
      eventType: "assistant/message",
      seq: 12,
    });
  });

  it("preserves abandoned assistant outcomes", () => {
    const payload = assistantPayload({
      type: "end",
      attemptId: "session-1:2",
      revision: 2,
      index: 0,
      outcome: { kind: "abandoned" },
    });
    expect(normalizeAssistantFrame(payload, { now: () => 0 })).toMatchObject({
      sourceSeq: undefined,
      payload: { agent: { id: "session-1", sessionId: "session-1" }, frame: payload.frame },
    });
  });

  it("preserves subagent start and end lifecycle fields", () => {
    const now = () => 1_700_000_002_000;
    const start = subagentInfo();
    const end = subagentInfo({
      stopReason: "completed",
      lastAssistantMessage: [{ type: "text", text: "child answer" }],
    });

    expect(normalizeSubagentEvent("subagent/start", start, { now })).toEqual({
      kind: "subagent",
      source: "dsh",
      type: "subagent/start",
      sourceSeq: undefined,
      sessionId: "child-session-1",
      turnId: undefined,
      stepId: undefined,
      subagentRunId: "subagent-run-1",
      occurredAt: "2023-11-14T22:13:22.000Z",
      payload: start,
    });
    expect(normalizeSubagentEvent("subagent/end", end, { now }).payload).toBe(end);
  });
});

describe("createEventTap", () => {
  it("registers exactly the four alpha.3 hooks through effects and emits every envelope", () => {
    const bus = createBus();
    const received = [];
    const tap = createEventTap(bus, { onEvent: (event) => received.push(event), now: () => 0 });

    expect([...bus.handlers.keys()]).toEqual([
      "session/event",
      "agent/assistant-stream",
      "subagent/start",
      "subagent/end",
    ]);
    expect(bus.effectLabels).toHaveLength(4);
    expect(bus.effects.size).toBe(4);

    bus.emit("session/event", { id: "session-1" }, sessionEvent());
    for (const frame of assistantFrames()) bus.emit("agent/assistant-stream", assistantPayload(frame));
    bus.emit("subagent/start", subagentInfo());
    bus.emit("subagent/end", subagentInfo({ stopReason: "completed" }));

    expect(received.map((event) => event.type)).toEqual([
      "assistant/message",
      "agent/assistant-stream",
      "agent/assistant-stream",
      "agent/assistant-stream",
      "subagent/start",
      "subagent/end",
    ]);
    expect(received.slice(1, 4).map((event) => [event.turnId, event.stepId])).toEqual([
      ["2", "3"],
      ["2", "3"],
      ["2", "3"],
    ]);
    expect(received[2].payload.frame).toMatchObject({ type: "chunk", index: 0 });
    tap.dispose();
  });

  it("cleans duplicate subscriptions independently and cleanup is idempotent", () => {
    const bus = createBus();
    const first = [];
    const second = [];
    const tapA = createEventTap(bus, { onEvent: (event) => first.push(event) });
    const tapB = createEventTap(bus, { onEvent: (event) => second.push(event) });

    bus.emit("session/event", { id: "session-1" }, sessionEvent());
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(bus.count("session/event")).toBe(2);

    tapA.dispose();
    tapA.dispose();
    bus.emit("session/event", { id: "session-1" }, sessionEvent({ seq: 1 }));
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(2);
    expect(bus.count("session/event")).toBe(1);

    tapB.dispose();
    for (const eventName of bus.handlers.keys()) expect(bus.count(eventName)).toBe(0);
  });

  it("contains malformed input, unknown events, and sink failures in an observable error array", () => {
    const bus = createBus();
    const tap = createEventTap(bus, {
      now: () => 0,
      onEvent: () => {
        throw new Error("sink unavailable");
      },
    });

    expect(() => bus.emit("session/event", null, null)).not.toThrow();
    expect(() => bus.emit("agent/assistant-stream", { agent: {}, frame: null })).not.toThrow();
    expect(() => bus.emit("subagent/start", null)).not.toThrow();
    expect(tap.receive("unknown/event", {})).toBeUndefined();
    expect(() => bus.emit("session/event", { id: "session-1" }, sessionEvent())).not.toThrow();

    expect(tap.errors.map((error) => error.code)).toEqual([
      "EVENT_DELIVERY_FAILED",
      "EVENT_DELIVERY_FAILED",
      "EVENT_DELIVERY_FAILED",
      "UNKNOWN_EVENT",
      "EVENT_DELIVERY_FAILED",
    ]);
    expect(tap.errors[0]?.message).toContain("session must be an object");
    expect(tap.errors[3]?.message).toContain("unknown/event");
    expect(tap.errors[4]?.message).toContain("sink unavailable");

    tap.dispose();
    tap.receive("unknown/event");
    expect(tap.errors).toHaveLength(5);
  });

  it("contains asynchronous sink rejections", async () => {
    const bus = createBus();
    const tap = createEventTap(bus, {
      onEvent: () => Promise.reject(new Error("async sink unavailable")),
    });

    bus.emit("session/event", { id: "session-1" }, sessionEvent());
    await vi.waitFor(() => {
      expect(tap.errors).toMatchObject([
        { code: "EVENT_DELIVERY_FAILED", message: "Error: async sink unavailable" },
      ]);
    });
    tap.dispose();
  });

  it("contains registration and disposer failures", () => {
    const subscribeFailure = createEventTap({
      on() {
        throw new Error("subscribe failed");
      },
    });
    expect(subscribeFailure.errors.map((error) => error.code)).toEqual([
      "SUBSCRIBE_FAILED",
      "SUBSCRIBE_FAILED",
      "SUBSCRIBE_FAILED",
      "SUBSCRIBE_FAILED",
    ]);
    subscribeFailure.dispose();

    const cleanupFailure = createEventTap({
      on() {
        return () => {
          throw new Error("cleanup failed");
        };
      },
    });
    expect(() => cleanupFailure.dispose()).not.toThrow();
    expect(cleanupFailure.errors.map((error) => error.code)).toEqual([
      "CLEANUP_FAILED",
      "CLEANUP_FAILED",
      "CLEANUP_FAILED",
      "CLEANUP_FAILED",
    ]);
  });

  it("supports plain fake buses without an effect method", () => {
    const handlers = new Map();
    const tap = createEventTap({
      on(eventName, handler) {
        const listeners = handlers.get(eventName) ?? new Set();
        handlers.set(eventName, listeners);
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
    });
    expect(handlers.size).toBe(4);
    tap.dispose();
    expect([...handlers.values()].every((listeners) => listeners.size === 0)).toBe(true);
  });
});

describe("plugin entrypoint", () => {
  it("exports the Cordis function-plugin metadata", () => {
    expect(name).toBe("@dsh/dsh-plugin-event-seam");
    expect(inject).toEqual([]);
  });

  it("returns an idempotent cleanup function and removes all hooks", () => {
    const bus = createBus();
    const cleanup = apply(bus, { enabled: true, onEvent: () => {} });

    expect(typeof cleanup).toBe("function");
    expect(bus.count("session/event")).toBe(1);
    cleanup();
    cleanup();
    for (const eventName of bus.handlers.keys()) expect(bus.count(eventName)).toBe(0);
  });

  it("removes hooks when the owning Cordis effects dispose", () => {
    const bus = createBus();
    const cleanup = apply(bus, { onEvent: () => {} });

    bus.disposeEffects();
    for (const eventName of bus.handlers.keys()) expect(bus.count(eventName)).toBe(0);
    expect(() => cleanup()).not.toThrow();
  });

  it("does not register hooks when disabled", () => {
    const bus = createBus();
    const cleanup = apply(bus, { enabled: false });
    expect(bus.handlers.size).toBe(0);
    expect(cleanup.errors).toEqual([]);
    expect(() => cleanup()).not.toThrow();
  });
});
