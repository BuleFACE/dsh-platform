import { describe, expect, it } from 'vitest';
import { AgUiEventProjector, mapAgUiRunCommand } from './projector.js';
import { agUiViewer, canonicalEvent, parseJsonDelta } from './fixtures.js';
import {
  AgUiProjectionError,
  type AgUiCommandIngress,
  type AgUiProjectionOptions,
  type AgUiRunCommand,
  type RunFinishedEvent,
  type TextMessageContentEvent,
  type ToolCallArgsEvent,
  type ToolCallResultEvent,
} from './types.js';

describe('AG-UI 1.0 projector mapping', () => {
  it('projects run and step lifecycle with protocol fields', () => {
    const projector = new AgUiEventProjector();
    const started = projector.project(canonicalEvent({ type: 'run.started' }), agUiViewer);
    expect(started.dropped).toEqual([]);
    expect(started.events[0]).toMatchObject({
      type: 'RUN_STARTED',
      threadId: 'thread-1',
      runId: 'run-1',
      protocolVersion: '1.0',
    });
    expect(typeof started.events[0]?.timestamp).toBe('number');

    const stepStarted = projector.project(
      canonicalEvent({ type: 'step.started', payloadInline: { name: 'plan' } }),
      agUiViewer,
    );
    expect(stepStarted.events[0]).toMatchObject({ type: 'STEP_STARTED', stepName: 'plan' });

    const stepFinished = projector.project(
      canonicalEvent({ type: 'step.finished', payloadInline: { name: 'plan' } }),
      agUiViewer,
    );
    expect(stepFinished.events[0]).toMatchObject({ type: 'STEP_FINISHED', stepName: 'plan' });

    const finished = projector.project(
      canonicalEvent({ type: 'run.finished', payloadInline: { outcome: 'success' } }),
      agUiViewer,
    );
    expect(finished.events.at(-1)).toMatchObject({
      type: 'RUN_FINISHED',
      threadId: 'thread-1',
      runId: 'run-1',
      outcome: { type: 'success' },
    });
  });

  it('projects RUN_ERROR without leaking the run id or credentials', () => {
    const projector = new AgUiEventProjector();
    projector.project(canonicalEvent({ type: 'run.started' }), agUiViewer);
    const result = projector.project(
      canonicalEvent({
        type: 'run.error',
        payloadInline: { message: 'provider 502 password=hidden', errorCode: 'UPSTREAM' },
      }),
      agUiViewer,
    );
    expect(result.dropped).toEqual([]);
    const errorEvent = result.events[0];
    expect(errorEvent).toMatchObject({ type: 'RUN_ERROR', code: 'UPSTREAM' });
    expect(errorEvent).not.toHaveProperty('runId');
    expect(errorEvent).not.toHaveProperty('threadId');
    expect(errorEvent?.message).not.toContain('hidden');
    expect(errorEvent?.message).toContain('[REDACTED]');
  });

  it('joins TEXT_MESSAGE deltas once and closes them at run end', () => {
    const projector = new AgUiEventProjector();
    const first = projector.project(
      canonicalEvent({ type: 'text.delta', payloadInline: { messageId: 'm1', text: 'hel' } }),
      agUiViewer,
    );
    const second = projector.project(
      canonicalEvent({ type: 'text.delta', payloadInline: { messageId: 'm1', text: 'lo' } }),
      agUiViewer,
    );
    const end = projector.project(canonicalEvent({ type: 'run.finished' }), agUiViewer);

    expect(first.events.map((event) => event.type)).toEqual(['TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT']);
    const content = first.events[1] as TextMessageContentEvent;
    expect(content).toMatchObject({ messageId: 'm1', delta: 'hel', content: 'hel' });
    const wire = JSON.parse(JSON.stringify(content)) as Record<string, unknown>;
    expect(wire).toMatchObject({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: 'hel' });
    expect(wire).not.toHaveProperty('content');
    expect(second.events.map((event) => event.type)).toEqual(['TEXT_MESSAGE_CONTENT']);
    expect((second.events[0] as TextMessageContentEvent).delta).toBe('lo');
    expect(end.events[0]).toMatchObject({ type: 'TEXT_MESSAGE_END', messageId: 'm1' });
    expect(end.events.at(-1)).toMatchObject({ type: 'RUN_FINISHED' });
  });

  it('keeps toolCallId association, applies argument allowlists and redacts results', () => {
    const projector = new AgUiEventProjector();
    const policy: AgUiProjectionOptions = {
      ...agUiViewer,
      policy: { defaultAllowedArgumentKeys: ['path', 'token'], maxResultChars: 512 },
    };
    const started = projector.project(
      canonicalEvent({
        type: 'tool.call.started',
        payloadInline: {
          toolCallId: 'call-1',
          toolName: 'read_file',
          arguments: { path: '/tmp/a', token: 'super-secret', internal: 'do not project' },
        },
      }),
      policy,
    );
    expect(started.events.map((event) => event.type)).toEqual([
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
    ]);
    expect(started.events.every((event) => event.toolCallId === 'call-1')).toBe(true);
    expect(started.events[0]).toMatchObject({ type: 'TOOL_CALL_START', toolCallName: 'read_file' });
    const args = parseJsonDelta(started.events[1] as ToolCallArgsEvent);
    expect(args).toEqual({ path: '/tmp/a', token: '[REDACTED]' });
    expect(args).not.toHaveProperty('internal');
    expect(JSON.stringify(started.events)).not.toContain('super-secret');

    const finished = projector.project(
      canonicalEvent({
        type: 'tool.call.finished',
        payloadInline: {
          toolCallId: 'call-1',
          result: { ok: true, content: 'done', password: 'hunter2' },
        },
      }),
      policy,
    );
    expect(finished.events).toHaveLength(1);
    const result = finished.events[0] as ToolCallResultEvent;
    expect(result).toMatchObject({
      type: 'TOOL_CALL_RESULT',
      toolCallId: 'call-1',
      messageId: 'tool-result-call-1',
      role: 'tool',
    });
    expect(result.content).toContain('[REDACTED]');
    expect(result.content).not.toContain('hunter2');
  });

  it('denies unknown tool arguments by default', () => {
    const projector = new AgUiEventProjector();
    const result = projector.project(
      canonicalEvent({
        type: 'tool.call.started',
        payloadInline: { toolCallId: 'call-2', toolName: 'read_file', arguments: { path: '/tmp/a' } },
      }),
      agUiViewer,
    );
    const args = parseJsonDelta(result.events[1] as ToolCallArgsEvent);
    expect(args).toEqual({});
  });

  it('includes pending toolCallIds when a successful run ends before tool results arrive', () => {
    const projector = new AgUiEventProjector();
    projector.project(
      canonicalEvent({ type: 'text.delta', payloadInline: { messageId: 'm1', text: 'working' } }),
      agUiViewer,
    );
    projector.project(
      canonicalEvent({
        type: 'tool.call.started',
        payloadInline: { toolCallId: 'call-9', toolName: 'search', arguments: {} },
      }),
      agUiViewer,
    );
    const finished = projector.project(
      canonicalEvent({ type: 'run.finished', payloadInline: { outcome: 'success' } }),
      agUiViewer,
    );
    expect(finished.events[0]).toMatchObject({ type: 'TEXT_MESSAGE_END', messageId: 'm1' });
    const runFinished = finished.events.at(-1) as RunFinishedEvent;
    expect(runFinished.outcome).toEqual({ type: 'success', pendingToolCallIds: ['call-9'] });
  });

  it('projects subagent attribution on text, step and subagent lifecycle events', () => {
    const projector = new AgUiEventProjector();
    const started = projector.project(
      canonicalEvent({
        type: 'subagent.started',
        subagentRunId: 'sub-run-1',
        payloadInline: { name: 'researcher', summary: 'look up docs' },
      }),
      agUiViewer,
    );
    expect(started.events[0]).toMatchObject({
      type: 'SUBAGENT_STARTED',
      subagentRunId: 'sub-run-1',
      name: 'researcher',
    });

    const text = projector.project(
      canonicalEvent({
        type: 'text.delta',
        subagentRunId: 'sub-run-1',
        payloadInline: { messageId: 'sub-message', text: 'finding' },
      }),
      agUiViewer,
    );
    expect(text.events[0]).toMatchObject({
      type: 'TEXT_MESSAGE_START',
      messageId: 'sub-message',
      subagentRunId: 'sub-run-1',
    });

    const step = projector.project(
      canonicalEvent({
        type: 'step.started',
        subagentRunId: 'sub-run-1',
        payloadInline: { name: 'search' },
      }),
      agUiViewer,
    );
    expect(step.events[0]).toMatchObject({
      type: 'STEP_STARTED',
      stepName: 'search',
      subagentRunId: 'sub-run-1',
    });

    const completed = projector.project(
      canonicalEvent({
        type: 'subagent.completed',
        subagentRunId: 'sub-run-1',
        payloadInline: { status: 'completed', summary: 'done' },
      }),
      agUiViewer,
    );
    expect(completed.events[0]).toMatchObject({
      type: 'SUBAGENT_FINISHED',
      subagentRunId: 'sub-run-1',
      result: 'done',
      outcome: { type: 'success' },
    });
  });

  it('projects suspended and failed subagent outcomes without fabricating recovery', () => {
    const projector = new AgUiEventProjector();
    const suspended = projector.project(
      canonicalEvent({
        type: 'subagent.completed',
        subagentRunId: 'sub-run-2',
        payloadInline: { status: 'suspended', interrupts: [{ id: 'i-1' }] },
      }),
      agUiViewer,
    );
    expect(suspended.events[0]).toMatchObject({
      type: 'SUBAGENT_FINISHED',
      subagentRunId: 'sub-run-2',
      outcome: { type: 'suspended', interruptIds: ['i-1'] },
    });

    const failed = projector.project(
      canonicalEvent({
        type: 'subagent.completed',
        subagentRunId: 'sub-run-3',
        payloadInline: { status: 'error', message: 'boom', errorCode: 'E_SUB' },
      }),
      agUiViewer,
    );
    expect(failed.events[0]).toMatchObject({
      type: 'SUBAGENT_ERROR',
      subagentRunId: 'sub-run-3',
      code: 'E_SUB',
    });
  });

  it('validates state snapshots and JSON Patch deltas', () => {
    const projector = new AgUiEventProjector();
    const snapshot = projector.project(
      canonicalEvent({
        type: 'state.snapshot',
        payloadInline: { state: { status: 'idle', token: 'abc' } },
      }),
      agUiViewer,
    );
    expect(snapshot.events[0]).toMatchObject({
      type: 'STATE_SNAPSHOT',
      snapshot: { status: 'idle', token: '[REDACTED]' },
    });

    const delta = projector.project(
      canonicalEvent({
        type: 'state.delta',
        payloadInline: {
          delta: [
            { op: 'replace', path: '/status', value: 'running' },
            { op: 'add', path: '/auth', value: { apiKey: 'sk-super-secret', ok: true } },
          ],
        },
      }),
      agUiViewer,
    );
    expect(delta.events[0]).toMatchObject({ type: 'STATE_DELTA' });
    const patch = (delta.events[0] as { delta?: readonly Record<string, unknown>[] }).delta;
    expect(patch).toHaveLength(2);
    expect(patch?.[1]?.value).toEqual({ apiKey: '[REDACTED]', ok: true });
    expect(JSON.stringify(delta.events)).not.toContain('sk-super-secret');

    const badPath = projector.project(
      canonicalEvent({
        type: 'state.delta',
        payloadInline: { delta: [{ op: 'replace', path: '/__proto__/polluted', value: true }] },
      }),
      agUiViewer,
    );
    expect(badPath.dropped[0]?.reason).toBe('invalid-payload');

    const badOp = projector.project(
      canonicalEvent({
        type: 'state.delta',
        payloadInline: { delta: [{ op: 'merge', path: '/status', value: 'x' }] },
      }),
      agUiViewer,
    );
    expect(badOp.dropped[0]?.reason).toBe('invalid-payload');
  });

  it('turns approval requests into interrupts and never fakes a resumed run', () => {
    const projector = new AgUiEventProjector();
    const request = projector.project(
      canonicalEvent({
        type: 'approval.requested',
        causationId: 'call-1',
        causationType: 'event',
        payloadInline: { approvalId: 'approval-1', reason: 'high-risk tool', message: 'Approve read?' },
      }),
      agUiViewer,
    );
    expect(request.events.some((event) => event.type === 'RUN_STARTED')).toBe(false);
    const finished = request.events.at(-1) as RunFinishedEvent;
    expect(finished.type).toBe('RUN_FINISHED');
    expect(finished.outcome).toEqual({
      type: 'interrupt',
      interrupts: [
        {
          id: 'approval-1',
          reason: 'high-risk tool',
          message: 'Approve read?',
          toolCallId: 'call-1',
        },
      ],
    });

    const replay = projector.project(canonicalEvent({ type: 'run.started' }), agUiViewer);
    expect(replay.dropped[0]?.reason).toBe('duplicate');

    const fresh = new AgUiEventProjector();
    const resolved = fresh.project(
      canonicalEvent({
        type: 'approval.resolved',
        payloadInline: { approvalId: 'approval-1', decision: 'approve' },
      }),
      agUiViewer,
    );
    expect(resolved.events).toEqual([]);
    expect(resolved.dropped[0]?.reason).toBe('unsupported');
  });

  it('treats run.cancel.accepted as a non-terminal acknowledgement', () => {
    const projector = new AgUiEventProjector();
    const started = projector.project(canonicalEvent({ type: 'run.started' }), agUiViewer);
    expect(started.events[0]).toMatchObject({ type: 'RUN_STARTED' });

    const cancelAck = projector.project(
      canonicalEvent({ type: 'run.cancel.accepted', payloadInline: { reason: 'user' } }),
      agUiViewer,
    );
    expect(cancelAck.events).toEqual([]);
    expect(cancelAck.dropped[0]?.reason).toBe('unsupported');

    const finished = projector.project(
      canonicalEvent({ type: 'run.finished', payloadInline: { outcome: 'cancelled' } }),
      agUiViewer,
    );
    const runFinished = finished.events.filter((event) => event.type === 'RUN_FINISHED');
    expect(runFinished).toHaveLength(1);
    expect(runFinished[0]).toMatchObject({ type: 'RUN_FINISHED', outcome: { type: 'cancelled' } });
    expect(finished.dropped).toEqual([]);
  });

  it('supports an interrupt outcome on run.finished and keeps terminal deduplication', () => {
    const projector = new AgUiEventProjector();
    const event = canonicalEvent({ type: 'run.started' });
    projector.project(event, agUiViewer);
    const duplicate = projector.project(event, agUiViewer);
    expect(duplicate.dropped[0]?.reason).toBe('duplicate');

    projector.project(
      canonicalEvent({
        type: 'run.finished',
        payloadInline: {
          outcome: 'interrupt',
          interrupts: [{ id: 'i-1', reason: 'approval', message: 'Need approval' }],
        },
      }),
      agUiViewer,
    );
    const afterTerminal = projector.project(canonicalEvent({ type: 'run.started' }), agUiViewer);
    expect(afterTerminal.dropped[0]?.reason).toBe('duplicate');
  });

  it('drops restricted, over-policy and thinking events before projection', () => {
    const projector = new AgUiEventProjector();
    const restricted = projector.project(
      canonicalEvent({
        type: 'text.delta',
        sensitivity: 'restricted',
        payloadInline: { messageId: 'm1', text: 'secret' },
      }),
      agUiViewer,
    );
    expect(restricted.dropped[0]?.reason).toBe('restricted');

    const overPolicy = projector.project(
      canonicalEvent({ type: 'run.started', sensitivity: 'internal' }),
      { ...agUiViewer, policy: { maxSensitivity: 'public' } },
    );
    expect(overPolicy.dropped[0]?.reason).toBe('sensitivity-exceeded');

    const thinking = projector.project(
      canonicalEvent({
        type: 'thinking.delta',
        sensitivity: 'sensitive',
        payloadInline: { text: 'chain of thought' },
      }),
      agUiViewer,
    );
    expect(thinking.dropped[0]?.reason).toBe('thinking-disabled');

    const optedIn = projector.project(
      canonicalEvent({
        type: 'thinking.delta',
        sensitivity: 'sensitive',
        payloadInline: { text: 'chain of thought' },
      }),
      { ...agUiViewer, allowThinking: true },
    );
    expect(optedIn.events[0]).toMatchObject({ type: 'CUSTOM', name: 'dsh.thinking.delta' });
  });

  it('maps commands at the boundary without emitting run events', () => {
    const mapping = mapAgUiRunCommand({ input: { prompt: 'hello' }, traceId: 'trace-9' });
    expect(mapping.status).toBe('accepted');
    if (mapping.status === 'accepted') {
      expect(mapping.command).toMatchObject({ type: 'command.accepted', traceId: 'trace-9' });
      expect(mapping.command.runId.length).toBeGreaterThan(0);
    }
    expect(mapAgUiRunCommand({ runId: 'run-1', approvalId: 'approval-1', decision: 'approve' })).toEqual({
      status: 'unsupported',
      reason: 'ENGINE_CONTROL_NOT_AVAILABLE',
    });
    expect(mapAgUiRunCommand({ runId: 'run-1', reason: 'stop' })).toEqual({
      status: 'unsupported',
      reason: 'ENGINE_CONTROL_NOT_AVAILABLE',
    });

    const projector = new AgUiEventProjector();
    const pending = projector.projectCommand({ input: { prompt: 'hi' } }, agUiViewer);
    expect(pending).toMatchObject({
      status: 'pending',
      commandType: 'run',
      reason: 'COMMAND_INGRESS_UNAVAILABLE',
    });

    const resume = projector.projectCommand(
      { runId: 'run-1', approvalId: 'approval-1', decision: 'approve' },
      agUiViewer,
    );
    expect(resume).toMatchObject({
      status: 'unsupported',
      commandType: 'resume',
      reason: 'ENGINE_CONTROL_NOT_AVAILABLE',
    });
    expect(resume).not.toHaveProperty('events');
  });

  it('delegates accepted commands to an ingress and rejects malformed or failed commands', () => {
    const calls: AgUiRunCommand[] = [];
    const ingress: AgUiCommandIngress = {
      submit(command, context) {
        calls.push(command);
        expect(context.viewer.orgId).toBe('org-1');
        return { status: 'accepted', commandId: 'cmd-1' };
      },
    };
    const options: AgUiProjectionOptions = { ...agUiViewer, commandIngress: ingress };
    const projector = new AgUiEventProjector();
    const accepted = projector.projectCommand(
      { runId: 'run-1', approvalId: 'approval-1', decision: 'approve' },
      options,
    );
    expect(accepted).toMatchObject({ status: 'accepted', commandType: 'resume', commandId: 'cmd-1' });
    expect(calls).toHaveLength(1);

    expect(() =>
      projector.projectCommand(
        { runId: 'run-1', approvalId: 'approval-1', decision: 'maybe' as 'approve' },
        options,
      ),
    ).toThrow(AgUiProjectionError);

    const failing: AgUiCommandIngress = {
      submit() {
        throw new Error('control plane unavailable');
      },
    };
    const rejected = projector.projectCommand(
      { runId: 'run-1', approvalId: 'approval-1', decision: 'approve' },
      { ...agUiViewer, commandIngress: failing },
    );
    expect(rejected).toMatchObject({ status: 'rejected', reason: 'COMMAND_INGRESS_FAILED' });

    expect(() =>
      projector.projectCommand(
        { runId: 'run-1', approvalId: 'approval-1', decision: 'approve' },
        { ...agUiViewer, commandIngress: failing, policy: { strictCommands: true } },
      ),
    ).toThrow(AgUiProjectionError);
  });
});
