import { afterEach, describe, expect, it } from 'vitest';
import { type EngineEvent, type SessionHandle } from '@dsh/shared';
import { DshBridgeAdapter } from './dsh-bridge.adapter.js';
import type { EngineResolver } from './resolver.js';
import { startFakeBridge, type FakeBridge } from './test-helpers/fake-bridge.js';

const PATHS = {
  openSession: '/v1/sessions',
  stream: '/v1/sessions/:id/turns',
  closeSession: '/v1/sessions/:id',
};

async function collect(iterable: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

function makeAdapter(bridge: FakeBridge, idleTimeoutMs = 100): DshBridgeAdapter {
  return new DshBridgeAdapter(
    { baseUrl: bridge.url, timeoutMs: 2000, idleTimeoutMs, paths: PATHS },
    undefined,
  );
}

interface BusyCall {
  sessionId: string;
  busy: boolean;
}

function makeStubResolver(engineUrl: string, calls: BusyCall[], markBusyImpl?: (sid: string, busy: boolean) => Promise<void>): EngineResolver {
  return {
    kind: 'scheduler',
    async resolve() {
      return { engineUrl };
    },
    async release() {},
    async markBusy(sessionId: string, busy: boolean) {
      calls.push({ sessionId, busy });
      await markBusyImpl?.(sessionId, busy);
    },
  };
}

const bridges: FakeBridge[] = [];

async function start(mode: Parameters<typeof startFakeBridge>[0]): Promise<FakeBridge> {
  const bridge = await startFakeBridge(mode);
  bridges.push(bridge);
  return bridge;
}

afterEach(async () => {
  while (bridges.length) {
    const bridge = bridges.pop();
    await bridge?.close();
  }
});

describe('DshBridgeAdapter（fake 桥，不联网）', () => {
  it('正常流：thinking/text/final 全覆盖并回填 usage', async () => {
    const bridge = await start('normal');
    const adapter = makeAdapter(bridge);
    const handle = await adapter.openSession({ userId: 'u-1', model: 'dsh-default' });

    const events = await collect(adapter.streamTurn(handle, { messages: [{ role: 'user', content: '你好' }] }));
    const types = events.map((e) => e.type);

    expect(types).toContain('session.opened');
    expect(types).toContain('stream.delta');
    expect(types).toContain('stream.done');

    const thinking = events.find((e) => e.type === 'stream.delta' && e.kind === 'thinking');
    const text = events.find((e) => e.type === 'stream.delta' && e.kind === 'text');
    expect(thinking).toMatchObject({ text: '用户想打个招呼，我来读一下上下文。' });
    expect(text).toMatchObject({ text: '你好' });

    const done = events.at(-1);
    expect(done).toMatchObject({ type: 'stream.done', text: '你好', usage: { totalTokens: 12 } });

    await adapter.closeSession(handle);
    expect(bridge.requests[0]?.method).toBe('POST');
    expect(bridge.requests[0]?.path).toBe('/v1/sessions');
  });

  it('工具调用：tool_call/tool_result 两种事件无损透传', async () => {
    const bridge = await start('tools');
    const adapter = makeAdapter(bridge);
    const handle = await adapter.openSession({ userId: 'u-1' });

    const events = await collect(adapter.streamTurn(handle, { messages: [{ role: 'user', content: '读文件' }] }));
    const call = events.find((e) => e.type === 'tool.call');
    const result = events.find((e) => e.type === 'tool.result');

    expect(call).toMatchObject({
      type: 'tool.call',
      call: { toolCallId: 'call_6iwu', name: 'read', arguments: { file_path: '/tmp/a.txt' } },
    });
    expect(result).toMatchObject({
      type: 'tool.result',
      result: { toolCallId: 'call_6iwu', ok: true, content: '<content>PHASE0-HEADLESS-OK</content>' },
    });
  });

  it('续接：指定 sessionId 打开桥会话，turn 落到该 session 路径', async () => {
    const bridge = await start('resume');
    const adapter = makeAdapter(bridge);
    const handle = await adapter.openSession({ userId: 'u-1', sessionId: 's-resume' });

    expect(handle.sessionId).toBe('s-resume');
    const openBody = bridge.requests.find((r) => r.path === '/v1/sessions')?.body as { sessionId?: string };
    expect(openBody.sessionId).toBe('s-resume');

    await collect(adapter.streamTurn(handle, { messages: [{ role: 'user', content: '继续' }] }));
    const turnReq = bridge.requests.find((r) => r.path.endsWith('/turns'));
    expect(turnReq?.path).toBe('/v1/sessions/s-resume/turns');
  });

  it('新建会话：open body 不带 sessionId（由桥生成），续接才透传已知 id', async () => {
    const bridge = await start('normal');
    const adapter = makeAdapter(bridge);
    const handle = await adapter.openSession({ userId: 'u-1' });

    const openBody = bridge.requests.find((r) => r.path === '/v1/sessions')?.body as Record<string, unknown>;
    expect(openBody).not.toHaveProperty('sessionId');
    expect(handle.sessionId).toBeTruthy();
  });

  it('空闲超时：桥挂起无事件 → STREAM_TIMEOUT（retryable）', async () => {
    const bridge = await start('timeout');
    const adapter = makeAdapter(bridge, 80);
    const handle = await adapter.openSession({ userId: 'u-1' });

    await expect(collect(adapter.streamTurn(handle, { messages: [{ role: 'user', content: 'hi' }] }))).rejects.toMatchObject({
      code: 'STREAM_TIMEOUT',
      retryable: true,
    });
  });

  it('异常退出：连接关闭但无 final → 兜底 error 事件', async () => {
    const bridge = await start('abnormal');
    const adapter = makeAdapter(bridge);
    const handle = await adapter.openSession({ userId: 'u-1' });

    const events = await collect(adapter.streamTurn(handle, { messages: [{ role: 'user', content: 'hi' }] }));
    const last = events.at(-1);
    expect(last).toMatchObject({ type: 'error', code: 'ENGINE_UNAVAILABLE', retryable: true });
    // 此前已产出的文本不丢失
    expect(events.some((e) => e.type === 'stream.delta' && e.text === '写到一半')).toBe(true);
  });

  it('断流/协议错误：非法 NDJSON 行 → PROTOCOL_ERROR', async () => {
    const bridge = await start('broken');
    const adapter = makeAdapter(bridge);
    const handle = await adapter.openSession({ userId: 'u-1' });

    await expect(collect(adapter.streamTurn(handle, { messages: [{ role: 'user', content: 'hi' }] }))).rejects.toMatchObject({
      code: 'PROTOCOL_ERROR',
    });
  });

  it('close 幂等：重复关闭不抛错，DELETE 只发一次', async () => {
    const bridge = await start('normal');
    const adapter = makeAdapter(bridge);
    const handle: SessionHandle = await adapter.openSession({ userId: 'u-1' });

    await adapter.closeSession(handle);
    await expect(adapter.closeSession(handle)).resolves.toBeUndefined();
    const deletes = bridge.requests.filter((r) => r.method === 'DELETE');
    expect(deletes).toHaveLength(1);
  });

  it('桥不可达时抛 ENGINE_UNAVAILABLE（retryable）', async () => {
    const adapter = new DshBridgeAdapter(
      { baseUrl: 'http://127.0.0.1:1', timeoutMs: 500, idleTimeoutMs: 100, paths: PATHS },
      undefined,
    );
    await expect(adapter.openSession({ userId: 'u-1' })).rejects.toMatchObject({
      code: 'ENGINE_UNAVAILABLE',
      retryable: true,
    });
  });

  it('忙锁：turn 开始 busy=true、正常结束 busy=false，句柄 sessionId 透传', async () => {
    const bridge = await start('normal');
    const calls: BusyCall[] = [];
    const resolver = makeStubResolver(bridge.url, calls);
    const adapter = new DshBridgeAdapter(
      { baseUrl: bridge.url, timeoutMs: 2000, idleTimeoutMs: 100, paths: PATHS },
      resolver,
    );
    const handle = await adapter.openSession({ userId: 'u-1' });

    await collect(adapter.streamTurn(handle, { messages: [{ role: 'user', content: '你好' }] }));

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ sessionId: handle.sessionId, busy: true });
    expect(calls[1]).toMatchObject({ sessionId: handle.sessionId, busy: false });
  });

  it('忙锁回调失败降级：不阻断正文流，正常事件与 done 仍出站', async () => {
    const bridge = await start('normal');
    const calls: BusyCall[] = [];
    const resolver = makeStubResolver(bridge.url, calls, async () => {
      throw new Error('busy endpoint down');
    });
    const adapter = new DshBridgeAdapter(
      { baseUrl: bridge.url, timeoutMs: 2000, idleTimeoutMs: 100, paths: PATHS },
      resolver,
    );
    const handle = await adapter.openSession({ userId: 'u-1' });

    const events = await collect(adapter.streamTurn(handle, { messages: [{ role: 'user', content: '你好' }] }));
    expect(events.some((e) => e.type === 'stream.done')).toBe(true);
    // 降级：两次忙锁调用都尝试过，但异常不外抛打断流
    expect(calls).toHaveLength(2);
  });

  it('忙锁：turn 阶段桥断连（fetch 失败）也在 finally 释放 busy=false，不泄漏忙锁', async () => {
    const bridge = await start('normal');
    const calls: BusyCall[] = [];
    const resolver = makeStubResolver(bridge.url, calls);
    const adapter = new DshBridgeAdapter(
      { baseUrl: bridge.url, timeoutMs: 500, idleTimeoutMs: 100, paths: PATHS },
      resolver,
    );
    const handle = await adapter.openSession({ userId: 'u-1' });
    bridges.splice(bridges.indexOf(bridge), 1);
    await bridge.close(); // 会话已登记，但 turn 请求时桥不可达

    await expect(collect(adapter.streamTurn(handle, { messages: [{ role: 'user', content: '你好' }] })))
      .rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ sessionId: handle.sessionId, busy: true });
    expect(calls[1]).toMatchObject({ sessionId: handle.sessionId, busy: false });
  });
});
