/**
 * B30-I28a · 管家会话 adapter 单测。
 *
 * 覆盖：① 新开（内部会话端点，令牌/主体三元组落对）；② 续接（绑定仓储命中可续接会话，不打新开请求）；
 * ③ 401 → `BUTLER_SESSION_UNAUTHORIZED`；④ turns 流内 error 事件 → `BUTLER_SESSION_TURN_FAILED`；
 * ⑤ 5xx → `BUTLER_SESSION_UNAVAILABLE`。fetcher 全桩，不连外网/本地服务。
 */

import { describe, expect, it } from 'vitest';

import type { SessionBinding } from '../../session/session-binding.js';
import {
  ButlerSessionAdapter,
  ButlerSessionAdapterError,
  BUTLER_SESSION_ERROR_TURN_FAILED,
  BUTLER_SESSION_ERROR_UNAUTHORIZED,
  BUTLER_SESSION_ERROR_UNAVAILABLE,
} from './butler-session.adapter.js';

const ORG = 'org-a';
const PRINCIPAL = 'butler:org-a';
const EVENT_ID = '01J9ZZZZZZZZZZZZZZZZZZZZZZ';

interface StubCall {
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

function stubFetch(responses: Array<{ status: number; body: unknown; ndjson?: string }>) {
  const calls: StubCall[] = [];
  const fetcher = (async (url: string, init: { headers: Record<string, string>; body?: string }) => {
    const response = responses[ calls.length ] ?? { status: 500, body: { error: { code: 'STUB_MISSING' } } };
    calls.push({ url, headers: init.headers, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      json: async () => response.body,
      text: async () => response.ndjson ?? JSON.stringify(response.body),
    } as Response;
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

function binding(over: Partial<SessionBinding> = {}): SessionBinding {
  return {
    sessionId: 's-butler-9',
    orgId: ORG,
    userId: PRINCIPAL,
    principalType: 'agent',
    principalId: PRINCIPAL,
    executorId: PRINCIPAL,
    homeId: 'legacy',
    state: 'active',
    sourceVersion: 1,
    projectedAt: null,
    createdAt: '2026-12-04T10:00:00.000Z',
    updatedAt: '2026-12-04T10:00:00.000Z',
    ...over,
  };
}

function adapter(overrides: Partial<ConstructorParameters<typeof ButlerSessionAdapter>[0]> = {}) {
  return new ButlerSessionAdapter({
    platformUrl: 'http://127.0.0.1:3100',
    internalToken: 'internal-secret',
    timeoutMs: 2_000,
    ...overrides,
  });
}

describe('ButlerSessionAdapter · 正常两路', () => {
  it('新开：走 POST /internal/sessions，带内部令牌与主体三元组，resumed=false', async () => {
    const { fetcher, calls } = stubFetch([{ status: 200, body: { sessionId: 's-butler-1' } }]);
    const port = adapter({ fetcher });

    const result = await port.openOrResume({ orgId: ORG, principal: PRINCIPAL, triggerEventId: EVENT_ID });

    expect(result).toEqual({ sessionId: 's-butler-1', resumed: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://127.0.0.1:3100/internal/sessions');
    expect(calls[0]?.headers['x-internal-token']).toBe('internal-secret');
    expect(calls[0]?.body).toMatchObject({
      userId: PRINCIPAL,
      principalType: 'agent',
      principalId: PRINCIPAL,
      executorId: PRINCIPAL,
      metadata: { orgId: ORG, triggerEventId: EVENT_ID, butler: true },
    });
  });

  it('续接：绑定仓储命中可续接会话，不再打新开请求，resumed=true', async () => {
    const { fetcher, calls } = stubFetch([]);
    const bindings = {
      async listByPrincipal() {
        return [binding()];
      },
    };
    const port = adapter({ fetcher, bindings });

    const result = await port.openOrResume({ orgId: ORG, principal: PRINCIPAL, triggerEventId: EVENT_ID });

    expect(result).toEqual({ sessionId: 's-butler-9', resumed: true });
    expect(calls).toHaveLength(0);
  });

  it('appendTurn：POST turns 端点，messages 带角色与正文；NDJSON 无 error 行即落库成功', async () => {
    const { fetcher, calls } = stubFetch([
      {
        status: 200,
        body: {},
        ndjson: '{"type":"stream.done","sessionId":"s-butler-1","finishReason":"stop"}\n',
      },
    ]);
    const port = adapter({ fetcher });

    await port.appendTurn({
      sessionId: 's-butler-1',
      orgId: ORG,
      principal: PRINCIPAL,
      role: 'assistant',
      content: '今天不必行动。',
      triggerEventId: EVENT_ID,
    });

    expect(calls[0]?.url).toBe('http://127.0.0.1:3100/internal/sessions/s-butler-1/turns');
    expect(calls[0]?.body).toMatchObject({
      messages: [{ role: 'assistant', content: '今天不必行动。' }],
      metadata: { orgId: ORG, principal: PRINCIPAL, triggerEventId: EVENT_ID },
    });
  });
});

describe('ButlerSessionAdapter · 失败路径（带码，不吞异常）', () => {
  it('401：映射 BUTLER_SESSION_UNAUTHORIZED，状态码透传', async () => {
    const { fetcher } = stubFetch([{ status: 401, body: { error: { code: 'UNAUTHORIZED' } } }]);
    const port = adapter({ fetcher });

    await expect(
      port.openOrResume({ orgId: ORG, principal: PRINCIPAL, triggerEventId: EVENT_ID }),
    ).rejects.toMatchObject({
      code: BUTLER_SESSION_ERROR_UNAUTHORIZED,
      status: 401,
    } satisfies Partial<ButlerSessionAdapterError>);
  });

  it('turns 流内 error 事件：映射 BUTLER_SESSION_TURN_FAILED，带上游码', async () => {
    const { fetcher } = stubFetch([
      {
        status: 200,
        body: {},
        ndjson: '{"type":"error","sessionId":"s-butler-1","code":"ENGINE_DOWN","message":"引擎不可用","retryable":false}\n',
      },
    ]);
    const port = adapter({ fetcher });

    await expect(
      port.appendTurn({
        sessionId: 's-butler-1',
        orgId: ORG,
        principal: PRINCIPAL,
        role: 'user',
        content: '试一下',
        triggerEventId: EVENT_ID,
      }),
    ).rejects.toMatchObject({
      code: BUTLER_SESSION_ERROR_TURN_FAILED,
      message: expect.stringContaining('ENGINE_DOWN'),
    } satisfies Partial<ButlerSessionAdapterError>);
  });

  it('5xx：映射 BUTLER_SESSION_UNAVAILABLE', async () => {
    const { fetcher } = stubFetch([{ status: 503, body: { error: { code: 'UPSTREAM' } } }]);
    const port = adapter({ fetcher });

    await expect(
      port.openOrResume({ orgId: ORG, principal: PRINCIPAL, triggerEventId: EVENT_ID }),
    ).rejects.toMatchObject({
      code: BUTLER_SESSION_ERROR_UNAVAILABLE,
      status: 503,
    } satisfies Partial<ButlerSessionAdapterError>);
  });
});
