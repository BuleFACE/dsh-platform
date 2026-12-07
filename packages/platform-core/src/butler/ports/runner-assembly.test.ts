/**
 * B30-I28a · runner 装配收口单测（B31-I11 收口：facade 死字段 `facadeServiceToken` /
 * `facadeBasePath` 已从配置面删净；`facadeModel` 保留）。
 *
 * 两条守卫（issue 验收判据 1）：
 *   - 「runner 已装配 → org-wake 起」：session 内部令牌 + 管家绑 agent 服务齐备时，装配工厂造出生产
 *     runner，唤醒循环启动器被调用一次，`reason` 不再是 `wake-runner-not-assembled`；
 *   - 「未装配 → 保持原 reason、不静默起消费者」：缺料时不挂空 runner，启动器 0 次调用，
 *     `reason` 保持 `wake-runner-not-assembled`。
 *
 * 另钉 I28a 新增 env 配置的归一与优先级。
 */

import { describe, expect, it } from 'vitest';

import type { ButlerAgentService } from '../../identity/butler-agent.service.js';
import { assembleButlerRunner } from './runner-assembly.js';
import {
  ButlerRuntime,
  parseButlerConfig,
  type ButlerConfig,
  type ButlerConnection,
  type ButlerLogger,
  type ButlerRuntimeDeps,
} from '../butler.module.js';

const stubAgentService: ButlerAgentService = {
  async ensureButlerAgent() {
    return { agentId: 'agt_test', presetId: 'ps_test' };
  },
};

function baseConfig(over: Partial<ButlerConfig> = {}): ButlerConfig {
  return {
    enabled: true,
    natsUrl: 'nats://nats:4222',
    mcpServiceToken: 'svc-token',
    tickerToken: 'tick-token',
    tickerIntervalMs: 15_000,
    maxConcurrentOrgs: 4,
    maxWakesPerHour: 20,
    maxWakeAttempts: 5,
    orgAllowList: undefined,
    selfPrincipals: [],
    pgUrl: 'postgres://dsh@pg:5432/dsh',
    pgPoolMax: 5,
    tickerEnabled: true,
    platformUrl: 'http://127.0.0.1:3100',
    internalToken: '',
    facadeModel: '',
    butlerAgentModel: '',
    echoProvider: false,
    portTimeoutMs: 30_000,
    deprecatedEnvWarnings: [],
    ...over,
  };
}

function runtimeHarness(withTokens: boolean) {
  const state = { started: 0 };
  const warns: string[] = [];
  const logger: ButlerLogger = {
    log: () => undefined,
    warn: (message) => warns.push(message),
    error: () => undefined,
  };
  const connection: ButlerConnection = {
    jetstream: () => ({ async publish() { return { seq: 1, duplicate: false }; } }),
    jetstreamManager: async () => ({ streams: {} }),
    async drain() {},
    async close() {},
  };
  const deps: ButlerRuntimeDeps = {
    connectNats: async () => connection,
    ensureStream: async () => ({ action: 'unchanged', name: 'ORG_EVENTS' }),
    pool: { query: async () => ({ rows: [] }) } as never,
    logger,
    butlerAgentService: stubAgentService,
    wakeLoopStarter: async () => {
      state.started += 1;
      return { durableName: 'org-wake', stop: () => undefined, done: async () => undefined, stats: () => ({}) };
    },
  };
  const runtime = new ButlerRuntime(
    baseConfig(withTokens ? { internalToken: 'int-secret' } : {}),
    deps,
  );
  return { runtime, state, warns };
}

describe('assembleButlerRunner · 守卫用例', () => {
  it('runner 已装配 → org-wake 起', async () => {
    const { runtime, state } = runtimeHarness(true);
    await runtime.start();

    expect(state.started).toBe(1);
    expect(runtime.status()).toMatchObject({ wakeLoop: 'running', durableName: 'org-wake' });
    expect(runtime.status().reason).not.toBe('wake-runner-not-assembled');
  });

  it('未装配 → 保持原 reason、不静默起消费者', async () => {
    const { runtime, state, warns } = runtimeHarness(false);
    await runtime.start();

    expect(state.started).toBe(0);
    expect(runtime.status()).toMatchObject({ wakeLoop: 'not-assembled', durableName: null });
    expect(runtime.status().reason).toBe('wake-runner-not-assembled');
    expect(warns.join('\n')).toContain('不得**再起第二个');
  });

  it('I45b：有 session 内部令牌但缺绑 agent 服务 → 装配工厂返回 null（fail-closed，不造无预设会话）', async () => {
    const assembly = assembleButlerRunner({
      config: baseConfig({ internalToken: 'int-secret' }),
      wakeLog: { finish: async () => undefined } as never,
    });
    expect(assembly).toBeNull();
  });

  it('I49：facade 服务令牌 / 前缀缺省不再挡装配（runner 只挂 session 一面）', () => {
    const assembly = assembleButlerRunner({
      config: baseConfig({ internalToken: 'int-secret' }),
      wakeLog: { start: async () => ({ wakeId: 'w-1' }), finish: async () => undefined },
      butlerAgentService: stubAgentService,
    });
    expect(assembly).not.toBeNull();
    expect(typeof assembly?.runner).toBe('function');
    // 只剩 session 一个端口：旧 facade 端口不在装配结果里（I49 把②④⑤三件收敛成一次跑一轮）
    expect(Object.keys(assembly ?? {})).toEqual(['session', 'runner']);
  });
});

describe('parseButlerConfig · I28a 端口配置', () => {
  it('内部令牌 / 平台源站 / 模型 env 归一', () => {
    const config = parseButlerConfig({
      DSH__ARCHIVE__INTERNALTOKEN: ' int ',
      BUTLER_PLATFORM_URL: 'http://platform-core:3100',
      BUTLER_FACADE_MODEL: 'qwen-flash',
    });
    expect(config).toMatchObject({
      internalToken: 'int',
      platformUrl: 'http://platform-core:3100',
      facadeModel: 'qwen-flash',
    });
  });

  it('优先级：DSH__ARCHIVE__INTERNALTOKEN 优先；DSH_INTERNAL_TOKEN 兜底内部令牌', () => {
    expect(parseButlerConfig({ DSH_INTERNAL_TOKEN: 'int-b' }).internalToken).toBe('int-b');
  });

  it('B31-I11：老部署 env 仍传已废弃 facade 字段时只记降级告警，不抛错、不留配置面字段', () => {
    const config = parseButlerConfig({
      BUTLER_FACADE_BASEPATH: '/legacy',
      BUTLER_FACADE_SERVICE_TOKEN: 'svc-a',
    });
    expect(config.deprecatedEnvWarnings.length).toBeGreaterThan(0);
    expect(config).not.toHaveProperty('facadeServiceToken');
    expect(config).not.toHaveProperty('facadeBasePath');
  });

  it('B31-I11：DSH__FACADE__APIKEY 是门户 facade 面活密钥，不属于 butler 废弃槽，不记告警', () => {
    const config = parseButlerConfig({ DSH__FACADE__APIKEY: 'portal-key' });
    expect(config.deprecatedEnvWarnings).toEqual([]);
    expect(config).not.toHaveProperty('facadeServiceToken');
  });
});
