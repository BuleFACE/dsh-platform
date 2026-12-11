/**
 * B33-I11-r2 · engine-bridge 客户端单测：端点 / 鉴权头 / NDJSON 停流 / 4xx 与 5xx 与网络错误分类。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  BridgeUpstreamError,
  EngineBridgeClient,
} from '../src/bridge/engine-bridge-client.js';

const TOKEN = 'internal-token-secret';

function ndjsonBody(lines: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(`${line}\n`));
      controller.close();
    },
  });
}

function makeClient(fetchImpl: typeof fetch): EngineBridgeClient {
  return new EngineBridgeClient({
    baseUrl: 'http://engine-bridge:8100/',
    internalToken: TOKEN,
    timeoutMs: 5_000,
    fetchImpl,
  });
}

describe('EngineBridgeClient.turn', () => {
  it('POST 到 /v1 turns 端点，透传 payload，带 X-Internal-Token，不发 Bearer', async () => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push([url, init]);
      return new Response(
        ndjsonBody([JSON.stringify({ type: 'run.started' }), JSON.stringify({ type: 'stream.done' })]),
        { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
      );
    });

    const client = makeClient(fetchImpl);
    const payload = { input: '你好', presetId: 'p1' };
    const result = await client.turn('sid-1', payload);

    expect(calls).toHaveLength(1);
    const [url, init] = calls[0];
    expect(String(url)).toBe('http://engine-bridge:8100/v1/sessions/sid-1/turns');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({ 'x-internal-token': TOKEN });
    // 鉴权头是 X-Internal-Token，不是 Authorization: Bearer。
    expect((init?.headers as Record<string, string>).authorization).toBeUndefined();
    // 请求体原样是信封 payload，不补造 payload.dsh。
    expect(JSON.parse(String(init?.body))).toEqual(payload);
    expect((result.lastEvent as { type: string }).type).toBe('stream.done');
  });

  it('读到 error 事件即停流，不无限挂住', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        ndjsonBody([JSON.stringify({ type: 'error', code: 'E_EXEC' })]),
        { status: 200 },
      ),
    );
    const client = makeClient(fetchImpl);
    const result = await client.turn('sid-2', { input: 'x' });
    expect((result.lastEvent as { code: string }).code).toBe('E_EXEC');
  });

  it('4xx → 不可重试失败，错误码透出桥侧值', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ error: { code: 'E_POLICY', message: '拒绝' } }, { status: 422 }),
    );
    const client = makeClient(fetchImpl);
    const error = await client.turn('sid-3', {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BridgeUpstreamError);
    expect((error as BridgeUpstreamError).status).toBe(422);
    expect((error as BridgeUpstreamError).bridgeCode).toBe('E_POLICY');
    expect((error as BridgeUpstreamError).retryable).toBe(false);
  });

  it('5xx → 可重试失败', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ message: '桥炸了' }, { status: 503 }));
    const client = makeClient(fetchImpl);
    const error = await client.turn('sid-4', {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BridgeUpstreamError);
    expect((error as BridgeUpstreamError).status).toBe(503);
    expect((error as BridgeUpstreamError).retryable).toBe(true);
  });

  it('网络层异常（无 HTTP 响应）→ 可重试失败', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    });
    const client = makeClient(fetchImpl);
    const error = await client.turn('sid-5', {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BridgeUpstreamError);
    expect((error as BridgeUpstreamError).status).toBe(0);
    expect((error as BridgeUpstreamError).retryable).toBe(true);
  });
});

describe('EngineBridgeClient.close', () => {
  it('DELETE 到 /v1 session 端点，reason 有则带上 query', async () => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push([url, init]);
      return new Response(null, { status: 204 });
    });
    const client = makeClient(fetchImpl);
    await client.close('sid-6', 'user canceled');

    expect(calls).toHaveLength(1);
    const [url, init] = calls[0];
    expect(String(url)).toBe('http://engine-bridge:8100/v1/sessions/sid-6?reason=user%20canceled');
    expect(init?.method).toBe('DELETE');
    expect((init?.headers as Record<string, string>)['x-internal-token']).toBe(TOKEN);
  });

  it('无 reason 不带 query', async () => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push([url, init]);
      return new Response(null, { status: 204 });
    });
    const client = makeClient(fetchImpl);
    await client.close('sid-7');
    expect(String(calls[0][0])).toBe('http://engine-bridge:8100/v1/sessions/sid-7');
    expect(calls[0][1]?.method).toBe('DELETE');
  });

  it('close 4xx → 不可重试', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ code: 'E_NO_SESSION' }, { status: 404 }));
    const client = makeClient(fetchImpl);
    const error = await client.close('sid-8').catch((e: unknown) => e);
    expect((error as BridgeUpstreamError).retryable).toBe(false);
    expect((error as BridgeUpstreamError).bridgeCode).toBe('E_NO_SESSION');
  });

  it('close 携带 orgId 时透传 X-Org-Id 头', async () => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push([url, init]);
      return new Response(null, { status: 204 });
    });
    const client = makeClient(fetchImpl);
    await client.close('sid-9', undefined, 'org-a');
    expect((calls[0][1]?.headers as Record<string, string>)['x-org-id']).toBe('org-a');
  });
});

describe('EngineBridgeClient.cancel', () => {
  it('POST 到 /v1/sessions/{sid}/cancel，带内部令牌与 X-Org-Id；不复用 DELETE', async () => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push([url, init]);
      return new Response(null, { status: 202 });
    });
    const client = makeClient(fetchImpl);
    await client.cancel('sid-10', 'org-a');

    expect(calls).toHaveLength(1);
    const [url, init] = calls[0];
    expect(String(url)).toBe('http://engine-bridge:8100/v1/sessions/sid-10/cancel');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)['x-internal-token']).toBe(TOKEN);
    expect((init?.headers as Record<string, string>)['x-org-id']).toBe('org-a');
  });

  it('cancel 4xx → 不可重试', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ code: 'NO_ACTIVE_RUN' }, { status: 409 }));
    const client = makeClient(fetchImpl);
    const error = await client.cancel('sid-11').catch((e: unknown) => e);
    expect((error as BridgeUpstreamError).retryable).toBe(false);
    expect((error as BridgeUpstreamError).bridgeCode).toBe('NO_ACTIVE_RUN');
  });
});

describe('EngineBridgeClient.resume', () => {
  it('POST 到 /v1/sessions，体 { sessionId, resume: true }，透传 X-Org-Id', async () => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push([url, init]);
      return Response.json({ sessionId: 'sid-12', resumed: true, eventCount: 7 }, { status: 200 });
    });
    const client = makeClient(fetchImpl);
    await client.resume('sid-12', undefined, 'org-a');

    expect(calls).toHaveLength(1);
    const [url, init] = calls[0];
    expect(String(url)).toBe('http://engine-bridge:8100/v1/sessions');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ sessionId: 'sid-12', resume: true });
    expect((init?.headers as Record<string, string>)['x-org-id']).toBe('org-a');
  });

  it('resume 携带非空 presetId → 体带 agentPreset 原样透传（不自造映射表）', async () => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push([url, init]);
      return Response.json({ sessionId: 'sid-14', resumed: true, eventCount: 3 }, { status: 200 });
    });
    const client = makeClient(fetchImpl);
    await client.resume('sid-14', { presetId: 'ps_abc123' }, 'org-a');

    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0][1]?.body));
    expect(body).toEqual({ sessionId: 'sid-14', resume: true, agentPreset: 'ps_abc123' });
  });

  it('resume presetId 空串 → 体不带 agentPreset（缺省口径不变）', async () => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push([url, init]);
      return Response.json({ sessionId: 'sid-15', resumed: true }, { status: 200 });
    });
    const client = makeClient(fetchImpl);
    await client.resume('sid-15', { presetId: '' });

    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0][1]?.body))).toEqual({ sessionId: 'sid-15', resume: true });
  });

  it('resume 平台侧 id 形态 agt_… / ps_… 命中本地正则，照常透传给桥解析', async () => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push([url, init]);
      return Response.json({ sessionId: 'sid-15b', resumed: true }, { status: 200 });
    });
    const client = makeClient(fetchImpl);
    await client.resume('sid-15b', { presetId: 'agt_agent_01' });
    expect(JSON.parse(String(calls[0][1]?.body))).toEqual({
      sessionId: 'sid-15b',
      resume: true,
      agentPreset: 'agt_agent_01',
    });
  });

  it('resume 非法 presetId（字符集含空格/感叹号）→ 0 次 fetch，fail-fast 不可重试错误', async () => {
    const fetchImpl = vi.fn(async () => Response.json({}, { status: 200 }));
    const client = makeClient(fetchImpl);
    const error = await client.resume('sid-16', { presetId: 'bad id!' }).catch((e: unknown) => e);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(BridgeUpstreamError);
    expect((error as BridgeUpstreamError).status).toBe(400);
    expect((error as BridgeUpstreamError).bridgeCode).toBe('INVALID_PRESET_ID');
    expect((error as BridgeUpstreamError).retryable).toBe(false);
  });

  it('resume 超长 presetId（65 字符）→ 0 次 fetch，fail-fast 不可重试错误', async () => {
    const fetchImpl = vi.fn(async () => Response.json({}, { status: 200 }));
    const client = makeClient(fetchImpl);
    const error = await client.resume('sid-16b', { presetId: 'x'.repeat(65) }).catch((e: unknown) => e);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((error as BridgeUpstreamError).bridgeCode).toBe('INVALID_PRESET_ID');
    expect((error as BridgeUpstreamError).retryable).toBe(false);
  });

  it('resume 5xx → 可重试', async () => {
    const fetchImpl = vi.fn(async () => Response.json({}, { status: 503 }));
    const client = makeClient(fetchImpl);
    const error = await client.resume('sid-13').catch((e: unknown) => e);
    expect((error as BridgeUpstreamError).retryable).toBe(true);
  });

  it('带 presetId + 200 装载结果 mounted:false/failed → 抛 UNKNOWN_PRESET，不可重试，message 带 detail', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        {
          sessionId: 'sid-16c',
          agentPreset: { mounted: false, status: 'failed', presetId: 'nosuch', detail: 'Unknown agent preset: x' },
        },
        { status: 200 },
      ),
    );
    const client = makeClient(fetchImpl);
    const error = await client.resume('sid-16c', { presetId: 'nosuch' }).catch((e: unknown) => e);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(BridgeUpstreamError);
    expect((error as BridgeUpstreamError).status).toBe(400);
    expect((error as BridgeUpstreamError).bridgeCode).toBe('UNKNOWN_PRESET');
    expect((error as BridgeUpstreamError).retryable).toBe(false);
    expect((error as BridgeUpstreamError).message).toContain('Unknown agent preset: x');
  });

  it('带 presetId + 200 装载结果 mounted:true → 成功返回', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { sessionId: 'sid-16d', agentPreset: { mounted: true, status: 'mounted', presetId: 'headless' } },
        { status: 200 },
      ),
    );
    const client = makeClient(fetchImpl);
    const result = await client.resume('sid-16d', { presetId: 'headless' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.lastEvent).toBeNull();
  });

  it('带 presetId + 200 响应体无 agentPreset（dormant 口径）→ 成功返回', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ sessionId: 'sid-16e', resumed: true, eventCount: 2 }, { status: 200 }),
    );
    const client = makeClient(fetchImpl);
    const result = await client.resume('sid-16e', { presetId: 'headless' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.lastEvent).toBeNull();
  });

  it('不带 presetId + 200 带 agentPreset:mounted:false（异常组合）→ 仍成功，不替别人报错', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { sessionId: 'sid-16f', agentPreset: { mounted: false, status: 'failed', detail: 'x' } },
        { status: 200 },
      ),
    );
    const client = makeClient(fetchImpl);
    const result = await client.resume('sid-16f', undefined);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.lastEvent).toBeNull();
  });
});

describe('EngineBridgeClient · C5 边界（presetId 只在 resume 生效）', () => {
  it('turn 信封带 presetId → 桥请求体不出现 agentPreset（不映射、不改请求体）', async () => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push([url, init]);
      return new Response(
        ndjsonBody([JSON.stringify({ type: 'stream.done' })]),
        { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
      );
    });
    const client = makeClient(fetchImpl);
    await client.turn('sid-17', { input: '你好', presetId: 'p1' });

    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0][1]?.body));
    expect(body.agentPreset).toBeUndefined();
  });
});
