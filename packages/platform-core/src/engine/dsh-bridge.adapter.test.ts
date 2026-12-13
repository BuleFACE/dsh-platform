import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { createServer, type Server } from 'node:http';
import { type EngineEvent, type SessionHandle } from '@dsh/shared';
import { DshBridgeAdapter } from './dsh-bridge.adapter.js';
import type { EngineResolver } from './resolver.js';
import { startFakeBridge, type BridgeRequest, type FakeBridge } from './test-helpers/fake-bridge.js';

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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function makeAdapter(bridge: FakeBridge, idleTimeoutMs = 100): DshBridgeAdapter {
  return new DshBridgeAdapter(
    { baseUrl: bridge.url, timeoutMs: 2000, idleTimeoutMs, workspaceRoot: '/workspace', paths: PATHS },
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

interface ScriptedBridge {
  url: string;
  requests: BridgeRequest[];
  close: () => Promise<void>;
}

const scripted: Array<{ close: () => Promise<void> }> = [];

function startScripted(
  handler: (req: BridgeRequest) => { status: number; body?: unknown },
): Promise<ScriptedBridge> {
  const requests: BridgeRequest[] = [];
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      let body: unknown;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      const entry: BridgeRequest = { method: req.method ?? 'GET', path: req.url ?? '', body, headers: req.headers };
      requests.push(entry);
      const out = handler(entry);
      res.writeHead(out.status, { 'content-type': 'application/json' });
      res.end(out.body === undefined ? '' : JSON.stringify(out.body));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      const bridge: ScriptedBridge = {
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((done) => server.close(() => done())),
      };
      scripted.push(bridge);
      resolve(bridge);
    });
  });
}

