import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ButlerAgentService } from '../identity/butler-agent.service.js';
import {
  ButlerRuntime,
  parseButlerConfig,
  type ButlerConfig,
  type ButlerConnection,
  type ButlerLogger,
  type ButlerRuntimeDeps,
} from './butler.module.js';

const stubAgentService: ButlerAgentService = {
  async ensureButlerAgent() {
    return { agentId: 'agt_test', presetId: 'ps_test' };
  },
};

function configOf(over: Partial<ButlerConfig> = {}): ButlerConfig {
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
    deprecatedEnvWarnings: [],
    ...over,
  };
}

interface Trace {
  calls: string[];
  logger: ButlerLogger & { logs: string[]; warns: string[]; errors: string[] };
}

function depsOf(options: {
  failConnect?: boolean;
  failEnsure?: boolean;
  wakeRunner?: () => Promise<{ outcome: 'ok' }>;
  starter?: (options: unknown, deps: unknown) => Promise<unknown>;
  trace?: Trace;
} = {}): { deps: ButlerRuntimeDeps; trace: Trace; drained: () => boolean } {
  const calls: string[] = [];
  const logs: string[] = [];
  const warns: string[] = [];
  const errors: string[] = [];
  const state = { drained: false };
  const trace: Trace = {
    calls,
    logger: {
      logs,
      warns,
      errors,
      log: (m) => logs.push(m),
      warn: (m) => warns.push(m),
      error: (m) => errors.push(m),
    },
  };
  const connection: ButlerConnection = {
    jetstream: () => {
      calls.push('jetstream');
      return {
        async publish() {
          return { seq: 1, duplicate: false };
        },
      };
    },
    jetstreamManager: async () => ({ streams: {} }),
    async drain() {
      state.drained = true;
      calls.push('drain');
    },
    async close() {
      calls.push('close');
    },
  };
  const deps: ButlerRuntimeDeps = {
    connectNats: async (url) => {
      calls.push(`connect:${url}`);
      if (options.failConnect === true) throw new Error('NATS 连不上');
      return connection;
    },
    ensureStream: async () => {
      calls.push('ensureStream');
      if (options.failEnsure === true) throw new Error('建流失败');
      return { action: 'unchanged', name: 'ORG_EVENTS' };
    },
    pool: { query: async () => ({ rows: [] }) } as never,
    logger: trace.logger,
    butlerAgentService: stubAgentService,
    ...(options.wakeRunner === undefined ? {} : { wakeRunner: options.wakeRunner as never }),
    ...(options.starter === undefined ? {} : { wakeLoopStarter: options.starter as never }),
  };
  return { deps, trace, drained: () => state.drained };
}

describe('parseButlerConfig', () => {
  it('默认：关闭、15s、4 并发、5 次尝试、20 次/小时', () => {
    const config = parseButlerConfig({});
    expect(config).toMatchObject({
      enabled: false,
      natsUrl: 'nats://127.0.0.1:4222',
      tickerIntervalMs: 15_000,
      maxConcurrentOrgs: 4,
      maxWakeAttempts: 5,
      maxWakesPerHour: 20,
      orgAllowList: undefined,
      selfPrincipals: [],
      pgUrl: '',
      tickerEnabled: true,
    });
  });

  it('BUTLER_ENABLED 认 true/1/yes/on，其它一律 false', () => {
    for (const value of ['true', 'TRUE', '1', 'yes', 'on']) {
      expect(parseButlerConfig({ BUTLER_ENABLED: value }).enabled).toBe(true);
    }
    for (const value of ['false', '0', 'no', '', '随便']) {
      expect(parseButlerConfig({ BUTLER_ENABLED: value }).enabled).toBe(false);
    }
  });

  it('NATS 连接串认部署里真正注入的名字 DSH__C7__NATS__URL（真机 CONNECTION_REFUSED 抓到的坑）', () => {
    // 不回落到 127.0.0.1：23-available-set.yaml 注入的是 DSH__C7__NATS__URL，只认 DSH__NATS__URL 会静默打本地
    expect(parseButlerConfig({ DSH__C7__NATS__URL: 'nats://nats:4222' }).natsUrl).toBe('nats://nats:4222');
    // 优先级：BUTLER_NATS_URL > DSH__C7__NATS__URL > DSH__NATS__URL > 本地默认
    expect(
      parseButlerConfig({ BUTLER_NATS_URL: 'nats://a:4222', DSH__C7__NATS__URL: 'nats://b:4222' }).natsUrl,
    ).toBe('nats://a:4222');
    expect(parseButlerConfig({ DSH__NATS__URL: 'nats://c:4222' }).natsUrl).toBe('nats://c:4222');
  });

  it('env 覆盖：nats/令牌/白名单/自主体/PG', () => {    const config = parseButlerConfig({
      BUTLER_NATS_URL: 'nats://nats:4222',
      DSH_MCP_SERVICE_TOKEN: ' a ',
      DSH_TICKER_TOKEN: 'b',
      BUTLER_ORG_ALLOWLIST: ' org-a, org-b ,',
      BUTLER_SELF_PRINCIPALS: 'agent:agt_1',
      DSH__SESSION__PG__URL: 'postgres://x',
      DSH__SESSION__PG__POOLMAX: '9',
      BUTLER_TICKER_ENABLED: 'false',
    });
    expect(config).toMatchObject({
      natsUrl: 'nats://nats:4222',
      mcpServiceToken: 'a',
      tickerToken: 'b',
      orgAllowList: ['org-a', 'org-b'],
      selfPrincipals: ['agent:agt_1'],
      pgUrl: 'postgres://x',
      pgPoolMax: 9,
      tickerEnabled: false,
    });
  });

  it('数值非法 → 抛（不静默回落）', () => {
    expect(() => parseButlerConfig({ BUTLER_TICKER_INTERVAL_MS: '0' })).toThrow(/BUTLER_TICKER_INTERVAL_MS/);
    expect(() => parseButlerConfig({ BUTLER_MAX_CONCURRENT_ORGS: 'x' })).toThrow(/BUTLER_MAX_CONCURRENT_ORGS/);
    expect(() => parseButlerConfig({ BUTLER_MAX_WAKES_PER_HOUR: '-1' })).toThrow(/BUTLER_MAX_WAKES_PER_HOUR/);
    expect(() => parseButlerConfig({ DSH__SESSION__PG__POOLMAX: '2.5' })).toThrow(/POOLMAX/);
  });
});

