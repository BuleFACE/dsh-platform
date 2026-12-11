/**
 * B33-I11-r2 · 真实处理器单测：三分支失败映射 + lastSequence 读到 / 读不到两条路径 + verb 路由。
 * 失败映射只做代码与单测；真机演练归 I12，本文件不连真机、不起 NATS。
 * B33-F2：空闲取消（cancel + 桥 `NO_ACTIVE_RUN` 409）落 `cancelled`；其余 cancel 失败与其他 verb 的
 * 4xx/5xx/网络错误口径守住不变。
 */
import { describe, expect, it, vi } from 'vitest';
import { EngineBridgeClient } from '../src/bridge/engine-bridge-client.js';
import { createEngineBridgeHandler } from '../src/bridge/handler.js';
import type { SessionHeaderQuery } from '../src/bridge/session-header-store.js';
import type { CommandEnvelope } from '../src/types.js';

function makeEnvelope(over: Partial<CommandEnvelope> = {}): CommandEnvelope {
  return {
    commandId: '01JZTESTULID00000000000001',
    sessionId: 'sid-1',
    verb: 'turn',
    domain: 'business',
    type: 'chat.message',
    issuedAt: '2026-12-10T00:00:00.000Z',
    deadlineMs: 120_000,
    producer: 'agentd',
    caller: { kind: 'user', id: 'u1' },
    schemaVersion: '1.0',
    payload: { input: '你好' },
    ...over,
  };
}

function makeClient(fetchImpl: typeof fetch): EngineBridgeClient {
  return new EngineBridgeClient({
    baseUrl: 'http://engine-bridge:8100',
    internalToken: 'token',
    timeoutMs: 5_000,
    fetchImpl,
  });
}

function makeHeaderQuery(sequence: number | null): SessionHeaderQuery {
  return { getLastSequence: vi.fn(async () => sequence) };
}

function okNdjson(): Response {
  return new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(JSON.stringify({ type: 'stream.done' }) + '\n'));
        c.close();
      },
    }),
    { status: 200 },
  );
}

describe('createEngineBridgeHandler · 结果回填', () => {
  it('头部读到合法序号 → succeeded，resultRef.lastSequence 透传，state=ok', async () => {
    const fetchImpl = vi.fn(async () => okNdjson());
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(7),
    });

    const outcome = await handler(makeEnvelope());
    expect(outcome.status).toBe('succeeded');
    expect(outcome.retryable).toBe(false);
    expect(outcome.resultRef).toEqual({ sessionId: 'sid-1', lastSequence: 7, state: 'ok' });
  });

  it('头部读不到（键不存在 / 值不合法 / KV 报错）→ lastSequence=null，state=unavailable，不编数', async () => {
    const fetchImpl = vi.fn(async () => okNdjson());
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope());
    expect(outcome.status).toBe('succeeded');
    expect(outcome.resultRef).toEqual({ sessionId: 'sid-1', lastSequence: null, state: 'unavailable' });
  });
});

describe('createEngineBridgeHandler · 失败映射三分支', () => {
  it('桥返回 4xx → failed / retryable=false，错误码透出桥侧值', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ error: { code: 'E_POLICY', message: '拒绝' } }, { status: 422 }),
    );
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope());
    expect(outcome.status).toBe('failed');
    expect(outcome.retryable).toBe(false);
    expect(outcome.error?.code).toBe('E_POLICY');
  });

  it('桥返回 5xx → failed / retryable=true（NAK 重投语义）', async () => {
    const fetchImpl = vi.fn(async () => Response.json({}, { status: 503 }));
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope());
    expect(outcome.status).toBe('failed');
    expect(outcome.retryable).toBe(true);
    expect(outcome.error?.code).toBe('ENGINE_UNAVAILABLE');
  });

  it('网络错误 → failed / retryable=true', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    });
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope());
    expect(outcome.status).toBe('failed');
    expect(outcome.retryable).toBe(true);
    expect(outcome.error?.code).toBe('ENGINE_UNAVAILABLE');
  });

  it('超过信封 deadlineMs → timeout / retryable=false', async () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => undefined));
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ deadlineMs: 20 }));
    expect(outcome.status).toBe('timeout');
    expect(outcome.retryable).toBe(false);
    expect(outcome.error?.code).toBe('DEADLINE_EXCEEDED');
  });
});

