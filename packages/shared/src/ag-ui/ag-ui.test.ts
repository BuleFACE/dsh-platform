import { describe, expect, it } from 'vitest';
import { createCanonicalEvent, finalizeCanonicalEvent } from '../events/factory.js';
import { canonicalEventFixtures } from '../events/fixtures.js';
import type { CanonicalEventInput } from '../events/types.js';
import { AgUiEventProjector, mapAgUiRunCommand } from './projector.js';
import type { AgUiProjectionOptions } from './types.js';

const viewer: AgUiProjectionOptions = {
  viewer: { orgId: 'org-1', principal: { type: 'user', id: 'user-1' } },
};

function event(input: CanonicalEventInput, sequence = 0) {
  return finalizeCanonicalEvent(createCanonicalEvent(input, 1_800_000_000_000 + sequence), sequence);
}

describe('AG-UI projector', () => {
  it('joins text deltas and closes the message at run end', () => {
    const projector = new AgUiEventProjector();
    const first = projector.project(event({ ...canonicalEventFixtures.textDelta, payloadInline: { messageId: 'm1', text: 'hel' } }), viewer);
    const second = projector.project(event({ ...canonicalEventFixtures.textDelta, payloadInline: { messageId: 'm1', text: 'lo' } }, 1), viewer);
    const end = projector.project(event({ ...canonicalEventFixtures.runStarted, type: 'run.finished' }, 2), viewer);
    expect(first.events.map((item) => item.type)).toEqual(['TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT']);
    expect(second.events[0]).toMatchObject({ type: 'TEXT_MESSAGE_CONTENT', content: 'lo' });
    expect(end.events.some((item) => item.type === 'TEXT_MESSAGE_END')).toBe(true);
  });

  it('keeps tool callId association and redacts sensitive keys', () => {
    const projector = new AgUiEventProjector();
    const started = projector.project(event({
      ...canonicalEventFixtures.toolCall,
      payloadInline: { toolCallId: 'call-1', toolName: 'read_file', summary: 'token=abc' },
    }), viewer);
    const finished = projector.project(event({
      ...canonicalEventFixtures.toolCall,
      type: 'tool.call.finished',
      payloadInline: { toolCallId: 'call-1', summary: 'password=hidden', outputRef: 'ref-1' },
    }, 1), viewer);
    expect(started.events.every((item) => item.toolCallId === 'call-1')).toBe(true);
    expect(finished.events[0]).toMatchObject({ type: 'TOOL_CALL_RESULT', toolCallId: 'call-1' });
    expect(JSON.stringify(finished.events)).not.toContain('hidden');
  });

  it('maps subagentRunId and state delta', () => {
    const projector = new AgUiEventProjector();
    const subagent = projector.project(event(canonicalEventFixtures.subagentStarted), viewer);
    const state = projector.project(event({
      ...canonicalEventFixtures.runStarted,
      type: 'state.delta',
      payloadInline: { delta: [{ op: 'replace', path: '/status', value: 'running' }] },
    }, 1), viewer);
    expect(subagent.events[0]).toMatchObject({ type: 'SUBAGENT_STARTED', subagentRunId: 'sub-run-1' });
    expect(state.events[0]).toMatchObject({ type: 'STATE_DELTA' });
  });

  it('drops thinking and rejects cross-org or principal mismatch', () => {
    const projector = new AgUiEventProjector();
    expect(projector.project(event({ ...canonicalEventFixtures.runStarted, type: 'thinking.delta' }), viewer).dropped[0]?.reason).toBe('thinking-disabled');
    expect(projector.project(event({ ...canonicalEventFixtures.runStarted, orgId: 'org-2' }), viewer).dropped[0]?.reason).toBe('cross-org');
    expect(projector.project(event({ ...canonicalEventFixtures.runStarted, principal: { type: 'user', id: 'user-2' } }), viewer).dropped[0]?.reason).toBe('principal-mismatch');
  });

  it('does not fake engine resume capability', () => {
    expect(mapAgUiRunCommand({ runId: 'run-1', approvalId: 'approval-1', decision: 'approve' })).toEqual({
      status: 'unsupported',
      reason: 'ENGINE_CONTROL_NOT_AVAILABLE',
    });
  });
});
