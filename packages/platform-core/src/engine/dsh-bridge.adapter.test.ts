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
    const bridge = await start('normal');
    const adapter = makeAdapter(bridge);
    const handle = await adapter.openSession({ userId: 'u-1' });

    await adapter.closeSession(handle);

    const deletes = bridge.requests.filter((r) => r.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    // 真实桥会话 id 已落到路径，占位符 :id 不得残留
    expect(deletes[0]?.path).toBe('/v1/sessions/s-fake');
    expect(deletes[0]?.path).not.toContain(':id');
    expect(handle.engineRef).toBe(`${bridge.url}#s-fake`);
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