describe('createEngineBridgeHandler · B33-F2 空闲取消终态', () => {
  it('cancel + 409 NO_ACTIVE_RUN（会话空闲）→ cancelled / retryable=false，透出桥侧 code/message', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { error: { code: 'NO_ACTIVE_RUN', message: '会话没有在途 run' } },
        { status: 409 },
      ),
    );
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ verb: 'cancel' }));
    expect(outcome.status).toBe('cancelled');
    expect(outcome.retryable).toBe(false);
    expect(outcome.error?.code).toBe('NO_ACTIVE_RUN');
    expect(outcome.error?.message).toBeTruthy();
    expect(outcome.resultRef).toBeUndefined();
  });

  it('cancel + 5xx（503）→ failed / retryable=true，口径不变', async () => {
    const fetchImpl = vi.fn(async () => Response.json({}, { status: 503 }));
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ verb: 'cancel' }));
    expect(outcome.status).toBe('failed');
    expect(outcome.retryable).toBe(true);
    expect(outcome.error?.code).toBe('ENGINE_UNAVAILABLE');
  });

  it('cancel + 网络错误（无 HTTP 响应）→ failed / retryable=true，口径不变', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    });
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ verb: 'cancel' }));
    expect(outcome.status).toBe('failed');
    expect(outcome.retryable).toBe(true);
    expect(outcome.error?.code).toBe('ENGINE_UNAVAILABLE');
  });

  it('cancel + 其他 4xx（404 SESSION_NOT_FOUND）→ failed / retryable=false，不误判为空闲', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { error: { code: 'SESSION_NOT_FOUND', message: '会话不存在' } },
        { status: 404 },
      ),
    );
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ verb: 'cancel' }));
    expect(outcome.status).toBe('failed');
    expect(outcome.retryable).toBe(false);
    expect(outcome.error?.code).toBe('SESSION_NOT_FOUND');
  });

  it('turn + 409 SESSION_BUSY（忙锁）→ failed / retryable=false，不属空闲取消', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { error: { code: 'SESSION_BUSY', message: '已有在途 turn' } },
        { status: 409 },
      ),
    );
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ verb: 'turn' }));
    expect(outcome.status).toBe('failed');
    expect(outcome.retryable).toBe(false);
    expect(outcome.error?.code).toBe('SESSION_BUSY');
  });

  it('close + 4xx（404 SESSION_NOT_FOUND）→ failed / retryable=false，口径不变', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { error: { code: 'SESSION_NOT_FOUND', message: '会话不存在' } },
        { status: 404 },
      ),
    );
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ verb: 'close' }));
    expect(outcome.status).toBe('failed');
    expect(outcome.retryable).toBe(false);
    expect(outcome.error?.code).toBe('SESSION_NOT_FOUND');
  });

  it('resume + 4xx（404 SESSION_NOT_FOUND）→ failed / retryable=false，口径不变', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { error: { code: 'SESSION_NOT_FOUND', message: '会话不存在' } },
        { status: 404 },
      ),
    );
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ verb: 'resume' }));
    expect(outcome.status).toBe('failed');
    expect(outcome.retryable).toBe(false);
    expect(outcome.error?.code).toBe('SESSION_NOT_FOUND');
  });
});

