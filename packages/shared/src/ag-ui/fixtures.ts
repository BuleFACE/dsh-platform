import type {
  CanonicalEventEnvelope,
  CanonicalEventType,
  Sensitivity,
} from '../events/types.js';
import type { AgUiProjectionOptions, AgUiProjectionPolicy } from './types.js';

const BASE_TIME = 1_800_000_000_000;
let eventSequence = 0;

function defaultSensitivity(type: CanonicalEventType): Sensitivity {
  if (type === 'thinking.delta') return 'restricted';
  if (type === 'text.delta' || type === 'tool.call.started' || type === 'tool.call.finished') return 'sensitive';
  if (type === 'approval.requested' || type === 'approval.resolved') return 'sensitive';
  if (type === 'state.snapshot' || type === 'state.delta') return 'internal';
  return 'internal';
}

export type CanonicalEventOverrides = Partial<CanonicalEventEnvelope> & {
  readonly type: CanonicalEventType;
};

/** Builds a fully-populated canonical envelope without depending on the event factory. */
export function canonicalEvent(overrides: CanonicalEventOverrides): CanonicalEventEnvelope {
  eventSequence += 1;
  const occurredAt = overrides.occurredAt ?? new Date(BASE_TIME + eventSequence * 1_000).toISOString();
  const sensitivity = overrides.sensitivity ?? defaultSensitivity(overrides.type);
  return {
    ...overrides,
    eventId: overrides.eventId ?? `evt-${String(eventSequence).padStart(4, '0')}`,
    schemaVersion: overrides.schemaVersion ?? '1.0',
    occurredAt,
    recordedAt: overrides.recordedAt ?? occurredAt,
    sessionId: overrides.sessionId ?? 'session-1',
    threadId: overrides.threadId ?? 'thread-1',
    runId: overrides.runId ?? 'run-1',
    orgId: overrides.orgId ?? 'org-1',
    principal: overrides.principal ?? { type: 'user', id: 'user-1' },
    sequence: overrides.sequence ?? eventSequence,
    traceId: overrides.traceId ?? 'trace-1',
    sensitivity,
    producer: overrides.producer ?? 'test',
    writerEpoch: overrides.writerEpoch ?? 1,
  };
}

export const agUiViewer: AgUiProjectionOptions = {
  viewer: { orgId: 'org-1', principal: { type: 'user', id: 'user-1' } },
};

export const toolArgumentPolicy: AgUiProjectionPolicy = {
  defaultAllowedArgumentKeys: ['path', 'query'],
};

export function parseJsonDelta(event: { readonly delta?: unknown }): unknown {
  return typeof event.delta === 'string' ? JSON.parse(event.delta) : undefined;
}