describe('ButlerRuntime · 休眠', () => {
  it('BUTLER_ENABLED=false：不连 NATS、不建流、不起定时器，且说清为什么', async () => {
    const { deps, trace } = depsOf();
    const runtime = new ButlerRuntime(configOf({ enabled: false }), deps);
    await runtime.start();
    expect(trace.calls).toEqual([]);
    expect(runtime.status()).toMatchObject({ state: 'disabled', enabled: false, ticker: 'disabled', wakeLoop: 'disabled' });
    expect(runtime.status().reason).toContain('BUTLER_ENABLED');
    expect(runtime.handleMcpRequest()).toBeNull();
    expect(runtime.handleTickerRequest()).toBeNull();
  });
});

describe('ButlerRuntime · 启动顺序与闸门', () => {
  it('顺序写死：连 NATS → 建流 → 定时器；建流在定时器之前（否则 markFired 后事件全丢）', async () => {
    const { deps, trace } = depsOf();
    const runtime = new ButlerRuntime(configOf(), deps);
    await runtime.start();
    expect(trace.calls.slice(0, 2)).toEqual(['connect:nats://nats:4222', 'ensureStream']);
    expect(runtime.status()).toMatchObject({ state: 'running', ticker: 'running' });
    expect(trace.logger.logs.join('\n')).toContain('ORG_EVENTS 已就绪');
  });

  it('enabled 但没配库 → 立刻失败（fail-fast，不半残运行）', async () => {
    const { deps } = depsOf();
    const runtime = new ButlerRuntime(configOf({ pgUrl: '' }), deps);
    await expect(runtime.start()).rejects.toThrow(/DSH__SESSION__PG__URL/);
    expect(runtime.status()).toMatchObject({ state: 'failed' });
  });

  it('建流失败 → 启动失败（定时器不会被启动）', async () => {
    const { deps, trace } = depsOf({ failEnsure: true });
    const runtime = new ButlerRuntime(configOf(), deps);
    await expect(runtime.start()).rejects.toThrow(/建流失败/);
    expect(runtime.status().state).toBe('failed');
    expect(runtime.status().ticker).not.toBe('running');
    expect(trace.calls).not.toContain('drain');
  });

  it('start() 幂等：连一次、建一次流（Nest 热重启/冒烟重复启动都不会多挂消费者）', async () => {
    const { deps, trace } = depsOf();
    const runtime = new ButlerRuntime(configOf(), deps);
    await Promise.all([runtime.start(), runtime.start()]);
    await runtime.start();
    expect(trace.calls.filter((c) => c.startsWith('connect:'))).toHaveLength(1);
    expect(trace.calls.filter((c) => c === 'ensureStream')).toHaveLength(1);
  });

  it('BUTLER_TICKER_ENABLED=false：只有手动触发，定时轮不启动', async () => {
    const { deps, trace } = depsOf();
    const runtime = new ButlerRuntime(configOf({ tickerEnabled: false }), deps);
    await runtime.start();
    expect(runtime.status().ticker).toBe('off');
    expect(trace.logger.warns.join('\n')).toContain('定时轮已关闭');
    expect(runtime.handleTickerRequest()).not.toBeNull();
  });
});