describe('createEngineBridgeHandler · verb 路由', () => {
  it('cancel → POST /v1 sessions/{sid}/cancel，成功写 cancelled 终态并回填 resultRef', async () => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push([url, init]);
      return new Response(null, { status: 202 });
    });
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(4),
    });

    const outcome = await handler(
      makeEnvelope({ verb: 'cancel', payload: { reason: '用户取消' }, orgId: 'org-a' }),
    );
    expect(outcome.status).toBe('cancelled');
    expect(outcome.retryable).toBe(false);
    expect(String(calls[0][0])).toBe('http://engine-bridge:8100/v1/sessions/sid-1/cancel');
    expect(calls[0][1]?.method).toBe('POST');
    expect((calls[0][1]?.headers as Record<string, string>)['x-org-id']).toBe('org-a');
    expect(outcome.resultRef).toEqual({ sessionId: 'sid-1', lastSequence: 4, state: 'ok' });
  });

  it('close → DELETE /v1 session', async () => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push([url, init]);
      return new Response(null, { status: 204 });
    });
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ verb: 'close', orgId: 'org-a' }));
    expect(outcome.status).toBe('succeeded');
    expect(calls[0][1]?.method).toBe('DELETE');
    expect((calls[0][1]?.headers as Record<string, string>)['x-org-id']).toBe('org-a');
  });

  it('resume → POST /v1/sessions，体 { sessionId, resume: true }，成功回填 resultRef', async () => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push([url, init]);
      return Response.json({ sessionId: 'sid-1', resumed: true, eventCount: 7 }, { status: 200 });
    });
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ verb: 'resume' }));
    expect(outcome.status).toBe('succeeded');
    expect(outcome.retryable).toBe(false);
    expect(calls[0][1]?.method).toBe('POST');
    expect(String(calls[0][0])).toBe('http://engine-bridge:8100/v1/sessions');
    expect(JSON.parse(String(calls[0][1]?.body))).toEqual({ sessionId: 'sid-1', resume: true });
  });
});

