import { describe, expect, it } from 'vitest';
import { createBridgeStreamState, normalizeBridgeEvent } from './bridge-events.js';

describe('桥事件归一（DSH 原生 → EngineEvent）', () => {
  it('bridge.session / session → session.opened', () => {
    const state = createBridgeStreamState('s-1', 't-1');
    const opened = normalizeBridgeEvent({ type: 'bridge.session', sessionId: 's-1', cwd: '/root' }, state);
    expect(opened).toMatchObject({ type: 'session.opened', sessionId: 's-1' });
  });

  it('重复 session 事件只出站一条 opened，首条 id 不被第二条覆盖', () => {
    const state = createBridgeStreamState('s-1', 't-1');
    const first = normalizeBridgeEvent({ type: 'bridge.session', sessionId: 's-bridge', cwd: '/root' }, state);
    const second = normalizeBridgeEvent({ type: 'session', sessionId: 's-native', cwd: '/root' }, state);
    expect(first).toMatchObject({ type: 'session.opened', sessionId: 's-bridge', engineRef: 's-bridge' });
    expect(second).toBeNull();
    expect(state.openedEmitted).toBe(true);
  });

  it('status 为元信息不外显，但回填 usage 到状态', () => {
    const state = createBridgeStreamState('s-1', 't-1');
    const meta = normalizeBridgeEvent(
      { type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
      state,
    );
    expect(meta).toBeNull();
    expect(state.lastUsage).toEqual({ promptTokens: 10, completionTokens: 2, totalTokens: 12 });
  });

  it('thinking / text → stream.delta 并保留 kind', () => {
    const state = createBridgeStreamState('s-1', 't-1');
    const thinking = normalizeBridgeEvent({ type: 'thinking', text: '想一下' }, state);
    const text = normalizeBridgeEvent({ type: 'text', text: '答案' }, state);
    expect(thinking).toMatchObject({ type: 'stream.delta', kind: 'thinking', text: '想一下', index: 0 });
    expect(text).toMatchObject({ type: 'stream.delta', kind: 'text', text: '答案', index: 1 });
  });

  it('tool_call → tool.call（callId/tool/input 无损映射）', () => {
    const state = createBridgeStreamState('s-1', 't-1');
    const event = normalizeBridgeEvent(
      { type: 'tool_call', callId: 'call_1', tool: 'read', input: { file_path: '/tmp/a.txt' } },
      state,
    );
    expect(event).toMatchObject({
      type: 'tool.call',
      call: { toolCallId: 'call_1', name: 'read', arguments: { file_path: '/tmp/a.txt' } },
    });
  });

  it('tool_result completed → tool.result.ok=true，失败 → ok=false', () => {
    const state = createBridgeStreamState('s-1', 't-1');
    const ok = normalizeBridgeEvent({ type: 'tool_result', callId: 'call_1', status: 'completed', result: '<content>OK</content>' }, state);
    expect(ok).toMatchObject({ type: 'tool.result', result: { toolCallId: 'call_1', ok: true, content: '<content>OK</content>' } });
    const fail = normalizeBridgeEvent({ type: 'tool_result', callId: 'call_2', status: 'error', result: 'boom' }, state);
    expect(fail).toMatchObject({ type: 'tool.result', result: { toolCallId: 'call_2', ok: false, content: 'boom' } });
  });

  it('final → stream.done，回填 usage 并置 finished', () => {
    const state = createBridgeStreamState('s-1', 't-1');
    normalizeBridgeEvent({ type: 'status', phase: 'step_end', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }, state);
    const done = normalizeBridgeEvent({ type: 'final', text: '最终答案' }, state);
    expect(done).toMatchObject({ type: 'stream.done', text: '最终答案', finishReason: 'stop', usage: { totalTokens: 12 } });
    expect(state.finished).toBe(true);
  });

  it('带工具调用的 final 标记 finishReason=tool_calls', () => {
    const state = createBridgeStreamState('s-1', 't-1');
    normalizeBridgeEvent({ type: 'tool_call', callId: 'c1', tool: 'bash', input: {} }, state);
    const done = normalizeBridgeEvent({ type: 'final', text: 'done' }, state);
    expect(done).toMatchObject({ type: 'stream.done', finishReason: 'tool_calls' });
  });

  it('IMP-29：空 thinking / 空正文增量 → null，不外泄空 chunk', () => {
    const state = createBridgeStreamState('s-1', 't-1');
    expect(normalizeBridgeEvent({ type: 'thinking', text: '' }, state)).toBeNull();
    expect(normalizeBridgeEvent({ type: 'thinking', text: '   ' }, state)).toBeNull();
    expect(normalizeBridgeEvent({ type: 'text', text: '' }, state)).toBeNull();
    expect(normalizeBridgeEvent({ type: 'text', text: '\n  ' }, state)).toBeNull();
  });

  it('IMP-29：reason.kind 由原生原因派生 finishReason（cancelled/error/length），未知回落 stop/tool_calls', () => {
    const cancelled = createBridgeStreamState('s-1', 't-1');
    normalizeBridgeEvent({ type: 'status', phase: 'turn_end', reason: { kind: 'cancelled' } }, cancelled);
    expect(normalizeBridgeEvent({ type: 'final', text: 'x' }, cancelled)).toMatchObject({ finishReason: 'cancelled' });

    const errored = createBridgeStreamState('s-1', 't-1');
    normalizeBridgeEvent({ type: 'status', phase: 'turn_end', reason: { kind: 'error' } }, errored);
    expect(normalizeBridgeEvent({ type: 'final', text: 'x' }, errored)).toMatchObject({ finishReason: 'error' });

    const length = createBridgeStreamState('s-1', 't-1');
    normalizeBridgeEvent({ type: 'status', phase: 'turn_end', reason: { kind: 'length' } }, length);
    expect(normalizeBridgeEvent({ type: 'final', text: 'x' }, length)).toMatchObject({ finishReason: 'length' });

    const unknown = createBridgeStreamState('s-1', 't-1');
    normalizeBridgeEvent({ type: 'status', phase: 'turn_end', reason: { kind: 'weird' } }, unknown);
    expect(normalizeBridgeEvent({ type: 'final', text: 'x' }, unknown)).toMatchObject({ finishReason: 'stop' });
  });

  it('IMP-29：usage.cacheReadTokens 透传到 stream.done，不被有损映射丢弃', () => {
    const state = createBridgeStreamState('s-1', 't-1');
    normalizeBridgeEvent(
      { type: 'status', phase: 'step_end', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, cacheReadTokens: 4 } },
      state,
    );
    const done = normalizeBridgeEvent({ type: 'final', text: '答案' }, state);
    expect(done).toMatchObject({ usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12, cacheReadTokens: 4 } });
  });

  it('status.turn_end 的 reason.error 根因归一为 error 事件', () => {
    const state = createBridgeStreamState('s-1', 't-1');
    const event = normalizeBridgeEvent(
      { type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'error', error: { code: 'MISSING_CREDENTIAL', message: 'no api key' } } },
      state,
    );
    expect(event).toMatchObject({ type: 'error', code: 'MISSING_CREDENTIAL', message: 'no api key', retryable: false });
  });

  it('error 原生事件 → error EngineEvent', () => {
    const state = createBridgeStreamState('s-1', 't-1');
    const event = normalizeBridgeEvent({ type: 'error', code: 'MISSING_CREDENTIAL', message: 'no api key' }, state);
    expect(event).toMatchObject({ type: 'error', code: 'MISSING_CREDENTIAL', message: 'no api key', retryable: false });
  });

  it('未知事件 / 空行 → null，不阻断流', () => {
    const state = createBridgeStreamState('s-1', 't-1');
    expect(normalizeBridgeEvent({ type: 'heartbeat' }, state)).toBeNull();
    expect(normalizeBridgeEvent(null, state)).toBeNull();
    expect(normalizeBridgeEvent('raw', state)).toBeNull();
  });
});
