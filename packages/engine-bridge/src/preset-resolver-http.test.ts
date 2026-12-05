import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BridgePresetSourceConfig } from './types.js';
import {
  createHttpPresetResolver,
  createPresetResolver,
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

describe('HTTP 预设解析器（B30-I22）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('200：GET 内部读口、带 x-internal-token，响应体映射成渲染包；mcp[] 不进 bundle', async () => {
    vi.stubEnv('DSH_SDK_PROVIDER', '');
    const captured: CapturedRequest[] = [];
    const resolver = createHttpPresetResolver(makeConfig(), {
      fetcher: stubFetcher(200, SAMPLE_BODY, undefined, captured),
      logger: { warn: () => undefined },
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
  });

  it('404：返回 undefined（runner 映射 PRESET_NOT_FOUND），不抛源错误', async () => {
    const resolver = createHttpPresetResolver(makeConfig(), {
      fetcher: stubFetcher(404),
      logger: { warn: () => undefined },
    });
    await expect(resolver('missing')).resolves.toBeUndefined();
  });

  it.each([401, 403])('401/403 → PRESET_SOURCE_UNAUTHORIZED（%s）', async (status) => {
    const resolver = createHttpPresetResolver(makeConfig(), {
      fetcher: stubFetcher(status, { code: 'UNAUTHORIZED' }),
      logger: { warn: () => undefined },
    });
    await expect(resolver('p-1')).rejects.toMatchObject({
      name: 'PresetSourceError',
      code: PRESET_SOURCE_ERROR_UNAUTHORIZED,
    });
  });

  it.each([500, 502, 503])('5xx → PRESET_SOURCE_UNAVAILABLE（%s）', async (status) => {
    const resolver = createHttpPresetResolver(makeConfig(), {
      fetcher: stubFetcher(status),
      logger: { warn: () => undefined },
    });
    await expect(resolver('p-1')).rejects.toMatchObject({
      name: 'PresetSourceError',
      code: PRESET_SOURCE_ERROR_UNAVAILABLE,
    });
  });

  it('网络异常 / 超时中断 → PRESET_SOURCE_UNAVAILABLE，不静默降级', async () => {
    const network = createHttpPresetResolver(makeConfig(), {
      fetcher: stubFetcher(0, undefined, new Error('connect ECONNREFUSED 127.0.0.1:3100')),
      logger: { warn: () => undefined },
    });
    await expect(network('p-1')).rejects.toMatchObject({ code: PRESET_SOURCE_ERROR_UNAVAILABLE });

    const timeout = createHttpPresetResolver(makeConfig(), {
      fetcher: stubFetcher(0, undefined, new DOMException('aborted', 'AbortError')),
      logger: { warn: () => undefined },
    });
    await expect(timeout('p-1')).rejects.toMatchObject({ code: PRESET_SOURCE_ERROR_UNAVAILABLE });
  });

  it('200 但响应非 JSON → PRESET_SOURCE_UNAVAILABLE', async () => {
    const badJson: FetchLike = async () =>
      new Response('<html>upstream error</html>', { status: 200 });
    const resolver = createHttpPresetResolver(makeConfig(), {
      fetcher: badJson,
      logger: { warn: () => undefined },
    });
    await expect(resolver('p-1')).rejects.toMatchObject({ code: PRESET_SOURCE_ERROR_UNAVAILABLE });
  });

  it('工厂 createPresetResolver：已接线返回真实解析器；未接线/缺配置返回 null 并打 warn，不阻断启动', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const wired = createPresetResolver(makeConfig(), {
      fetcher: stubFetcher(200, SAMPLE_BODY),
      logger: { warn: () => undefined },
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