describe('createEngineBridgeHandler · B33-F4 续聊预设接桥 agentPreset', () => {
  it('resume 带合法 presetId → 请求体透传 agentPreset，成功 succeeded', async () => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push([url, init]);
      return Response.json({ sessionId: 'sid-1', resumed: true, eventCount: 3 }, { status: 200 });
    });
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(
      makeEnvelope({ verb: 'resume', payload: { presetId: 'ps_abc123' } }),
    );
    expect(outcome.status).toBe('succeeded');
    expect(outcome.retryable).toBe(false);
    expect(JSON.parse(String(calls[0][1]?.body))).toEqual({
      sessionId: 'sid-1',
      resume: true,
      agentPreset: 'ps_abc123',
    });
  });

  it('resume 本地非法 presetId → 0 次 fetch，failed / retryable=false / UNKNOWN_PRESET', async () => {
    const fetchImpl = vi.fn(async () => Response.json({}, { status: 200 }));
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(
      makeEnvelope({ verb: 'resume', payload: { presetId: 'bad id!' } }),
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(outcome.status).toBe('failed');
    expect(outcome.retryable).toBe(false);
    expect(outcome.error?.code).toBe('UNKNOWN_PRESET');
  });

  it('桥回 400 INVALID_PRESET_ID → failed / UNKNOWN_PRESET，message 保留桥码与桥 message', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { error: { code: 'INVALID_PRESET_ID', message: 'agentPreset 含非法字符' } },
        { status: 400 },
      ),
    );
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ verb: 'resume', payload: { presetId: 'x' } }));
    expect(outcome.status).toBe('failed');
    expect(outcome.retryable).toBe(false);
    expect(outcome.error?.code).toBe('UNKNOWN_PRESET');
    expect(outcome.error?.message).toContain('INVALID_PRESET_ID');
    expect(outcome.error?.message).toContain('agentPreset 含非法字符');
  });

  it('桥回 404 PRESET_NOT_FOUND → failed / UNKNOWN_PRESET，message 保留桥码与桥 message', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { error: { code: 'PRESET_NOT_FOUND', message: '预设不存在: ps_missing' } },
        { status: 404 },
      ),
    );
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ verb: 'resume', payload: { presetId: 'ps_missing' } }));
    expect(outcome.status).toBe('failed');
    expect(outcome.retryable).toBe(false);
    expect(outcome.error?.code).toBe('UNKNOWN_PRESET');
    expect(outcome.error?.message).toContain('PRESET_NOT_FOUND');
    expect(outcome.error?.message).toContain('预设不存在: ps_missing');
  });

  it('桥回 400 PRESET_NOT_BOUND → failed / UNKNOWN_PRESET', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { error: { code: 'PRESET_NOT_BOUND', message: '预设未绑定该组织' } },
        { status: 400 },
      ),
    );
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ verb: 'resume', payload: { presetId: 'ps_unbound' } }));
    expect(outcome.status).toBe('failed');
    expect(outcome.retryable).toBe(false);
    expect(outcome.error?.code).toBe('UNKNOWN_PRESET');
    expect(outcome.error?.message).toContain('PRESET_NOT_BOUND');
  });

  it('F4-r2：带 presetId + 200 装载结果 mounted:false/failed → failed / UNKNOWN_PRESET，message 带桥 detail', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        {
          sessionId: 'sid-1',
          agentPreset: { mounted: false, status: 'failed', presetId: 'nosuch', detail: 'Unknown agent preset: x' },
        },
        { status: 200 },
      ),
    );
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ verb: 'resume', payload: { presetId: 'nosuch' } }));
    expect(outcome.status).toBe('failed');
    expect(outcome.retryable).toBe(false);
    expect(outcome.error?.code).toBe('UNKNOWN_PRESET');
    expect(outcome.error?.message).toContain('Unknown agent preset: x');
  });

  it('F4-r2：带 presetId + 200 装载结果 mounted:true → succeeded', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { sessionId: 'sid-1', agentPreset: { mounted: true, status: 'mounted', presetId: 'headless' } },
        { status: 200 },
      ),
    );
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ verb: 'resume', payload: { presetId: 'headless' } }));
    expect(outcome.status).toBe('succeeded');
    expect(outcome.retryable).toBe(false);
  });

  it('F4-r2：带 presetId + 200 无 agentPreset 字段（dormant 口径）→ succeeded', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ sessionId: 'sid-1', resumed: true, eventCount: 2 }, { status: 200 }),
    );
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ verb: 'resume', payload: { presetId: 'headless' } }));
    expect(outcome.status).toBe('succeeded');
  });

  it('F4-r2：不带 presetId + 200 带 agentPreset:mounted:false（异常组合）→ 仍 succeeded', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { sessionId: 'sid-1', agentPreset: { mounted: false, status: 'failed', detail: 'x' } },
        { status: 200 },
      ),
    );
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(makeEnvelope({ verb: 'resume' }));
    expect(outcome.status).toBe('succeeded');
  });

  it('C5：turn 信封带 presetId → 桥请求体不出现 agentPreset', async () => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push([url, init]);
      return okNdjson();
    });
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(
      makeEnvelope({ verb: 'turn', payload: { input: '你好', presetId: 'p1' } }),
    );
    expect(outcome.status).toBe('succeeded');
    const body = JSON.parse(String(calls[0][1]?.body));
    expect(body.agentPreset).toBeUndefined();
  });

  it('C5：cancel 信封带 presetId → 请求体与不带时逐字节一致（无 body）', async () => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push([url, init]);
      return new Response(null, { status: 202 });
    });
    const handler = createEngineBridgeHandler({
      client: makeClient(fetchImpl),
      headerQuery: makeHeaderQuery(null),
    });

    const outcome = await handler(
      makeEnvelope({ verb: 'cancel', payload: { presetId: 'p1' } }),
    );
    expect(outcome.status).toBe('cancelled');
    expect(calls[0][1]?.body).toBeUndefined();
  });
});
