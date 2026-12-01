import { describe, expect, it } from 'vitest';
import { CANONICAL_EVENT_TYPES, type CanonicalEventType } from './types.js';
import { EVENT_PAYLOAD_SCHEMAS, eventPayloadKeys, getEventPayloadSchema } from './schemas.js';

describe('EVENT_PAYLOAD_SCHEMAS registry', () => {
  it('covers every canonical event type exactly once', () => {
    const keys = Object.keys(EVENT_PAYLOAD_SCHEMAS);
    expect(keys.length).toBe(CANONICAL_EVENT_TYPES.length);
    for (const type of CANONICAL_EVENT_TYPES) {
      expect(EVENT_PAYLOAD_SCHEMAS[type]).toBeDefined();
      expect(EVENT_PAYLOAD_SCHEMAS[type].type).toBe(type);
    }
  });

  it('no longer registers the removed usage.recorded type', () => {
    expect(CANONICAL_EVENT_TYPES).not.toContain('usage.recorded');
    expect(Object.keys(EVENT_PAYLOAD_SCHEMAS)).not.toContain('usage.recorded');
  });

  it('mirrors canonical-payload control/content fields for shaped types', () => {
    expect(getEventPayloadSchema('run.finished').controlKeys).toContain('outcome');
    expect(getEventPayloadSchema('run.finished').contentKeys).toEqual(['text']);
    expect(getEventPayloadSchema('run.error').controlKeys).toEqual(['code']);
    expect(getEventPayloadSchema('run.error').contentKeys).toEqual(['message', 'stderr']);
    expect(getEventPayloadSchema('tool.call.finished').controlKeys).toEqual([
      'callId',
      'tool',
      'toolName',
      'status',
      'errorCode',
    ]);
    expect(getEventPayloadSchema('tool.call.finished').contentKeys).toEqual(['result']);
    expect(getEventPayloadSchema('text.delta').contentKeys).toEqual(['text']);
    expect(getEventPayloadSchema('step.started').controlKeys).toEqual(['phase', 'step', 'turn']);
  });

  it('gives empty key sets to types without type-specific control/content fields', () => {
    const plain: CanonicalEventType[] = [
      'run.started',
      'approval.requested',
      'approval.resolved',
      'state.snapshot',
      'state.delta',
      'subagent.started',
      'subagent.completed',
      'command.accepted',
      'command.rejected',
      'artifact.created',
    ];
    for (const type of plain) {
      expect(getEventPayloadSchema(type).controlKeys).toEqual([]);
      expect(getEventPayloadSchema(type).contentKeys).toEqual([]);
      expect(eventPayloadKeys(type)).toEqual([]);
    }
  });

  it('eventPayloadKeys returns the de-duplicated union', () => {
    expect(eventPayloadKeys('tool.call.started')).toEqual(['callId', 'tool', 'toolName', 'input']);
    expect(eventPayloadKeys('run.finished')).toEqual(['outcome', 'text']);
  });

  it('freezes schemas so consumers cannot mutate the registry', () => {
    expect(Object.isFrozen(EVENT_PAYLOAD_SCHEMAS)).toBe(true);
    expect(Object.isFrozen(getEventPayloadSchema('run.finished'))).toBe(true);
    expect(Object.isFrozen(getEventPayloadSchema('run.finished').controlKeys)).toBe(true);
  });
});
