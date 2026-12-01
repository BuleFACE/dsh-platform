import { describe, expect, it } from 'vitest';
import type { AgUiEvent } from '@dsh/shared';
import {
  assertSnapshotStateShape,
  buildStateSnapshotEvent,
  encodeSseFrame,
  encodeStateSnapshotFrame,
  isOfficialEventType,
  serializeSseFrame,
  toOfficialAgUiEvent,
} from './wire.js';
import type { C7SessionState, C7Snapshot } from './c7.types.js';

describe('C7 AG-UI wire allowlist', () => {
  it('TEXT_MESSAGE_CONTENT 只输出 delta，剥离 content 兼容别名', () => {
    const event = {
      type: 'TEXT_MESSAGE_CONTENT',
      messageId: 'message-1',
      delta: 'hello',
      content: 'hello',
      traceId: 'trace-1',
      orgId: 'org-1',
    } as unknown as AgUiEvent;
    const official = toOfficialAgUiEvent(event);
    expect(official).toEqual({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'message-1', delta: 'hello' });
    expect(official['content']).toBeUndefined();
    expect(JSON.stringify(official)).not.toContain('trace-1');
    expect(JSON.stringify(official)).not.toContain('org-1');
  });

  it('TOOL_CALL_START 只输出官方 toolCallName，不输出 toolName 别名', () => {
    const event = {
      type: 'TOOL_CALL_START',
      toolCallId: 'call-1',
      toolCallName: 'search',
      toolName: 'search',
    } as unknown as AgUiEvent;
    expect(toOfficialAgUiEvent(event)).toEqual({
      type: 'TOOL_CALL_START',
      toolCallId: 'call-1',
      toolCallName: 'search',
    });
  });

  it('TOOL_CALL_RESULT 内容脱敏', () => {
    const event = {
      type: 'TOOL_CALL_RESULT',
      messageId: 'result-1',
      toolCallId: 'call-1',
      content: 'authorization: Bearer abcdefghijklmnop',
      role: 'tool',
    } as unknown as AgUiEvent;
    const official = toOfficialAgUiEvent(event);
    expect(String(official['content'])).toContain('[REDACTED]');
    expect(String(official['content'])).not.toContain('abcdefghijklmnop');
  });

  it('嵌套内部字段 approvalId/orgId/principal/traceId/cost/prompt 一律拒绝出站', () => {
    for (const forbidden of ['approvalId', 'orgId', 'principal', 'traceId', 'usage', 'cost', 'systemPrompt', 'prompt']) {
      const event = {
        type: 'RUN_FINISHED',
        threadId: 'thread-1',
        runId: 'run-1',
        outcome: { type: 'success', nested: { [forbidden]: 'leak' } },
      } as unknown as AgUiEvent;
      expect(() => toOfficialAgUiEvent(event)).toThrow(/forbidden/);
    }
  });

  it('SSE 帧格式为 id + data 双行，data 中无 content 别名', () => {
    const event = {
      type: 'TEXT_MESSAGE_CONTENT',
      messageId: 'message-1',
      delta: 'hello',
      content: 'hello',
    } as unknown as AgUiEvent;
    const frame = encodeSseFrame(event, 7);
    expect(frame.id).toBe(7);
    expect(JSON.parse(frame.data)).toEqual({
      type: 'TEXT_MESSAGE_CONTENT',
      messageId: 'message-1',
      delta: 'hello',
    });
    expect(serializeSseFrame(frame)).toBe(`id: 7\ndata: ${frame.data}\n\n`);
  });

  it('cursor 为 0 时保留 id；snapshot 帧只含用户可见 state', () => {
    const snapshot: C7Snapshot = {
      sessionId: 'sess-1',
      cursor: 0,
      canonicalSequence: -1,
      resyncRequired: false,
      state: {
        runStatus: 'idle',
        pendingInterrupts: [],
        subagents: [],
        artifacts: [],
        capabilities: { agui: true, streaming: true, toolCalls: true, thinkingEvents: false, resume: false },
      },
    };
    const frame = encodeStateSnapshotFrame(snapshot, 0);
    expect(frame.id).toBe(0);
    expect(serializeSseFrame(frame).startsWith('id: 0\ndata: ')).toBe(true);
    const parsed = JSON.parse(frame.data) as { type: string; snapshot: Record<string, unknown> };
    expect(parsed.type).toBe('STATE_SNAPSHOT');
    expect(parsed.snapshot['runStatus']).toBe('idle');
    expect(JSON.stringify(parsed)).not.toContain('orgId');
    expect(buildStateSnapshotEvent(snapshot).type).toBe('STATE_SNAPSHOT');
  });

  it('snapshot state shape 禁止内部键；官方事件类型集合受控', () => {
    const state: C7SessionState = {
      runStatus: 'running',
      activeRunId: 'run-1',
      pendingInterrupts: [],
      subagents: [],
      artifacts: [],
      capabilities: { agui: true, streaming: true, toolCalls: true, thinkingEvents: false, resume: false },
    };
    expect(() => assertSnapshotStateShape(state)).not.toThrow();
    expect(() => assertSnapshotStateShape({ ...state, orgId: 'org-1' } as unknown as C7SessionState)).toThrow(
      /forbidden/,
    );
    expect(isOfficialEventType('RUN_STARTED')).toBe(true);
    expect(isOfficialEventType('TEXT_MESSAGE_CONTENT')).toBe(true);
    expect(isOfficialEventType('RAW')).toBe(false);
    expect(isOfficialEventType('C7_INTERNAL')).toBe(false);
  });
});
