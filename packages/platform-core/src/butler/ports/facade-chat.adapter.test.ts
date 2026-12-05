/**
 * B30-I28a · facade 对话 adapter 单测。
 *
 * 覆盖：① 2xx SSE 攒段（心跳/`[DONE]` 跳过，多帧增量累加）；② 401 信封码透传，回 ok:false；
 * ③ 403 信封缺码 → 状态兜底码；④ 空回复 → `FACADE_EMPTY_REPLY`；⑤ 传输/超时抛
 * `BUTLER_FACADE_TRANSPORT_ERROR`，不在端口层回落假回复。fetcher 全桩。
 */

import { describe, expect, it } from 'vitest';

import {
  FacadeChatAdapter,
  FacadeChatAdapterError,
  BUTLER_FACADE_ERROR_TRANSPORT,
} from './facade-chat.adapter.js';

const ORG = 'org-a';
const PRINCIPAL = 'butler:org-a';
const EVENT_ID = '01J9ZZZZZZZZZZZZZZZZZZZZZZ';

const SSE_REPLY = [
  ': ping',
  '',
  'data: {"id":"chat-1","choices":[{"index":0,"delta":{"content":"今天"}}]}',
  '',
  'data: {"id":"chat-1","choices":[{"index":0,"delta":{"content":"不必行动。"}}]}',
  '',
  'data: [DONE]',
  '',
].join('\n');

interface StubCall {
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

function stubFetch(responses: Array<{ status: number; body?: unknown; sse?: string }>) {
  const calls: StubCall[] = [];
  const fetcher = (async (url: string, init: { headers: Record<string, string>; body?: string }) => {
    const response = responses[ calls.length ] ?? { status: 500, body: { error: { code: 'STUB_MISSING' } } };
    calls.push({ url, headers: init.headers, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      json: async () => response.body,
      text: async () => response.sse ?? JSON.stringify(response.body),
    } as Response;
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

function adapter(overrides: Partial<ConstructorParameters<typeof FacadeChatAdapter>[0]> = {}) {
  return new FacadeChatAdapter({
    platformUrl: 'http://127.0.0.1:3100',
    serviceToken: 'svc-token',
    model: 'qwen-flash',
    timeoutMs: 2_000,
    ...overrides,
  });
}

const chatInput = { principal: PRINCIPAL, sessionId: 's-butler-1', orgId: ORG, prompt: '晨间播报', triggerEventId: EVENT_ID };

describe('FacadeChatAdapter · 正常路径', () => {
  it('2xx：SSE 多帧增量累加，心跳与 [DONE] 跳过；Bearer 令牌与会话 id 落对', async () => {
    const { fetcher, calls } = stubFetch([{ status: 200, sse: SSE_REPLY }]);
    const port = adapter({ fetcher });

    const result = await port.chat(chatInput);

    expect(result).toEqual({ ok: true, content: '今天不必行动。' });
    expect(calls[0]?.url).toBe('http://127.0.0.1:3100/v1/chat/completions');
    expect(calls[0]?.headers.authorization).toBe('Bearer svc-token');
    expect(calls[0]?.headers['x-request-id']).toBe(EVENT_ID);
    expect(calls[0]?.body).toMatchObject({
      model: 'qwen-flash',
      sessionId: 's-butler-1',
      user: PRINCIPAL,
      stream: true,
      messages: [{ role: 'user', content: '晨间播报' }],
    });
  });
});

describe('FacadeChatAdapter · 失败路径（可判读错误码）', () => {
  it('401：上游信封码透传，回 ok:false 带状态码', async () => {
    const { fetcher } = stubFetch([
      { status: 401, body: { error: { code: 'UNAUTHORIZED', message: '令牌无效' } } },
    ]);
    const port = adapter({ fetcher });

    await expect(port.chat(chatInput)).resolves.toEqual({
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      message: '令牌无效',
    });
  });

  it('403：信封缺 code 时按状态兜底 FORBIDDEN，不回落空回复', async () => {
    const { fetcher } = stubFetch([{ status: 403, body: { error: { message: 'scope 不足' } } }]);
    const port = adapter({ fetcher });

    await expect(port.chat(chatInput)).resolves.toMatchObject({
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
    });
  });

  it('空回复：ok:false + FACADE_EMPTY_REPLY，不当成成功', async () => {
    const { fetcher } = stubFetch([{ status: 200, sse: 'data: [DONE]\n' }]);
    const port = adapter({ fetcher });

    await expect(port.chat(chatInput)).resolves.toEqual({
      ok: false,
      status: 200,
      code: 'FACADE_EMPTY_REPLY',
      message: 'facade 回复为空',
    });
  });

  it('传输/超时：抛 FacadeChatAdapterError（BUTLER_FACADE_TRANSPORT_ERROR），不吞异常', async () => {
    const fetcher = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const port = adapter({ fetcher });

    await expect(port.chat(chatInput)).rejects.toMatchObject({
      code: BUTLER_FACADE_ERROR_TRANSPORT,
    } satisfies Partial<FacadeChatAdapterError>);
  });
});
