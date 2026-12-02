import { describe, expect, it } from 'vitest';
import { createCanonicalEvent, defaultSensitivity, finalizeCanonicalEvent } from './factory.js';
import { canonicalEventFixtures, canonicalEventGoldens } from './fixtures.js';
import type { CanonicalEventDraft, CanonicalEventInput, CanonicalEventType, Sensitivity } from './types.js';
import { isUlid } from './ulid.js';
import {
  MAX_INLINE_PAYLOAD_BYTES,
  MAX_PAYLOAD_DEPTH,
  MAX_PAYLOAD_STRING_BYTES,
  CanonicalEventValidationError,
  validateCanonicalEvent,
  validateCanonicalEventEnvelope,
  validateCanonicalEventInput,
} from './validation.js';

const base = canonicalEventFixtures.runStarted;

describe('canonical event contract', () => {
  it('creates unique ULIDs without fabricating sequence or sourceSeq', () => {
    const first = createCanonicalEvent(base, 1_800_000_000_000);
    const second = createCanonicalEvent(base, 1_800_000_000_000);
    expect(isUlid(first.eventId)).toBe(false);
    expect(first.eventId).not.toBe(second.eventId);
    expect(first).not.toHaveProperty('sequence');
    expect(first).not.toHaveProperty('recordedAt');
    expect(first).not.toHaveProperty('sourceSeq');
  });

  it('assigns sequence only during finalization', () => {
    const draft = createCanonicalEvent(base);
    const event = finalizeCanonicalEvent(draft, 0, '2026-11-30T00:00:00.000Z');
    expect(event.sequence).toBe(0);
    expect(event.recordedAt).toBe('2026-11-30T00:00:00.000Z');
    expect(validateCanonicalEventEnvelope(event)).toEqual([]);
  });

  it('ignores store-owned fields injected at runtime', () => {
    const injected = { ...base, sequence: 99, recordedAt: '2026-11-30T00:00:00.000Z' } as unknown as CanonicalEventInput;
    const draft = createCanonicalEvent(injected);
    expect(draft).not.toHaveProperty('sequence');
    expect(draft).not.toHaveProperty('recordedAt');
  });

  it('rejects missing required fields', () => {
    const invalid = { ...base, runId: '' } as CanonicalEventInput;
    expect(validateCanonicalEventInput(invalid).some((issue) => issue.path === 'runId')).toBe(true);
    expect(() => createCanonicalEvent(invalid)).toThrow(CanonicalEventValidationError);
  });

  it('rejects unknown event types and schema versions', () => {
    const invalidType = { ...base, type: 'unknown.event' } as unknown as CanonicalEventInput;
    expect(validateCanonicalEventInput(invalidType).some((issue) => issue.path === 'type')).toBe(true);
    expect(() => createCanonicalEvent(invalidType)).toThrow(/type/);

    const invalidSchemaInput = { ...base, schemaVersion: '2.0' } as unknown as CanonicalEventInput;
    expect(() => createCanonicalEvent(invalidSchemaInput)).toThrow(/schemaVersion/);

    const event = finalizeCanonicalEvent(createCanonicalEvent(base), 0);
    const invalidSchema = { ...event, schemaVersion: '2.0' } as unknown as typeof event;
    expect(validateCanonicalEventEnvelope(invalidSchema).some((issue) => issue.path === 'schemaVersion')).toBe(true);
  });

  it('applies safe sensitivity defaults and keeps explicit values', () => {
    expect(createCanonicalEvent(base).sensitivity).toBe('internal');
    expect(createCanonicalEvent(canonicalEventFixtures.textDelta).sensitivity).toBe('sensitive');
    expect(createCanonicalEvent({ ...base, type: 'thinking.delta' }).sensitivity).toBe('restricted');
    expect(createCanonicalEvent({ ...base, sensitivity: 'public' }).sensitivity).toBe('public');
  });

  it('matches the 06 §3 default sensitivity table for every event type', () => {
    const expected: Record<CanonicalEventType, Sensitivity> = {
      'run.started': 'internal',
      'run.finished': 'internal',
      'run.error': 'sensitive',
      'run.cancel.requested': 'internal',
      'run.cancel.accepted': 'internal',
      'step.started': 'internal',
      'step.finished': 'internal',
      'text.delta': 'sensitive',
      'thinking.delta': 'restricted',
      'tool.call.started': 'sensitive',
      'tool.call.finished': 'sensitive',
      'approval.requested': 'sensitive',
      'approval.resolved': 'sensitive',
      'state.snapshot': 'internal',
      'state.delta': 'internal',
      'subagent.started': 'internal',
      'subagent.completed': 'sensitive',
      'command.accepted': 'internal',
      'command.rejected': 'internal',
      'artifact.created': 'sensitive',
    };
    for (const [type, sensitivity] of Object.entries(expected)) {
      expect(defaultSensitivity(type as CanonicalEventType)).toBe(sensitivity);
    }
  });

  it('rejects non-whitelisted payload keys and oversized inline payloads', () => {
    const unknownKey = { ...base, payloadInline: { secretField: 'not-allowed' } };
    expect(validateCanonicalEventInput(unknownKey).some((issue) => issue.message.includes('whitelisted'))).toBe(true);

    const oversized = { ...base, payloadInline: { text: 'x'.repeat(MAX_INLINE_PAYLOAD_BYTES + 1) } };
    expect(validateCanonicalEventInput(oversized).some((issue) => issue.path === 'payloadInline')).toBe(true);

    const longString = { ...base, payloadInline: { text: '中'.repeat(MAX_PAYLOAD_STRING_BYTES / 3 + 1) } };
    expect(validateCanonicalEventInput(longString).some((issue) => issue.message.includes('string exceeds'))).toBe(true);
  });

  it('accepts engine-bridge control aliases and truncation metadata in inline payload', () => {
    const compacted = {
      ...base,
      payloadInline: {
        outcome: 'finished',
        code: 'E_BOOM',
        callId: 'call-1',
        tool: 'read',
        toolName: 'read',
        status: 'failed',
        errorCode: 'E_READ',
        stderr: 'stack',
        index: 0,
        nativeType: 'text',
        phase: 'step',
        step: '1',
        turn: 1,
        cwd: '/root/workspace',
        resumed: false,
        truncated: true,
        originalLength: 20_000,
        originalType: 'object',
        preview: 'preview',
        unserializable: true,
      },
    };
    expect(validateCanonicalEventInput(compacted)).toEqual([]);
  });

  it('rejects non-JSON values, circular payloads and excessive depth', () => {
    const date = { ...base, payloadInline: { state: new Date() } };
    expect(validateCanonicalEventInput(date).some((issue) => issue.message.includes('non-JSON'))).toBe(true);

    const nan = { ...base, payloadInline: { usage: Number.NaN } };
    expect(validateCanonicalEventInput(nan).some((issue) => issue.message.includes('finite'))).toBe(true);

    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const circular = { ...base, payloadInline: { state: cycle } };
    expect(validateCanonicalEventInput(circular).some((issue) => issue.message.includes('circular'))).toBe(true);

    let nested: unknown = 'deep';
    for (let index = 0; index < MAX_PAYLOAD_DEPTH + 2; index += 1) nested = { child: nested };
    const deep = { ...base, payloadInline: { state: nested } };
    expect(validateCanonicalEventInput(deep).some((issue) => issue.message.includes('depth'))).toBe(true);
  });

  it('requires payloadRef for large payloads and keeps ref/inline exclusive', () => {
    const large = { ...base, payloadRef: 'store://payload/1' };
    expect(validateCanonicalEventInput(large)).toEqual([]);

    const both = { ...base, payloadRef: 'store://payload/1', payloadInline: { text: 'x' } };
    expect(validateCanonicalEventInput(both).some((issue) => issue.message.includes('mutually exclusive'))).toBe(true);
  });

  it('preserves sourceSeq only when supplied by the engine', () => {
    const event = finalizeCanonicalEvent(createCanonicalEvent({ ...base, sourceSeq: 42 }), 7);
    expect(event.sourceSeq).toBe(42);
    expect(event.sequence).toBe(7);
  });

  it('validates causation pairs and rejects principal credentials', () => {
    expect(validateCanonicalEventInput({ ...base, causationType: 'event' }).some((issue) => issue.path === 'causationId')).toBe(true);
    expect(validateCanonicalEventInput({ ...base, causationId: 'call-1', causationType: 'event' })).toEqual([]);

    for (const key of ['token', 'password', 'apiKey']) {
      const credentialed = {
        ...base,
        principal: { type: 'user', id: 'user-1', [key]: 'secret' },
      } as unknown as CanonicalEventInput;
      expect(validateCanonicalEventInput(credentialed).some((issue) => issue.message.includes('credentials'))).toBe(true);
    }
  });

  it('validates drafts and stored envelopes at the right stage', () => {
    const draft = createCanonicalEvent(base);
    expect(validateCanonicalEvent(draft)).toEqual([]);
    expect(validateCanonicalEvent(base)).toEqual([]);
    expect(validateCanonicalEvent(draft, { requireStoreFields: true }).some((issue) => issue.path === 'sequence')).toBe(true);

    const event = finalizeCanonicalEvent(draft, 0);
    expect(validateCanonicalEvent(event, { requireStoreFields: true })).toEqual([]);
    expect(validateCanonicalEventEnvelope(event)).toEqual([]);
  });

  it('requires store-owned sequence and recordedAt to appear together', () => {
    const event = finalizeCanonicalEvent(createCanonicalEvent(base), 0);
    const withoutSequence: Record<string, unknown> = { ...event };
    delete withoutSequence.sequence;
    expect(
      validateCanonicalEvent(withoutSequence as unknown as CanonicalEventDraft).some((issue) => issue.path === 'sequence'),
    ).toBe(true);

    const withoutRecordedAt: Record<string, unknown> = { ...event };
    delete withoutRecordedAt.recordedAt;
    expect(
      validateCanonicalEvent(withoutRecordedAt as unknown as CanonicalEventDraft).some(
        (issue) => issue.path === 'recordedAt',
      ),
    ).toBe(true);
  });

  it('passes the golden fixtures through strict validation', () => {
    expect(validateCanonicalEventEnvelope(canonicalEventGoldens.runStarted)).toEqual([]);
    expect(validateCanonicalEventEnvelope(canonicalEventGoldens.textDelta)).toEqual([]);
    expect(validateCanonicalEventEnvelope(canonicalEventGoldens.approvalRequested)).toEqual([]);
  });

  it('accepts UUID event IDs for producers that do not emit ULIDs', () => {
    const uuidEnvelope = {
      ...canonicalEventGoldens.runStarted,
      eventId: '123e4567-e89b-42d3-a456-426614174000',
    };
    expect(validateCanonicalEventEnvelope(uuidEnvelope)).toEqual([]);
    expect(validateCanonicalEventEnvelope({ ...uuidEnvelope, eventId: 'not-an-id' }).some((issue) => issue.path === 'eventId')).toBe(true);
  });
});
