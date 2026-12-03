import { describe, expect, it } from 'vitest';
import { EngineError } from './errors.js';
import { MockEngineAdapter } from './mock-adapter.js';
import type { EngineEvent } from './types.js';

async function collect(iterable: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  for await (const e of iterable) events.push(e);
  return events;
}

describe('MockEngineAdapter（五类原语）', () => {
  it('session.open 生成不透明句柄并进入 ready', async () => {
    const adapter = new MockEngineAdapter();
    const handle = await adapter.openSession({ userId: 'u1', projectId: 'p1' });
    expect(handle.sessionId).toBe('mock-1');
    expect(handle.engineRef).toContain('mock://');
    expect(handle.status).toBe('ready');
    expect(handle.userId).toBe('u1');
  });

  it('session.open 缺少 userId 时报协议错误', async () => {
    const adapter = new MockEngineAdapter();
    await expect(adapter.openSession({ userId: '' })).rejects.toBeInstanceOf(EngineError);
  });

  it('主体三元组原样进入句柄（语义=所有者，不是调用者）', async () => {
    const adapter = new MockEngineAdapter();
    const handle = await adapter.openSession({
      userId: 'u1',
      principalType: 'agent',
      principalId: 'agent-7',
      executorId: 'exec-3',
    });
    expect(handle.principalType).toBe('agent');
    expect(handle.principalId).toBe('agent-7');
    expect(handle.executorId).toBe('exec-3');
  });

  it('principalType 给出但 principalId 为空时抛 PROTOCOL_ERROR', async () => {
    const adapter = new MockEngineAdapter();
    await expect(
      adapter.openSession({ userId: 'u1', principalType: 'user', principalId: '' }),
    ).rejects.toMatchObject({ code: 'PROTOCOL_ERROR', retryable: false });
  });

  it('未提供三元组时句柄不带主体字段（有就带、没有就不带）', async () => {
    const adapter = new MockEngineAdapter();
    const handle = await adapter.openSession({ userId: 'u1' });
    expect(handle.principalType).toBeUndefined();
    expect(handle.principalId).toBeUndefined();
    expect(handle.executorId).toBeUndefined();
  });

  it('stream 产出 delta 序列并以 stream.done 收尾', async () => {
    const adapter = new MockEngineAdapter({ withToolCall: false, tokens: ['a', 'b', 'c'] });
    const handle = await adapter.openSession({ userId: 'u1' });
    const events = await collect(adapter.streamTurn(handle, { messages: [{ role: 'user', content: 'hi' }] }));

    expect(events.map((e) => e.type)).toEqual([
      'session.opened',
      'stream.delta',
      'stream.delta',
      'stream.delta',
      'stream.done',
    ]);
    const done = events.at(-1);
    expect(done?.type).toBe('stream.done');
    if (done?.type === 'stream.done') {
      expect(done.text).toBe('abc');
      expect(done.finishReason).toBe('stop');
    }
  });

  it('tool-call 原语：先 call 后 result', async () => {
    const adapter = new MockEngineAdapter({ tokens: ['x'], withToolCall: true, toolName: 'file.read' });
    const handle = await adapter.openSession({ userId: 'u1' });
    const events = await collect(adapter.streamTurn(handle, { messages: [{ role: 'user', content: 'read' }] }));
    const types = events.map((e) => e.type);
    expect(types).toContain('tool.call');
    expect(types.indexOf('tool.call')).toBeLessThan(types.indexOf('tool.result'));

    const call = events.find((e) => e.type === 'tool.call');
    if (call?.type === 'tool.call') {
      expect(call.call.name).toBe('file.read');
      expect(call.call.arguments).toEqual({ path: '/tmp/mock.txt' });
    }
  });

  it('外部 signal abort → 抛 CLIENT_ABORTED，不再产出后续 token', async () => {
    const adapter = new MockEngineAdapter({ delayMs: 5, tokens: ['a', 'b', 'c'] });
    const handle = await adapter.openSession({ userId: 'u1' });
    const ac = new AbortController();

    const iter = adapter.streamTurn(handle, { messages: [] }, ac.signal);
    const first = await iter.next();
    expect(first.value?.type).toBe('session.opened');

    ac.abort();
    await expect(iter.next()).rejects.toMatchObject({ code: 'CLIENT_ABORTED', retryable: false });
  });

  it('session.close 后 stream 抛 SESSION_CLOSED', async () => {
    const adapter = new MockEngineAdapter();
    const handle = await adapter.openSession({ userId: 'u1' });
    await adapter.closeSession(handle);
    await expect(collect(adapter.streamTurn(handle, { messages: [] }))).rejects.toMatchObject({
      code: 'SESSION_CLOSED',
    });
  });
});
