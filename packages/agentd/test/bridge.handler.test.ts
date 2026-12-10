/**
 * B33-I11-r2 · 真实处理器单测：三分支失败映射 + lastSequence 读到 / 读不到两条路径 + verb 路由。
 * 失败映射只做代码与单测；真机演练归 I12，本文件不连真机、不起 NATS。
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