describe('ButlerRuntime · 唤醒循环唯一性', () => {
  it('没有 I44 runner → 明确不启动 org-wake，并说清原因（不挂空 runner 烧投递次数）', async () => {
    let started = 0;
    const { deps, trace } = depsOf({
      starter: async () => {
        started += 1;
        return { durableName: 'org-wake' };
      },
    });
    const runtime = new ButlerRuntime(configOf(), deps);
    await runtime.start();
    expect(started).toBe(0);
    expect(runtime.status()).toMatchObject({ state: 'running', wakeLoop: 'not-assembled', durableName: null });
    expect(runtime.status().reason).toBe('wake-runner-not-assembled');
    expect(trace.logger.warns.join('\n')).toContain('不得**再起第二个');
  });

  it('有 runner → 只调用一次启动器，durable 名走默认 `wake`（→ org-wake），maxDeliver = maxWakeAttempts', async () => {
    const seen: Array<{ options: Record<string, unknown>; deps: Record<string, unknown> }> = [];
    const { deps } = depsOf({
      wakeRunner: async () => ({ outcome: 'ok' as const }),
      starter: async (options, starterDeps) => {
        seen.push({ options: options as Record<string, unknown>, deps: starterDeps as Record<string, unknown> });
        return {
          durableName: 'org-wake',
          stop: () => undefined,
          done: async () => undefined,
          stats: () => ({}),
        };
      },
    });
    const runtime = new ButlerRuntime(configOf({ maxWakeAttempts: 3, orgAllowList: ['org-a'], selfPrincipals: ['agent:agt_1'] }), deps);
    await runtime.start();
    await runtime.start();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.options).toMatchObject({
      name: 'wake',
      maxConcurrentOrgs: 4,
      consumer: { maxDeliver: 3 },
      orgAllowList: ['org-a'],
      selfPrincipals: ['agent:agt_1'],
    });
    expect(seen[0]?.deps).toMatchObject({ dedupe: expect.any(Object), runner: expect.any(Function) });
    expect(runtime.status()).toMatchObject({ wakeLoop: 'running', durableName: 'org-wake' });
  });

  it('源码级守卫：启动器只有一处调用点，且本文件不自己建 consumer', () => {
    const source = readFileSync(fileURLToPath(new URL('./butler.module.ts', import.meta.url)), 'utf8');
    // 唯一的启动调用点：`this.wakeLoop = await starter(`
    expect(source.match(/this\.wakeLoop = await starter\(/g) ?? []).toHaveLength(1);
    // `startWakeLoop` 只作为默认值出现一次（`?? startWakeLoop`），不许有第二处直接调用
    expect(source.match(/\?\? startWakeLoop;/g) ?? []).toHaveLength(1);
    expect(source.match(/startWakeLoop\(/g) ?? []).toHaveLength(0);
    // 不允许出现任何 `ensureOrgEventConsumer` / `consumerName(` —— 那会造出第二个消费者
    expect(source.includes('ensureOrgEventConsumer')).toBe(false);
    expect(source.includes('consumerName(')).toBe(false);
    // 也不许在别处写死 durable 名
    expect(source.match(/name: DEFAULT_WAKE_CONSUMER_NAME/g) ?? []).toHaveLength(1);
  });
});

describe('ButlerRuntime · 停止', () => {
  it('stop：停定时器 → 停唤醒循环 → drain 连接（顺序与启动相反）', async () => {
    const { deps, trace, drained } = depsOf({
      wakeRunner: async () => ({ outcome: 'ok' as const }),
      starter: async () => {
        let stopped = false;
        return {
          durableName: 'org-wake',
          stop: () => {
            stopped = true;
            trace.calls.push('wake.stop');
          },
          done: async () => {
            trace.calls.push(`wake.done:${String(stopped)}`);
          },
          stats: () => ({}),
        };
      },
    });
    const runtime = new ButlerRuntime(configOf(), deps);
    await runtime.start();
    await runtime.stop();
    expect(trace.calls.slice(-3)).toEqual(['wake.stop', 'wake.done:true', 'drain']);
    expect(drained()).toBe(true);
    expect(runtime.status().state).toBe('stopped');
    // 停完不能还报 running（真机冒烟抓到：句柄留着回显 durable，状态却应如实说已停）
    expect(runtime.status().wakeLoop).toBe('stopped');
    expect(runtime.status().durableName).toBe('org-wake');
  });
});
