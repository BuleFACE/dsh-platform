/**
 * B30-I28a / I45b · 管家会话 adapter 单测。
 *
 * 覆盖：① 新开（内部会话端点，令牌/主体三元组落对，预设写进 `metadata.agentPreset`）；
 * ② 续接（绑定仓储命中可续接会话，不打新开请求）；③ 401 → `BUTLER_SESSION_UNAUTHORIZED`；
 * ④ turns 流内 error 事件 → `BUTLER_SESSION_TURN_FAILED`；⑤ 5xx → `BUTLER_SESSION_UNAVAILABLE`。
 *
 * I45b 追加：⑥ `ensureButlerAgent` 先于开会话调用，失败 fail-closed 上抛且**不发** POST；
 * ⑦ 返回形状带 `agentId/presetId`；⑧ 装配日志串格式（新开 / 续接 / presetChanged）。
 * fetcher 全桩，不连外网/本地服务。
 */

import { describe, expect, it } from 'vitest';

import { ButlerAgentResolveError, type ButlerAgentService } from '../../identity/butler-agent.service.js';
import type { SessionBinding } from '../../session/session-binding.js';
import {
  ButlerSessionAdapter,
  ButlerSessionAdapterError,
  BUTLER_SESSION_ERROR_AGENT_UNRESOLVED,
  BUTLER_SESSION_ERROR_TURN_FAILED,
  BUTLER_SESSION_ERROR_UNAUTHORIZED,
  BUTLER_SESSION_ERROR_UNAVAILABLE,
} from './butler-session.adapter.js';

const ORG = 'org-a';
const PRINCIPAL = 'butler:org-a';
const EVENT_ID = '01J9ZZZZZZZZZZZZZZZZZZZZZZ';
const AGENT_ID = 'agt_01JTESTAGENT000000000000000';
const PRESET_ID = 'ps_01JTESTPRESET00000000000000';

