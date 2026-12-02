const SESSION_EVENT = "session/event";
const ASSISTANT_STREAM = "agent/assistant-stream";
const SUBAGENT_START = "subagent/start";
const SUBAGENT_END = "subagent/end";

export const EVENT_NAMES = Object.freeze([
  SESSION_EVENT,
  ASSISTANT_STREAM,
  SUBAGENT_START,
  SUBAGENT_END,
]);

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value, label) {
  if (!isRecord(value)) throw new TypeError(`${label} must be an object`);
  return value;
}

function requireString(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function requireSequence(value, label) {
  if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) {
    throw new TypeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function optionalId(value) {
  if (typeof value === "string" && value.length > 0) return value;
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  return undefined;
}

function resolveClock(options) {
  const now = options?.now ?? Date.now;
  if (typeof now !== "function") throw new TypeError("now must be a function");
  return now;
}

function toOccurredAt(value, now, label, allowFallback) {
  const timestamp = value === undefined && allowFallback ? now() : value;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
    throw new TypeError(`${label} must be a finite epoch-millisecond number`);
  }
  return new Date(timestamp).toISOString();
}

function envelope(fields) {
  return {
    kind: fields.kind,
    source: "dsh",
    type: fields.type,
    sourceSeq: fields.sourceSeq,
    sessionId: fields.sessionId,
    turnId: fields.turnId,
    stepId: fields.stepId,
    subagentRunId: fields.subagentRunId,
    occurredAt: fields.occurredAt,
    payload: fields.payload,
  };
}

/**
 * Normalize the alpha.3 `session/event(session, event)` publication.
 * @param {object} session Session carrying the durable id.
 * @param {object} event Complete immutable session-log entry.
 * @param {{now?: () => number}} [options] Clock retained for API symmetry; session events carry time.
 * @returns {object} Raw event envelope with the complete original event as payload.
 */
export function normalizeSessionEvent(session, event, options = {}) {
  const sourceSession = requireRecord(session, "session");
  const sourceEvent = requireRecord(event, "event");
  const data = isRecord(sourceEvent.data) ? sourceEvent.data : undefined;

  return envelope({
    kind: "session",
    type: requireString(sourceEvent.type, "event.type"),
    sourceSeq: requireSequence(sourceEvent.seq, "event.seq"),
    sessionId: requireString(sourceSession.id, "session.id"),
    turnId: optionalId(data?.turn),
    stepId: optionalId(data?.step),
    subagentRunId: undefined,
    occurredAt: toOccurredAt(sourceEvent.time, resolveClock(options), "event.time", false),
    payload: sourceEvent,
  });
}

/**
 * Normalize the alpha.3 `agent/assistant-stream({ agent, frame })` publication.
 * Start frames carry turn/step; chunk and end frames recover them from the
 * matching start through the pure `attempt` option supplied by createEventTap.
 * @param {object} payload Complete hook argument, including the producing Agent.
 * @param {{now?: () => number, attempt?: {turn?: string | number, step?: string | number}}} [options] Clock and optional attempt correlation.
 * @returns {object} Raw frame envelope with stable Agent identity and the complete frame.
 */
export function normalizeAssistantFrame(payload, options = {}) {
  const sourcePayload = requireRecord(payload, "assistant payload");
  const agent = requireRecord(sourcePayload.agent, "assistant payload.agent");
  const session = requireRecord(agent.session, "assistant payload.agent.session");
  const frame = requireRecord(sourcePayload.frame, "assistant payload.frame");
  const frameType = requireString(frame.type, "assistant frame.type");
  const now = resolveClock(options);
  let sourceSeq;

  requireString(frame.attemptId, "assistant frame.attemptId");
  requireSequence(frame.revision, "assistant frame.revision");
  switch (frameType) {
    case "start":
      requireSequence(frame.turn, "assistant frame.turn");
      requireSequence(frame.step, "assistant frame.step");
      break;
    case "chunk":
      requireSequence(frame.index, "assistant frame.index");
      toOccurredAt(frame.time, now, "assistant frame.time", false);
      break;
    case "end":
      requireSequence(frame.index, "assistant frame.index");
      sourceSeq = normalizeAssistantOutcome(frame.outcome);
      break;
    default:
      throw new TypeError(`unsupported assistant frame type: ${frameType}`);
  }

  return envelope({
    kind: "assistant-stream",
    type: ASSISTANT_STREAM,
    sourceSeq,
    sessionId: requireString(session.id, "assistant session.id"),
    turnId: optionalId(frame.turn) ?? optionalId(options?.attempt?.turn),
    stepId: optionalId(frame.step) ?? optionalId(options?.attempt?.step),
    subagentRunId: undefined,
    occurredAt: toOccurredAt(frame.time, now, "assistant frame.time", true),
    payload: {
      agent: {
        id: requireString(agent.id, "assistant agent.id"),
        sessionId: session.id,
      },
      frame,
    },
  });
}

function normalizeAssistantOutcome(value) {
  const outcome = requireRecord(value, "assistant frame.outcome");
  requireString(outcome.kind, "assistant frame.outcome.kind");
  if (outcome.kind === "committed") {
    requireString(outcome.eventType, "assistant frame.outcome.eventType");
    return requireSequence(outcome.seq, "assistant frame.outcome.seq");
  }
  if (outcome.kind === "abandoned") return undefined;
  throw new TypeError(`unsupported assistant frame outcome: ${String(outcome.kind)}`);
}

/**
 * Normalize alpha.3 `subagent/start(info)` or `subagent/end(info)`.
 * The child id is the session id; direct parent attribution remains in the raw payload.
 * @param {string} eventName One of the two confirmed subagent lifecycle names.
 * @param {object} info Complete SubagentRunInfo or SubagentRunEndInfo.
 * @param {{now?: () => number}} [options] Clock because lifecycle info has no timestamp.
 * @returns {object} Raw lifecycle envelope with all provider and outcome fields.
 */
export function normalizeSubagentEvent(eventName, info, options = {}) {
  if (eventName !== SUBAGENT_START && eventName !== SUBAGENT_END) {
    throw new TypeError(`unsupported subagent event: ${String(eventName)}`);
  }
  const sourceInfo = requireRecord(info, "subagent info");
  const subagentRunId = requireString(sourceInfo.runId, "subagent info.runId");
  const sessionId = requireString(sourceInfo.id, "subagent info.id");
  requireString(sourceInfo.parentSessionId, "subagent info.parentSessionId");

  return envelope({
    kind: "subagent",
    type: eventName,
    sourceSeq: undefined,
    sessionId,
    turnId: optionalId(sourceInfo.turn),
    stepId: optionalId(sourceInfo.step),
    subagentRunId,
    occurredAt: toOccurredAt(sourceInfo.time, resolveClock(options), "subagent info.time", true),
    payload: sourceInfo,
  });
}

function renderError(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  try {
    return String(error);
  } catch {
    return "<unrenderable thrown value>";
  }
}

function isThenable(value) {
  return (typeof value === "object" && value !== null || typeof value === "function")
    && typeof value.then === "function";
}

/**
 * Subscribe a Cordis-shaped bus to the four confirmed alpha.3 hooks.
 * Real Contexts register each listener through an effect; plain test buses use
 * ctx.on directly, which Cordis also owns through the current fiber.
 * @param {{on: (name: string, listener: Function, options: {global: true}) => () => unknown, effect?: (setup: () => () => unknown, label: string) => () => unknown}} bus Event bus or plugin Context.
 * @param {{onEvent?: (event: object) => unknown, onError?: (error: object) => void, now?: () => number}} [options] Sink, error observer, and clock.
 * @returns {{receive: (eventName: string, ...args: unknown[]) => object | undefined, dispose: () => void, errors: object[]}} Tap handle and observable failures.
 */
export function createEventTap(bus, options = {}) {
  const settings = isRecord(options) ? options : {};
  const errors = [];
  const disposers = [];
  const attempts = new Map();
  let active = true;
  const now = typeof settings.now === "function" ? settings.now : Date.now;
  const onEvent = typeof settings.onEvent === "function" ? settings.onEvent : undefined;
  const onError = typeof settings.onError === "function" ? settings.onError : undefined;

  if (settings.now !== undefined && typeof settings.now !== "function") {
    errors.push({ code: "INVALID_CLOCK", eventName: undefined, message: "now must be a function" });
  }
  if (settings.onEvent !== undefined && onEvent === undefined) {
    errors.push({ code: "INVALID_SINK", eventName: undefined, message: "onEvent must be a function" });
  }
  if (settings.onError !== undefined && onError === undefined) {
    errors.push({
      code: "INVALID_ERROR_OBSERVER",
      eventName: undefined,
      message: "onError must be a function",
    });
  }

  const report = (code, eventName, error) => {
    const entry = { code, eventName, message: renderError(error) };
    errors.push(entry);
    if (onError !== undefined) {
      try {
        onError(entry);
      } catch {
        // Error observers cannot break event delivery or cleanup.
      }
    }
  };

  const receive = (eventName, ...args) => {
    if (!active) return undefined;
    try {
      let normalized;
      switch (eventName) {
        case SESSION_EVENT:
          normalized = normalizeSessionEvent(args[0], args[1], { now });
          break;
        case ASSISTANT_STREAM: {
          const payload = requireRecord(args[0], "assistant payload");
          const frame = requireRecord(payload.frame, "assistant payload.frame");
          const attemptId = requireString(frame.attemptId, "assistant frame.attemptId");
          normalized = normalizeAssistantFrame(payload, { now, attempt: attempts.get(attemptId) });
          if (frame.type === "start") {
            attempts.set(attemptId, { turn: normalized.turnId, step: normalized.stepId });
          } else if (frame.type === "end") {
            attempts.delete(attemptId);
          }
          break;
        }
        case SUBAGENT_START:
        case SUBAGENT_END:
          normalized = normalizeSubagentEvent(eventName, args[0], { now });
          break;
        default:
          report("UNKNOWN_EVENT", eventName, new Error(`unsupported event: ${String(eventName)}`));
          return undefined;
      }
      if (onEvent !== undefined) {
        const result = onEvent(normalized);
        if (isThenable(result)) {
          void Promise.resolve(result).catch((error) => {
            report("EVENT_DELIVERY_FAILED", eventName, error);
          });
        }
      }
      return normalized;
    } catch (error) {
      report("EVENT_DELIVERY_FAILED", eventName, error);
      return undefined;
    }
  };

  if (!isRecord(bus) || typeof bus.on !== "function") {
    report("INVALID_BUS", undefined, new Error("bus.on must be a function"));
    active = false;
  } else {
    for (const eventName of EVENT_NAMES) {
      try {
        const listener = (...args) => receive(eventName, ...args);
        const dispose = typeof bus.effect === "function"
          ? bus.effect(
            () => bus.on(eventName, listener, { global: true }),
            `dsh-plugin-event-seam.on(${JSON.stringify(eventName)})`,
          )
          : bus.on(eventName, listener, { global: true });
        if (typeof dispose !== "function") {
          report("INVALID_DISPOSER", eventName, new Error("subscription must return a disposer"));
        } else {
          disposers.push(dispose);
        }
      } catch (error) {
        report("SUBSCRIBE_FAILED", eventName, error);
      }
    }
  }

  const dispose = () => {
    if (!active) return;
    active = false;
    attempts.clear();
    while (disposers.length > 0) {
      const disposeOne = disposers.pop();
      try {
        const result = disposeOne?.();
        if (isThenable(result)) {
          void Promise.resolve(result).catch((error) => {
            report("CLEANUP_FAILED", undefined, error);
          });
        }
      } catch (error) {
        report("CLEANUP_FAILED", undefined, error);
      }
    }
  };

  return Object.freeze({ receive, dispose, errors });
}
