import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BridgePresetSourceConfig } from './types.js';
import {
  createHttpPresetResolver,
  createPresetResolver,
  PRESET_SOURCE_ERROR_NOT_BOUND,
  PRESET_SOURCE_ERROR_UNAVAILABLE,
  PRESET_SOURCE_ERROR_UNAUTHORIZED,
} from './preset-resolver-http.js';
import type { FetchLike } from './preset-resolver-http.js';

interface CapturedRequest {
  url: string;
  method: string;
  token?: string;
}

function makeConfig(overrides: Partial<BridgePresetSourceConfig> = {}): BridgePresetSourceConfig {
  return {
    wired: true,
    platformUrl: 'http://platform-core:3100',
    internalToken: 'unit-token',
    timeoutMs: 1_000,
    ...overrides,
  };
}

function stubFetcher(
  status: number,
  body?: unknown,
  throwError?: unknown,
  captured?: CapturedRequest[],
): FetchLike {
  return async (url, init) => {
    captured?.push({ url, method: init.method, token: init.headers['x-internal-token'] });
    if (throwError !== undefined) throw throwError;
    return new Response(JSON.stringify(body ?? {}), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
}

interface RouteResponse {
  status: number;
  body?: unknown;
  throwError?: unknown;
}

interface RouteRule {
  test: (url: string) => boolean;
  response: RouteResponse;
}

/** 按 URL 匹配的多路由桩：未命中路由一律 404；逐笔记录请求。 */
function routeFetcher(rules: RouteRule[], captured: CapturedRequest[]): FetchLike {
  return async (url, init) => {
    captured.push({ url, method: init.method, token: init.headers['x-internal-token'] });
    const rule = rules.find((entry) => entry.test(url));
    const response = rule?.response ?? { status: 404 };
    if (response.throwError !== undefined) throw response.throwError;
    return new Response(JSON.stringify(response.body ?? {}), {
      status: response.status,
      headers: { 'content-type': 'application/json' },
    });
  };
}

/** 同时捕获 warn / info 日志，供命中路径断言 `via=` 与最终 presetId。 */
function captureLogger(): { messages: string[]; logger: { warn(m: string): void; info(m: string): void } } {
  const messages: string[] = [];
  return {
    messages,
    logger: {
      warn: (m: string) => messages.push(m),
      info: (m: string) => messages.push(m),
    },
  };
}

const SAMPLE_BODY = {
  presetId: 'p-1',
  name: '客服预设',
  orgId: 'org-7',
  state: 'ACTIVE',
  manifest: {
    systemPrompt: '你是客服',
    model: 'deepseek-v4-flash',
    // mcp[] 属 per-turn 出站绑定链，进程级预设 patch 不取；验证 bundle 不携带它。
    mcp: [{ server: 'mem', tools: [], lazy: true }],
    plugins: [
      { name: 'todo', package: '@deepseek-ai/dsh-plugin-todo', config: { max: 3 } },
    ],
  },
};

const BOUND_BODY = {
  presetId: 'ps-bound',
  name: '绑 agent 的预设',
  orgId: 'org-a',
  state: 'ACTIVE',
  manifest: {
    systemPrompt: '你是绑定预设',
    model: 'deepseek-v4-flash',
    plugins: [],
  },
};

const AGENT_BOUND = {
  agentId: 'agt_01M94925S4SKG3S4400M22KE1Y',
  orgId: 'org-a',
  presetId: 'ps-bound',
  status: 'active',
};

const AGENT_UNBOUND = {
  agentId: 'agt_unbound',
  orgId: 'org-a',
  presetId: null,
  status: 'active',
};

describe('HTTP 预设解析器（B30-I22 / I37b）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('① 直查命中：只打一次 presets 请求，带 x-internal-token；日志记 via=direct 与最终 presetId', async () => {
    vi.stubEnv('DSH_SDK_PROVIDER', '');
    const captured: CapturedRequest[] = [];
    const { messages, logger } = captureLogger();
    const resolver = createHttpPresetResolver(makeConfig(), {
      fetcher: routeFetcher(
        [{ test: (url) => url.endsWith('/internal/presets/p-1'), response: { status: 200, body: SAMPLE_BODY } }],
        captured,
      ),
      logger,
    });
    const bundle = await resolver('p-1');

    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe('http://platform-core:3100/internal/presets/p-1');
    expect(captured[0].method).toBe('GET');
    expect(captured[0].token).toBe('unit-token');

    expect(bundle?.preset).toEqual({
      presetId: 'p-1',
      name: '客服预设',
      systemPrompt: '你是客服',
      model: 'deepseek-v4-flash',
      plugins: [{ name: 'todo', package: '@deepseek-ai/dsh-plugin-todo', config: { max: 3 } }],
    });
    expect(bundle?.org).toEqual({ orgId: 'org-7', name: '', responsibilities: '' });
    expect(bundle?.routes).toEqual([
      { route: 'default', provider: 'deepseek-official', models: ['deepseek-v4-flash'] },
    ]);

    expect(messages.some((line) => line.includes('via=direct') && line.includes('presetId=p-1'))).toBe(true);
  });

  it('② presets 404 → agents 命中 → ③ 再查 presets 命中：断言请求顺序与最终 bundle.preset.presetId', async () => {
    const captured: CapturedRequest[] = [];
    const { messages, logger } = captureLogger();
    const agentId = 'agt_01M94925S4SKG3S4400M22KE1Y';
    const resolver = createHttpPresetResolver(makeConfig(), {
      fetcher: routeFetcher(
        [
          {
            test: (url) => url.endsWith(`/internal/agents/${agentId}`),
            response: { status: 200, body: AGENT_BOUND },
          },
          {
            test: (url) => url.endsWith('/internal/presets/ps-bound'),
            response: { status: 200, body: BOUND_BODY },
          },
        ],
        captured,
      ),
      logger,
    });

    const bundle = await resolver(agentId);

    expect(captured.map((entry) => entry.url)).toEqual([
      `http://platform-core:3100/internal/presets/${agentId}`,
      `http://platform-core:3100/internal/agents/${agentId}`,
      'http://platform-core:3100/internal/presets/ps-bound',
    ]);
    expect(bundle?.preset.presetId).toBe('ps-bound');
    expect(
      messages.some(
        (line) =>
          line.includes('via=agent') &&
          line.includes(`agentId=${agentId}`) &&
          line.includes('presetId=ps-bound'),
      ),
    ).toBe(true);
  });

  it('② agent 存在但 presetId=null → 抛 PRESET_NOT_BOUND（独立于 PRESET_NOT_FOUND），不再查第三次 presets', async () => {
    const captured: CapturedRequest[] = [];
    const { logger } = captureLogger();
    const resolver = createHttpPresetResolver(makeConfig(), {
      fetcher: routeFetcher(
        [
          {
            test: (url) => url.endsWith('/internal/agents/agt_unbound'),
            response: { status: 200, body: AGENT_UNBOUND },
          },
        ],
        captured,
      ),
      logger,
    });

    await expect(resolver('agt_unbound')).rejects.toMatchObject({
      name: 'PresetSourceError',
      code: PRESET_SOURCE_ERROR_NOT_BOUND,
    });
    // presets 直查 404 + agents 200 即止，不得再发第三次 presets 请求。
    expect(captured).toHaveLength(2);
    expect(captured[1].url).toBe('http://platform-core:3100/internal/agents/agt_unbound');
  });

  it('④ 双 404（presets 404、agents 也 404）→ undefined（runner 映射 PRESET_NOT_FOUND）', async () => {
    const captured: CapturedRequest[] = [];
    const { logger } = captureLogger();
    const resolver = createHttpPresetResolver(makeConfig(), {
      fetcher: routeFetcher([], captured),
      logger,
    });
    await expect(resolver('missing')).resolves.toBeUndefined();
    expect(captured.map((entry) => entry.url)).toEqual([
      'http://platform-core:3100/internal/presets/missing',
      'http://platform-core:3100/internal/agents/missing',
    ]);
  });

  it('⑤ agent 命中已绑定，但重查 presets 仍 404 → undefined（PRESET_NOT_FOUND）', async () => {
    const captured: CapturedRequest[] = [];
    const { logger } = captureLogger();
    const resolver = createHttpPresetResolver(makeConfig(), {
      fetcher: routeFetcher(
        [
          {
            test: (url) => url.endsWith('/internal/agents/agt_x'),
            response: { status: 200, body: { ...AGENT_BOUND, agentId: 'agt_x', presetId: 'ps-gone' } },
          },
        ],
        captured,
      ),
      logger,
    });
    await expect(resolver('agt_x')).resolves.toBeUndefined();
    expect(captured.map((entry) => entry.url)).toEqual([
      'http://platform-core:3100/internal/presets/agt_x',
      'http://platform-core:3100/internal/agents/agt_x',
      'http://platform-core:3100/internal/presets/ps-gone',
    ]);
  });

  it.each([401, 403])('401/403 → PRESET_SOURCE_UNAUTHORIZED（%s）', async (status) => {
    const captured: CapturedRequest[] = [];
    const { logger } = captureLogger();
    const resolver = createHttpPresetResolver(makeConfig(), {
      fetcher: routeFetcher(
        [{ test: () => true, response: { status, body: { code: 'UNAUTHORIZED' } } }],
        captured,
      ),
      logger,
    });
    await expect(resolver('p-1')).rejects.toMatchObject({
      name: 'PresetSourceError',
      code: PRESET_SOURCE_ERROR_UNAUTHORIZED,
    });
  });

  it.each([500, 502, 503])('5xx → PRESET_SOURCE_UNAVAILABLE（%s）', async (status) => {
    const captured: CapturedRequest[] = [];
    const { logger } = captureLogger();
    const resolver = createHttpPresetResolver(makeConfig(), {
      fetcher: routeFetcher([{ test: () => true, response: { status } }], captured),
      logger,
    });
    await expect(resolver('p-1')).rejects.toMatchObject({
      name: 'PresetSourceError',
      code: PRESET_SOURCE_ERROR_UNAVAILABLE,
    });
  });

  it('网络异常 / 超时中断 → PRESET_SOURCE_UNAVAILABLE，不静默降级', async () => {
    const { logger } = captureLogger();
    const network = createHttpPresetResolver(makeConfig(), {
      fetcher: stubFetcher(0, undefined, new Error('connect ECONNREFUSED 127.0.0.1:3100')),
      logger,
    });
    await expect(network('p-1')).rejects.toMatchObject({ code: PRESET_SOURCE_ERROR_UNAVAILABLE });

    const timeout = createHttpPresetResolver(makeConfig(), {
      fetcher: stubFetcher(0, undefined, new DOMException('aborted', 'AbortError')),
      logger,
    });
    await expect(timeout('p-1')).rejects.toMatchObject({ code: PRESET_SOURCE_ERROR_UNAVAILABLE });
  });

  it('200 但响应非 JSON → PRESET_SOURCE_UNAVAILABLE', async () => {
    const badJson: FetchLike = async () =>
      new Response('<html>upstream error</html>', { status: 200 });
    const { logger } = captureLogger();
    const resolver = createHttpPresetResolver(makeConfig(), {
      fetcher: badJson,
      logger,
    });
    await expect(resolver('p-1')).rejects.toMatchObject({ code: PRESET_SOURCE_ERROR_UNAVAILABLE });
  });

  it('工厂 createPresetResolver：已接线返回真实解析器；未接线/缺配置返回 null 并打 warn，不阻断启动', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const wired = createPresetResolver(makeConfig(), {
      fetcher: stubFetcher(200, SAMPLE_BODY),
      logger: { warn: () => undefined, info: () => undefined },
    });
    expect(typeof wired).toBe('function');
    expect(await wired?.('p-1')).toBeDefined();

    const unwired = createPresetResolver(
      makeConfig({ wired: false, unwiredReason: 'internal-token' }),
    );
    expect(unwired).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('internal-token'));

    const missing = createPresetResolver(undefined);
    expect(missing).toBeNull();
  });
});