interface StubCall {
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

function stubFetch(responses: Array<{ status: number; body: unknown; ndjson?: string }>) {
  const calls: StubCall[] = [];
  const fetcher = (async (url: string, init: { headers: Record<string, string>; body?: string }) => {
    const response = responses[calls.length] ?? { status: 500, body: { error: { code: 'STUB_MISSING' } } };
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

/** 桩管家绑 agent 服务：记录 ensure 调用，返回固定绑定。 */
function fakeAgentService(over: { agentId?: string; presetId?: string } = {}) {
  const calls: Array<{ orgId: string }> = [];
  const service: ButlerAgentService = {
    async ensureButlerAgent(input: { orgId: string }) {
      calls.push(input);
      return { agentId: over.agentId ?? AGENT_ID, presetId: over.presetId ?? PRESET_ID };
    },
  };
  return { service, calls };
}

function adapter(overrides: Partial<ConstructorParameters<typeof ButlerSessionAdapter>[0]> = {}) {
  return new ButlerSessionAdapter({
    platformUrl: 'http://127.0.0.1:3100',
    internalToken: 'internal-secret',
    timeoutMs: 2_000,
    butlerAgentService: fakeAgentService().service,
    ...overrides,
  });
}

describe('ButlerSessionAdapter · 正常两路', () => {
  it('新开：走 POST /internal/sessions，带内部令牌与主体三元组，预设落 metadata.agentPreset，resumed=false', async () => {
    const { fetcher, calls } = stubFetch([{ status: 200, body: { sessionId: 's-butler-1' } }]);
    const agent = fakeAgentService();
    const port = adapter({ fetcher, butlerAgentService: agent.service });

    const result = await port.openOrResume({ orgId: ORG, principal: PRINCIPAL, triggerEventId: EVENT_ID });

    expect(result).toEqual({ sessionId: 's-butler-1', resumed: false, agentId: AGENT_ID, presetId: PRESET_ID });
    expect(agent.calls).toEqual([{ orgId: ORG }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://127.0.0.1:3100/internal/sessions');
    expect(calls[0]?.headers['x-internal-token']).toBe('internal-secret');
    expect(calls[0]?.body).toMatchObject({
      userId: PRINCIPAL,
      principalType: 'agent',
      principalId: PRINCIPAL,
      executorId: PRINCIPAL,
      metadata: { orgId: ORG, triggerEventId: EVENT_ID, butler: true, agentPreset: PRESET_ID },
    });
    // 顶层不许再写 agentPreset（内部会话口只认 metadata 里的那份）。
    expect((calls[0]?.body as Record<string, unknown>).agentPreset).toBeUndefined();
  });

  it('续接：绑定仓储命中可续接会话，不再打新开请求，resumed=true 并回带 agentId/presetId', async () => {
    const { fetcher, calls } = stubFetch([]);
    const bindings = {
      async listByPrincipal() {
        return [binding()];
      },
    };
    const agent = fakeAgentService();
    const port = adapter({ fetcher, bindings, butlerAgentService: agent.service });

    const result = await port.openOrResume({ orgId: ORG, principal: PRINCIPAL, triggerEventId: EVENT_ID });

    expect(result).toEqual({ sessionId: 's-butler-9', resumed: true, agentId: AGENT_ID, presetId: PRESET_ID });
    expect(agent.calls).toEqual([{ orgId: ORG }]);
    expect(calls).toHaveLength(0);
  });

  it('appendTurn：POST turns 端点，固定 user 轮；正文取 stream.done.text 返回', async () => {
    const { fetcher, calls } = stubFetch([
      {
        status: 200,
        body: {},
        ndjson:
          '{"type":"session.opened","sessionId":"s-butler-1"}\n' +
          '{"type":"stream.delta","sessionId":"s-butler-1","index":0,"text":"今天不必行动。"}\n' +
          '{"type":"stream.done","sessionId":"s-butler-1","text":"今天不必行动。","finishReason":"stop"}\n',
      },
    ]);
    const port = adapter({ fetcher });

    const result = await port.appendTurn({
      sessionId: 's-butler-1',
      orgId: ORG,
      principal: PRINCIPAL,
      content: '今天不必行动。',
      triggerEventId: EVENT_ID,
    });

    expect(result).toEqual({ replyText: '今天不必行动。' });
    expect(calls[0]?.url).toBe('http://127.0.0.1:3100/internal/sessions/s-butler-1/turns');
    expect(calls[0]?.body).toMatchObject({
      messages: [{ role: 'user', content: '今天不必行动。' }],
      metadata: { orgId: ORG, principal: PRINCIPAL, triggerEventId: EVENT_ID },
    });
  });

  it('appendTurn：整轮没有 stream.done → TURN_FAILED（链路未收口，不猜正文）', async () => {
    const { fetcher } = stubFetch([
      {
        status: 200,
        body: {},
        ndjson: '{"type":"stream.delta","sessionId":"s-butler-1","index":0,"text":"半截"}\n',
      },
    ]);
    const port = adapter({ fetcher });

    await expect(
      port.appendTurn({
        sessionId: 's-butler-1',
        orgId: ORG,
        principal: PRINCIPAL,
        content: 'ping',
        triggerEventId: EVENT_ID,
      }),
    ).rejects.toMatchObject({ code: BUTLER_SESSION_ERROR_TURN_FAILED });
  });

  it('appendTurn：stream.done 正文是空串 → 原样回空串（交 runner 判 WAKE_EMPTY_REPLY，端口不造默认值）', async () => {
    const { fetcher } = stubFetch([
      {
        status: 200,
        body: {},
        ndjson: '{"type":"stream.done","sessionId":"s-butler-1","text":"","finishReason":"stop"}\n',
      },
    ]);
    const port = adapter({ fetcher });

    const result = await port.appendTurn({
      sessionId: 's-butler-1',
      orgId: ORG,
      principal: PRINCIPAL,
      content: 'ping',
      triggerEventId: EVENT_ID,
    });
    expect(result.replyText).toBe('');
  });
});

describe('ButlerSessionAdapter · I45b 装配 fail-closed', () => {
  it('ensureButlerAgent 抛错：包成 BUTLER_SESSION_AGENT_UNRESOLVED，reason 带原始码，且不发 POST /internal/sessions', async () => {
    const { fetcher, calls } = stubFetch([]);
    const failingService: ButlerAgentService = {
      async ensureButlerAgent() {
        throw new ButlerAgentResolveError('BUTLER_AGENT_PRESET_NOT_FOUND', '显式预设不存在（ps_x）', {
          presetId: 'ps_x',
        });
      },
    };
    const port = adapter({ fetcher, butlerAgentService: failingService });

    await expect(
      port.openOrResume({ orgId: ORG, principal: PRINCIPAL, triggerEventId: EVENT_ID }),
    ).rejects.toMatchObject({
      code: BUTLER_SESSION_ERROR_AGENT_UNRESOLVED,
      message: expect.stringContaining('BUTLER_AGENT_PRESET_NOT_FOUND'),
    } satisfies Partial<ButlerSessionAdapterError>);
    expect(calls).toHaveLength(0);
  });

  it('ensureButlerAgent 抛存储不可用 / 未解析：原码都进 reason，不回落无预设会话', async () => {
    const cases: Array<{ code: string; message: string }> = [
      { code: 'BUTLER_AGENT_STORE_UNAVAILABLE', message: 'PG 读写失败' },
      { code: 'BUTLER_AGENT_UNRESOLVED', message: '管家 agent 存在但未绑定预设' },
      { code: 'BUTLER_AGENT_PRESET_INVALID', message: '预设 manifest 校验不通过' },
    ];
    for (const item of cases) {
      const failingService: ButlerAgentService = {
        async ensureButlerAgent() {
          throw new ButlerAgentResolveError(item.code as never, item.message);
        },
      };
      const port = adapter({ butlerAgentService: failingService });
      await expect(
        port.openOrResume({ orgId: ORG, principal: PRINCIPAL, triggerEventId: EVENT_ID }),
      ).rejects.toMatchObject({
        code: BUTLER_SESSION_ERROR_AGENT_UNRESOLVED,
        message: expect.stringContaining(item.code),
      });
    }
  });

  it('未注入绑 agent 服务：fail-closed 抛 AGENT_UNRESOLVED，不开会话', async () => {
    const { fetcher, calls } = stubFetch([]);
    const port = adapter({ fetcher, butlerAgentService: undefined });

    await expect(
      port.openOrResume({ orgId: ORG, principal: PRINCIPAL, triggerEventId: EVENT_ID }),
    ).rejects.toMatchObject({ code: BUTLER_SESSION_ERROR_AGENT_UNRESOLVED });
    expect(calls).toHaveLength(0);
  });
});

describe('ButlerSessionAdapter · I45b 装配日志', () => {
  it('新开：日志串 `[butler] 会话装配 agent=… preset=… org=…`，不带 resumed 标记', async () => {
    const { fetcher } = stubFetch([{ status: 200, body: { sessionId: 's-butler-1' } }]);
    const logs: string[] = [];
    const port = adapter({ fetcher, logger: { info: (m) => logs.push(m) } });

    await port.openOrResume({ orgId: ORG, principal: PRINCIPAL, triggerEventId: EVENT_ID });

    expect(logs).toEqual([`[butler] 会话装配 agent=${AGENT_ID} preset=${PRESET_ID} org=${ORG}`]);
  });

  it('续接：日志带 resumed=true；既有预设与 ensure 结果不一致时再带 presetChanged=true', async () => {
    const logs: string[] = [];
    const bindings = {
      async listByPrincipal() {
        return [binding()];
      },
    };
    const port = adapter({ bindings, logger: { info: (m) => logs.push(m) } });

    await port.openOrResume({ orgId: ORG, principal: PRINCIPAL, triggerEventId: EVENT_ID });
    expect(logs).toEqual([`[butler] 会话装配 agent=${AGENT_ID} preset=${PRESET_ID} org=${ORG} resumed=true`]);

    const changed = {
      async listByPrincipal() {
        return [binding({ presetId: 'ps_OLD_PRESET0000000000000000' })];
      },
    };
    const logs2: string[] = [];
    const port2 = adapter({ bindings: changed, logger: { info: (m) => logs2.push(m) } });
    await port2.openOrResume({ orgId: ORG, principal: PRINCIPAL, triggerEventId: EVENT_ID });
    expect(logs2).toEqual([
      `[butler] 会话装配 agent=${AGENT_ID} preset=${PRESET_ID} org=${ORG} resumed=true presetChanged=true`,
    ]);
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