afterEach(async () => {
  while (bridges.length) {
    const bridge = bridges.pop();
    await bridge?.close();
  }
  while (scripted.length) {
    const bridge = scripted.pop();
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

  it('续接：resume=true 且指定 sessionId 才向桥透传，turn 落到该 session 路径', async () => {
    const bridge = await start('resume');
    const adapter = makeAdapter(bridge);
    const handle = await adapter.openSession({ userId: 'u-1', sessionId: 's-resume', resume: true });

    expect(handle.sessionId).toBe('s-resume');
    const openBody = bridge.requests.find((r) => r.path === '/v1/sessions')?.body as { sessionId?: string };
    expect(openBody.sessionId).toBe('s-resume');

    await collect(adapter.streamTurn(handle, { messages: [{ role: 'user', content: '继续' }] }));
    const turnReq = bridge.requests.find((r) => r.path.endsWith('/turns'));
    expect(turnReq?.path).toBe('/v1/sessions/s-resume/turns');
  });

  it('新建会话：open body 带平台 sid 作事件键但无 resume（引擎侧新建，由桥回填 dshSid）', async () => {
    const bridge = await start('normal');
    const adapter = makeAdapter(bridge);
    const handle = await adapter.openSession({ userId: 'u-1' });

    const openBody = bridge.requests.find((r) => r.path === '/v1/sessions')?.body as Record<string, unknown>;
    expect(openBody.sessionId).toBe(handle.sessionId);
    expect(openBody).not.toHaveProperty('resume');
    expect(handle.sessionId).toBeTruthy();
  });

  it('24 批：显式平台 sid 但无 resume（门户 chat-* 场景）→ open body 带 sid 无 resume，映射恒等', async () => {
    const bridge = await start('normal');
    const adapter = makeAdapter(bridge);
    const handle = await adapter.openSession({ userId: 'u-1', sessionId: 'chat-24b-0001' });

    const openBody = bridge.requests.find((r) => r.path === '/v1/sessions')?.body as Record<string, unknown>;
    expect(openBody.sessionId).toBe('chat-24b-0001');
    expect(openBody).not.toHaveProperty('resume');
    // 平台 sid 仍是 NATS/C7/cwd 键；桥回显同 sid，registry 映射恒等
    expect(handle.sessionId).toBe('chat-24b-0001');
    expect(adapter.lookupBridgeSessionId('chat-24b-0001')).toBe('chat-24b-0001');
    expect(handle.engineRef.endsWith('#chat-24b-0001')).toBe(true);
  });

  it('DP-2 防御纵深（序6-②）：续接态 sessionId 含点号（非单 token）在 mint 处即拒，早于桥与 PG', async () => {
    const bridge = await start('normal');
    const adapter = makeAdapter(bridge);
    // 含点号的 sessionId 会污染 NATS subject（dsh.session.<sessionId>）并绕过单 token 约束，
    // 必须在 openSession 生成/续接处即拦截，且不得触达桥（无 open 请求发出）。
    await expect(
      adapter.openSession({ userId: 'u-1', sessionId: 'tenant.session.1' }),
    ).rejects.toMatchObject({ code: 'PROTOCOL_ERROR', retryable: false });
    expect(bridge.requests.find((r) => r.path === '/v1/sessions')).toBeUndefined();
  });

  it('DP-2 防御纵深（序6-②）：通配符 sessionId 同样在 mint 处即拒，不触达桥', async () => {
    const bridge = await start('normal');
    const adapter = makeAdapter(bridge);
    await expect(
      adapter.openSession({ userId: 'u-1', sessionId: 'bad*subject' }),
    ).rejects.toMatchObject({ code: 'PROTOCOL_ERROR', retryable: false });
    expect(bridge.requests.find((r) => r.path === '/v1/sessions')).toBeUndefined();
  });

  it('openSession 固定透传 cwd = <workspaceRoot>/<sessionId>，忽略 metadata.cwd', async () => {
    const bridge = await start('normal');
    const adapter = new DshBridgeAdapter(
      { baseUrl: bridge.url, timeoutMs: 2000, idleTimeoutMs: 100, workspaceRoot: '/workspace', paths: PATHS },
      undefined,
    );
    const handle = await adapter.openSession({
      userId: 'u-1',
      metadata: { cwd: '/tmp/should-be-ignored' },
    });
    const openBody = bridge.requests.find((r) => r.path === '/v1/sessions')?.body as Record<string, unknown>;
    expect(openBody.cwd).toBe(`/workspace/${handle.sessionId}`);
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

  it('外部 signal abort → CLIENT_ABORTED（retryable=false），finally 释放 busy=false', async () => {
    const bridge = await start('timeout');
    const calls: BusyCall[] = [];
    const resolver = makeStubResolver(bridge.url, calls);
    const adapter = new DshBridgeAdapter(
      { baseUrl: bridge.url, timeoutMs: 2000, idleTimeoutMs: 1000, workspaceRoot: '/workspace', paths: PATHS },
      resolver,
    );
    const handle = await adapter.openSession({ userId: 'u-1' });
    const ac = new AbortController();

    const pending = collect(adapter.streamTurn(handle, { messages: [{ role: 'user', content: 'hi' }] }, ac.signal));
    await sleep(20);
    ac.abort();

    await expect(pending).rejects.toMatchObject({ code: 'CLIENT_ABORTED', retryable: false });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ sessionId: handle.sessionId, busy: true });
    expect(calls[1]).toMatchObject({ sessionId: handle.sessionId, busy: false });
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

  it('closeSession DELETE 路径注入真实 bridgeSessionId，不残留 :id 占位符', async () => {
    // 24b：open 体现在恒带平台 sid，fake 桥会回显同 id；为继续验证「桥侧 id≠平台 id 时按桥 id 注入」，
    // 改用 scripted 桥返回独立 id。
    const bridge = await startScripted((req) =>
      req.method === 'POST' && req.path === '/v1/sessions'
        ? { status: 200, body: { sessionId: 's-bridge-gen', cwd: '/root' } }
        : { status: 200, body: { ok: true } },
    );
    const adapter = new DshBridgeAdapter(
      { baseUrl: bridge.url, timeoutMs: 500, idleTimeoutMs: 100, workspaceRoot: '/workspace', paths: PATHS },
      undefined,
    );
    const handle = await adapter.openSession({ userId: 'u-1' });

    await adapter.closeSession(handle);

    const deletes = bridge.requests.filter((r) => r.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    // 真实桥会话 id 已落到路径，占位符 :id 不得残留
    expect(deletes[0]?.path).toBe('/v1/sessions/s-bridge-gen');
    expect(deletes[0]?.path).not.toContain(':id');
    expect(handle.engineRef).toBe(`${bridge.url}#s-bridge-gen`);
  });

  it('桥返回 404：closeSession 按幂等放行，不上抛、不记失败', async () => {
    const bridge = await startScripted((req) => {
      if (req.method === 'POST') return { status: 200, body: { sessionId: 's-404', cwd: '/root' } };
      return { status: 404, body: { error: { code: 'NOT_FOUND', message: '桥会话不存在' } } };
    });
    const adapter = new DshBridgeAdapter(
      { baseUrl: bridge.url, timeoutMs: 500, idleTimeoutMs: 100, workspaceRoot: '/workspace', paths: PATHS },
      undefined,
    );
    const handle = await adapter.openSession({ userId: 'u-1' });

    await expect(adapter.closeSession(handle)).resolves.toBeUndefined();
    const deletes = bridge.requests.filter((r) => r.method === 'DELETE');
    expect(deletes[0]?.path).toBe('/v1/sessions/s-404');
  });

  it('桥返回 500 → 上抛 ENGINE_UNAVAILABLE；4xx → 上抛 PROTOCOL_ERROR（不归 ENGINE_UNAVAILABLE）', async () => {
    const server500 = await startScripted((req) =>
      req.method === 'POST'
        ? { status: 200, body: { sessionId: 's-500', cwd: '/root' } }
        : { status: 500, body: { error: { code: 'INTERNAL', message: 'boom' } } },
    );
    const adapter500 = new DshBridgeAdapter(
      { baseUrl: server500.url, timeoutMs: 500, idleTimeoutMs: 100, workspaceRoot: '/workspace', paths: PATHS },
      undefined,
    );
    const handle500 = await adapter500.openSession({ userId: 'u-1' });
    await expect(adapter500.closeSession(handle500)).rejects.toMatchObject({
      code: 'ENGINE_UNAVAILABLE',
      retryable: true,
    });

    const server400 = await startScripted((req) =>
      req.method === 'POST'
        ? { status: 200, body: { sessionId: 's-400', cwd: '/root' } }
        : { status: 400, body: { error: { code: 'BAD_REQUEST', message: 'bad' } } },
    );
    const adapter400 = new DshBridgeAdapter(
      { baseUrl: server400.url, timeoutMs: 500, idleTimeoutMs: 100, workspaceRoot: '/workspace', paths: PATHS },
      undefined,
    );
    const handle400 = await adapter400.openSession({ userId: 'u-1' });
    await expect(adapter400.closeSession(handle400)).rejects.toMatchObject({
      code: 'PROTOCOL_ERROR',
      retryable: false,
    });
  });

  it('BLK-10：resolve 成功但桥 open 非 2xx → best-effort release 恰好一次，原错误不被 release 失败覆盖，registry 回基线', async () => {
    let resolveCalls = 0;
    let releaseCalls = 0;
    const resolver: EngineResolver = {
      kind: 'scheduler',
      async resolve() {
        resolveCalls += 1;
        return { engineUrl: bridge500.url };
      },
      async release() {
        releaseCalls += 1;
        throw new Error('release endpoint down'); // release 失败不得覆盖原始 open 错误
      },
      async markBusy() {},
    };
    const bridge500 = await startScripted(() => ({
      status: 500,
      body: { error: { code: 'INTERNAL', message: 'boom' } },
    }));
    const adapter = new DshBridgeAdapter(
      { baseUrl: bridge500.url, timeoutMs: 500, idleTimeoutMs: 100, workspaceRoot: '/workspace', paths: PATHS },
      resolver,
    );

    await expect(adapter.openSession({ userId: 'u-1' })).rejects.toMatchObject({
      code: 'ENGINE_UNAVAILABLE',
      retryable: true,
    });
    expect(resolveCalls).toBe(1);
    expect(releaseCalls).toBe(1); // release 恰好一次

    // registry 失败路径未登记：关闭失败句柄幂等空操作，不再二次 release
    const failedHandle: SessionHandle = {
      sessionId: 's-rolled-back',
      engineRef: 'mock://x',
      userId: 'u-1',
      status: 'ready',
      createdAt: new Date().toISOString(),
    };
    await adapter.closeSession(failedHandle);
    expect(releaseCalls).toBe(1);
  });

  it('桥不可达时抛 ENGINE_UNAVAILABLE（retryable）', async () => {
    const adapter = new DshBridgeAdapter(
      { baseUrl: 'http://127.0.0.1:1', timeoutMs: 500, idleTimeoutMs: 100, workspaceRoot: '/workspace', paths: PATHS },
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
      { baseUrl: bridge.url, timeoutMs: 2000, idleTimeoutMs: 100, workspaceRoot: '/workspace', paths: PATHS },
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
      { baseUrl: bridge.url, timeoutMs: 2000, idleTimeoutMs: 100, workspaceRoot: '/workspace', paths: PATHS },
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
      { baseUrl: bridge.url, timeoutMs: 500, idleTimeoutMs: 100, workspaceRoot: '/workspace', paths: PATHS },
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

  // ---- CR-003：close 路径 release 必执行、恰好一次、失败不静默 ----

  it('CR-003：桥 DELETE 500 → release 仍恰好调用一次，原始 close 错误保留，释放失败落 error 日志', async () => {
    let releaseCalls = 0;
    const resolver: EngineResolver = {
      kind: 'scheduler',
      async resolve() {
        return { engineUrl: bridge500.url };
      },
      async release() {
        releaseCalls += 1;
        throw new Error('release endpoint down'); // release 失败不得覆盖原始 close 错误
      },
      async markBusy() {},
    };
    const bridge500 = await startScripted((req) =>
      req.method === 'POST'
        ? { status: 200, body: { sessionId: 's-500rel', cwd: '/root' } }
        : { status: 500, body: { error: { code: 'INTERNAL', message: 'boom' } } },
    );
    const adapter = new DshBridgeAdapter(
      { baseUrl: bridge500.url, timeoutMs: 500, idleTimeoutMs: 100, workspaceRoot: '/workspace', paths: PATHS },
      resolver,
    );
    const handle = await adapter.openSession({ userId: 'u-1' });

    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await expect(adapter.closeSession(handle)).rejects.toMatchObject({
      code: 'ENGINE_UNAVAILABLE',
      retryable: true,
    });
    expect(releaseCalls).toBe(1); // 桥 DELETE 抛错后 release 仍执行，且恰好一次
    expect(errorSpy).toHaveBeenCalled(); // 释放失败落日志，不许静默
    errorSpy.mockRestore();
  });

  it('CR-003：close 成功路径 release 恰好一次；幂等二次关闭不再二次 release', async () => {
    let releaseCalls = 0;
    const resolver: EngineResolver = {
      kind: 'scheduler',
      async resolve() {
        return { engineUrl: bridge.url };
      },
      async release() {
        releaseCalls += 1;
      },
      async markBusy() {},
    };
    const bridge = await start('normal');
    const adapter = new DshBridgeAdapter(
      { baseUrl: bridge.url, timeoutMs: 2000, idleTimeoutMs: 100, workspaceRoot: '/workspace', paths: PATHS },
      resolver,
    );
    const handle = await adapter.openSession({ userId: 'u-1' });

    await adapter.closeSession(handle);
    expect(releaseCalls).toBe(1);

    await expect(adapter.closeSession(handle)).resolves.toBeUndefined();
    expect(releaseCalls).toBe(1); // 幂等：registry 已摘除，不二次释放
  });

  // ---- CR-012：平台绑定记录下推桥 + per-turn patch 随 turn 请求下传 ----

  it('CR-012：bindSession → POST /v1/sessions/{sid}/bind，带内部令牌，请求体字段齐全', async () => {
    const bridge = await startScripted((req) => {
      if (req.method === 'POST' && req.path === '/v1/sessions') {
        return { status: 200, body: { sessionId: 's-bind', cwd: '/root' } };
      }
      if (req.method === 'POST' && req.path.endsWith('/bind')) {
        return {
          status: 200,
          body: { sessionId: 's-bind', principal: 'u1', patchGeneration: 1, boundAt: new Date().toISOString(), plugins: [] },
        };
      }
      return { status: 404, body: { error: { code: 'NOT_FOUND', message: 'fake 404' } } };
    });
    const adapter = new DshBridgeAdapter(
      {
        baseUrl: bridge.url,
        timeoutMs: 500,
        idleTimeoutMs: 100,
        workspaceRoot: '/workspace',
        paths: PATHS,
        internalToken: 'probe-token-123',
      },
      undefined,
    );
    const handle = await adapter.openSession({ userId: 'u-1' });

    const entries = [
      {
        pluginId: 'p-dsh',
        fragment: {
          pluginId: 'p-dsh',
          fragment: {
            endpoint: 'mcp-hub',
            tokenRef: 'mcp:hub:weknora-key',
            allowedTools: ['search', 'read'],
            lazy: true,
            timeout: 5000,
            nonce: 'abc123nonce',
            expiresAt: Date.now() + 60_000,
            principal: 'u1',
          },
          signature: 'sig-1',
        },
        token: 'dt-xxxx.plaintext',
        requestedTools: ['search'],
      },
    ];
    await adapter.bindSession!(handle, 'u1', entries);

    const bindReq = bridge.requests.find((r) => r.path.endsWith('/bind'));
    expect(bindReq?.method).toBe('POST');
    expect(bindReq?.path).toBe('/v1/sessions/s-bind/bind');
    expect(bindReq?.headers['x-internal-token']).toBe('probe-token-123');

    const body = bindReq?.body as { principal: string; entries: Array<Record<string, unknown>> };
    expect(body.principal).toBe('u1');
    expect(body.entries).toHaveLength(1);
    const entry = body.entries[0]!;
    expect(entry.pluginId).toBe('p-dsh');
    expect(entry.token).toBe('dt-xxxx.plaintext');
    expect(entry.requestedTools).toEqual(['search']);
    expect(entry.fragment).toMatchObject({
      signature: 'sig-1',
      fragment: { endpoint: 'mcp-hub', tokenRef: 'mcp:hub:weknora-key', principal: 'u1' },
    });
  });

  it('CR-012：turn 请求体携带平台合成 patch YAML；无 patch 时不带该字段', async () => {
    const bridge = await start('normal');
    const adapter = makeAdapter(bridge);
    const handle = await adapter.openSession({ userId: 'u-1' });

    const patchYaml = '# dsh per-turn patch · session=s-bind\n- id: mcp-p-dsh\n';
    await collect(
      adapter.streamTurn(handle, { messages: [{ role: 'user', content: 'hi' }], patch: patchYaml }),
    );
    const turnReq = bridge.requests.find((r) => r.path.endsWith('/turns'));
    expect(turnReq?.body).toMatchObject({ input: 'hi', patch: patchYaml });

    const second = await start('normal');
    const adapter2 = makeAdapter(second);
    const handle2 = await adapter2.openSession({ userId: 'u-1' });
    await collect(adapter2.streamTurn(handle2, { messages: [{ role: 'user', content: 'hi' }] }));
    const turnReq2 = second.requests.find((r) => r.path.endsWith('/turns'));
    expect(turnReq2?.body as Record<string, unknown>).not.toHaveProperty('patch');
  });
});

describe('DshBridgeAdapter 归档别名解析（缺口 A）', () => {
  it('openSession 后 lookupBridgeSessionId 回查平台 sid 对应的桥会话 id；未知 sid 返回 undefined', async () => {
    const bridge = await start('normal');
    const adapter = makeAdapter(bridge);
    const handle = await adapter.openSession({ userId: 'u-1' });

    expect(adapter.lookupBridgeSessionId(handle.sessionId)).toBe(handle.engineRef.split('#')[1]);
    expect(adapter.lookupBridgeSessionId('no-such-sid')).toBeUndefined();
  });
});

describe('DshBridgeAdapter 预设下推透传（20 批：dormant 缺省不传）', () => {
  function scriptedOpen(): Promise<ScriptedBridge> {
    return startScripted((req) =>
      req.path === '/v1/sessions' ? { status: 200, body: { sessionId: 's-from-bridge' } } : { status: 404 },
    );
  }

  function adapterFor(
    bridge: ScriptedBridge,
    over: { agentPresetDefault?: string } = {},
  ): DshBridgeAdapter {
    return new DshBridgeAdapter(
      {
        baseUrl: bridge.url,
        timeoutMs: 2000,
        idleTimeoutMs: 100,
        workspaceRoot: '/workspace',
        paths: PATHS,
        ...over,
      },
      undefined,
    );
  }

  it('dormant：未配置默认且无 metadata 时，open body 不含 agentPreset 键（既有契约逐字不变）', async () => {
    const bridge = await scriptedOpen();
    await adapterFor(bridge).openSession({ userId: 'u-1' });

    const body = bridge.requests[0]?.body as Record<string, unknown>;
    expect(body).not.toHaveProperty('agentPreset');
    expect(String(body.cwd)).toMatch(/^\/workspace\/s-/);
  });

  it('部署级 agentPresetDefault 非空时随 open 下推给桥', async () => {
    const bridge = await scriptedOpen();
    await adapterFor(bridge, { agentPresetDefault: 'standard' }).openSession({ userId: 'u-1' });

    expect(bridge.requests[0]?.body).toMatchObject({ agentPreset: 'standard' });
  });

  it('会话级 metadata.agentPreset 优先于部署级默认', async () => {
    const bridge = await scriptedOpen();
    await adapterFor(bridge, { agentPresetDefault: 'standard' }).openSession({
      userId: 'u-1',
      metadata: { agentPreset: 'coding' },
    });

    expect(bridge.requests[0]?.body).toMatchObject({ agentPreset: 'coding' });
  });

  it('空白值（空串/纯空格）一律不下推，保持 dormant 语义', async () => {
    const bridge = await scriptedOpen();
    await adapterFor(bridge, { agentPresetDefault: '   ' }).openSession({
      userId: 'u-1',
      metadata: { agentPreset: '' },
    });

    expect(bridge.requests[0]?.body as Record<string, unknown>).not.toHaveProperty('agentPreset');
  });
});

describe('B29-I08 主体三元组：只落绑定，不下推桥', () => {
  function scriptedOpen(): Promise<ScriptedBridge> {
    return startScripted((req) =>
      req.path === '/v1/sessions' ? { status: 200, body: { sessionId: 's-from-bridge' } } : { status: 404 },
    );
  }

  function adapterFor(bridge: ScriptedBridge): DshBridgeAdapter {
    return new DshBridgeAdapter(
      {
        baseUrl: bridge.url,
        timeoutMs: 2000,
        idleTimeoutMs: 100,
        workspaceRoot: '/workspace',
        paths: PATHS,
      },
      undefined,
    );
  }

  it('agent 主体 + butler 执行器：原样回带到 handle', async () => {
    const bridge = await scriptedOpen();
    const handle = await adapterFor(bridge).openSession({
      userId: 'owner-1',
      principalType: 'agent',
      principalId: 'butler:org-1',
      executorId: 'butler:org-1',
    });
    expect(handle).toMatchObject({
      principalType: 'agent',
      principalId: 'butler:org-1',
      executorId: 'butler:org-1',
    });
  });

  it('pod / pc 执行器同样透传（逻辑 id，不是 Pod 名）', async () => {
    const bridge = await scriptedOpen();
    const handle = await adapterFor(bridge).openSession({
      userId: 'u-1',
      principalType: 'user',
      principalId: 'u-1',
      executorId: 'pod:233c93c7-1f00-4a4a-9a1c-2b0f0e7d6c11',
    });
    expect(handle.executorId).toBe('pod:233c93c7-1f00-4a4a-9a1c-2b0f0e7d6c11');

    const bridge2 = await scriptedOpen();
    const handle2 = await adapterFor(bridge2).openSession({
      userId: 'u-1',
      principalType: 'user',
      principalId: 'u-1',
      executorId: 'pc:DESKTOP-OQ4GF4D',
    });
    expect(handle2.executorId).toBe('pc:DESKTOP-OQ4GF4D');
  });

  it('不给三元组：handle 上不出现这三个键（dormant，既有行为不变）', async () => {
    const bridge = await scriptedOpen();
    const handle = await adapterFor(bridge).openSession({ userId: 'u-1' });
    expect(handle).not.toHaveProperty('principalType');
    expect(handle).not.toHaveProperty('principalId');
    expect(handle).not.toHaveProperty('executorId');
  });

  it('open body 里绝不出现 principalType/principalId/executorId（桥契约不认这三个字段）', async () => {
    const bridge = await scriptedOpen();
    await adapterFor(bridge).openSession({
      userId: 'owner-1',
      principalType: 'agent',
      principalId: 'butler:org-1',
      executorId: 'butler:org-1',
    });
    const body = bridge.requests[0]?.body as Record<string, unknown>;
    expect(body).not.toHaveProperty('principalType');
    expect(body).not.toHaveProperty('principalId');
    expect(body).not.toHaveProperty('executorId');
    expect(body).not.toHaveProperty('principal');
    // 既有字段照旧
    expect(String(body.cwd)).toMatch(/^\/workspace\/s-/);
    expect(typeof body.sessionId).toBe('string');
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['principalType 给了但 principalId 缺', { principalType: 'agent' }, /principalId 不能为空/],
    ['principalId 给了但 principalType 缺', { principalId: 'u-1' }, /principalType 不能为空/],
    ['principalType 非法', { principalType: 'bot', principalId: 'x' }, /principalType 非法/],
    ['executorId 非法（大写 local）', { executorId: 'Local' }, /executorId 非法/],
    ['executorId 非法（未知前缀）', { executorId: 'k8s:pod-1' }, /executorId 非法/],
  ])('%s → PROTOCOL_ERROR，且不触达桥', async (_label, patch, pattern) => {
    const bridge = await scriptedOpen();
    await expect(
      adapterFor(bridge).openSession({ userId: 'u-1', ...patch } as never),
    ).rejects.toThrow(pattern as RegExp);
    expect(bridge.requests).toHaveLength(0);
  });
});

describe('DshBridgeAdapter 内部令牌下发（20 批真链路缺陷回归）', () => {
  it('open / turn / close 三请求均携带 x-internal-token（桥侧 fail-closed 401 回归）', async () => {
    const bridge = await start('normal');
    const adapter = new DshBridgeAdapter(
      {
        baseUrl: bridge.url,
        timeoutMs: 2000,
        idleTimeoutMs: 100,
        workspaceRoot: '/workspace',
        paths: PATHS,
        internalToken: 'tok-20',
      },
      undefined,
    );

    const handle = await adapter.openSession({ userId: 'u-1' });
    await collect(adapter.streamTurn(handle, { messages: [{ role: 'user', content: 'hi' }] }));
    await adapter.closeSession(handle);

    expect(bridge.requests.length).toBeGreaterThanOrEqual(3);
    const tokens = bridge.requests.map((r) => r.headers['x-internal-token']);
    expect(tokens.every((t) => t === 'tok-20')).toBe(true);
    expect(bridge.requests.map((r) => r.method)).toEqual(['POST', 'POST', 'DELETE']);
  });
});

// ---- B37-I02：装配链修复（system 段不再被丢；persona 不走 open body） ----

describe('B37-I02 composeInput：system 前置 + 多条 user 顺序合并', () => {
  /** 跑一轮 turn，取桥收到的 input 文本。 */
  async function turnInput(turn: unknown): Promise<string> {
    const bridge = await start('normal');
    const adapter = makeAdapter(bridge);
    const handle = await adapter.openSession({ userId: 'u-1' });
    await collect(adapter.streamTurn(handle, turn as never));
    const turnReq = bridge.requests.find((r) => r.path.endsWith('/turns'));
    return (turnReq?.body as { input: string }).input;
  }

  it('判据 1：messages=[system S, user A, user B] → 产物同时含 S/A/B，顺序 S → A → B', async () => {
    const input = await turnInput({
      messages: [
        { role: 'system', content: 'S-系统指令：你是软件工厂的对话者' },
        { role: 'user', content: 'A-第一问' },
        { role: 'user', content: 'B-第二问' },
      ],
    });

    expect(input).toContain('S-系统指令：你是软件工厂的对话者');
    expect(input).toContain('A-第一问');
    expect(input).toContain('B-第二问');
    expect(input.indexOf('S-系统指令')).toBeLessThan(input.indexOf('A-第一问'));
    expect(input.indexOf('A-第一问')).toBeLessThan(input.indexOf('B-第二问'));
    // 首段即 system 段（生产链路 session.service 把 system 放在 messages[0]）
    expect(input.startsWith('[system]\n')).toBe(true);
  });

  it('判据 1/2：两条 user 连续出现都进产物（旧实现只留最后一条）', async () => {
    const input = await turnInput({
      messages: [
        { role: 'system', content: 'S' },
        { role: 'user', content: 'A' },
        { role: 'user', content: 'B' },
      ],
    });
    expect(input).toBe('[system]\nS\n\n[user]\nA\n\n[user]\nB');
  });

  it('判据 2：无 system 时多条 user 也全部保留且顺序不变', async () => {
    const input = await turnInput({
      messages: [
        { role: 'user', content: 'A-第一问' },
        { role: 'user', content: 'B-第二问' },
      ],
    });

    expect(input).toContain('A-第一问');
    expect(input).toContain('B-第二问');
    expect(input.indexOf('A-第一问')).toBeLessThan(input.indexOf('B-第二问'));
  });

  it('system 段为 content parts 时同样前置（text part 拼接）', async () => {
    const input = await turnInput({
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'P1-人设' }, { type: 'text', text: 'P2-职责' }] },
        { role: 'user', content: '问' },
      ],
    });

    expect(input.startsWith('[system]\nP1-人设P2-职责\n\n[user]\n问')).toBe(true);
  });

  it('判据 3（B-lite 契约不破）：messages 缺失时回退 turn.text', async () => {
    await expect(turnInput({ text: '  B-lite 单轮文本  ' })).resolves.toBe('B-lite 单轮文本');
    await expect(turnInput({ text: 'B-lite 单轮文本' })).resolves.toBe('B-lite 单轮文本');
    await expect(turnInput({})).resolves.toBe('');
  });

  it('判据 4：无 system 时产物首部无空行、无标签/装饰前缀（单轮与多轮都保持原文）', async () => {
    const single = await turnInput({ messages: [{ role: 'user', content: '你好' }] });
    expect(single).toBe('你好');

    const multi = await turnInput({
      messages: [
        { role: 'user', content: 'A' },
        { role: 'user', content: 'B' },
      ],
    });
    expect(multi.startsWith('A')).toBe(true);
    expect(multi.startsWith('\n')).toBe(false);
    expect(multi).not.toContain('[system]');
    expect(multi).not.toContain('[user]');
    expect(multi).not.toContain('system:');
  });

  it('空白 system 段不产出空标签/空行（不污染首部）', async () => {
    const input = await turnInput({
      messages: [
        { role: 'system', content: '   \n' },
        { role: 'user', content: '你好' },
      ],
    });
    expect(input).toBe('你好');
  });

  it('assistant / tool 历史不并入 input（只取 system + user）', async () => {
    const input = await turnInput({
      messages: [
        { role: 'system', content: 'S' },
        { role: 'user', content: 'A' },
        { role: 'assistant', content: '助手旧答' },
        { role: 'user', content: 'B' },
      ],
    });
    expect(input).not.toContain('助手旧答');
    expect(input).toContain('A');
    expect(input).toContain('B');
  });
});

describe('B37-I02 断点①弃用留痕：open body 不传 systemPrompt（persona 由插件行承担）', () => {
  it('判据 8：即便调用方给了 systemPrompt，open body 也不出现该键（单一路径：dsh-persona 插件行）', async () => {
    const bridge = await start('normal');
    const adapter = makeAdapter(bridge);
    await adapter.openSession({ userId: 'u-1', systemPrompt: '你是管家' });

    const openBody = bridge.requests.find((r) => r.path === '/v1/sessions')?.body as Record<string, unknown>;
    expect(openBody).not.toHaveProperty('systemPrompt');
    // 既有字段照旧（弃用不改桥契约）
    expect(typeof openBody.sessionId).toBe('string');
    expect(String(openBody.cwd)).toMatch(/^\/workspace\/s-/);
  });
});
