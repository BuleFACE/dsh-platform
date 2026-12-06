import { describe, expect, it } from 'vitest';
import type { StreamConfig } from 'nats';
import {
  buildOrgEventsStreamConfig,
  diffStreamConfig,
  ensureOrgEventsStream,
  mergeStreamConfig,
  NANOS_PER_MS,
  ORG_EVENTS_DUPLICATE_WINDOW_MS,
  ORG_EVENTS_MAX_AGE_MS,
  ORG_EVENTS_MAX_BYTES,
  ORG_EVENTS_STREAM,
  ORG_EVENTS_SUBJECTS,
  type StreamsManagerLike,
} from './stream.js';

function desired(): StreamConfig {
  return buildOrgEventsStreamConfig();
}

interface FakeManager extends StreamsManagerLike {
  calls: string[];
  existing: StreamConfig | null;
  infoError?: Error;
  addError?: Error;
  updateError?: Error;
  lastAdded?: StreamConfig;
  lastUpdated?: StreamConfig;
}

function fakeManager(existing: StreamConfig | null): FakeManager {
  const m: FakeManager = {
    calls: [],
    existing,
    async info(name: string) {
      m.calls.push(`info:${name}`);
      if (m.infoError) throw m.infoError;
      if (m.existing === null) {
        const error = new Error('stream not found') as Error & { code?: string };
        error.code = '404';
        throw error;
      }
      return { config: m.existing };
    },
    async add(config: StreamConfig) {
      m.calls.push('add');
      if (m.addError) throw m.addError;
      m.lastAdded = config;
      m.existing = config;
      return { config };
    },
    async update(name: string, config: StreamConfig) {
      m.calls.push(`update:${name}`);
      if (m.updateError) throw m.updateError;
      m.lastUpdated = config;
      m.existing = config;
      return { config };
    },
  };
  return m;
}

describe('ORG_EVENTS 目标配置（B29-I30）', () => {
  it('流名/主题/保留策略/容量/副本数都是定值', () => {
    const cfg = desired();
    expect(cfg.name).toBe(ORG_EVENTS_STREAM);
    expect(cfg.name).toBe('ORG_EVENTS');
    expect(cfg.subjects).toEqual([...ORG_EVENTS_SUBJECTS]);
    expect(cfg.subjects).toEqual(['dsh.org.>']);
    expect(cfg.retention).toBe('limits');
    expect(cfg.discard).toBe('old');
    expect(cfg.storage).toBe('file');
    expect(cfg.num_replicas).toBe(1);
    expect(cfg.max_age).toBe(7 * 24 * 3600 * 1000 * NANOS_PER_MS);
    expect(ORG_EVENTS_MAX_AGE_MS).toBe(604_800_000);
    expect(cfg.max_bytes).toBe(ORG_EVENTS_MAX_BYTES);
    expect(cfg.duplicate_window).toBe(2 * 60 * 1000 * NANOS_PER_MS);
    expect(cfg.allow_msg_ttl).toBe(true);
  });
});

describe('ensureOrgEventsStream：建流与对齐（B29-I30）', () => {
  it('流不存在 → created，且提交的就是目标配置', async () => {
    const manager = fakeManager(null);
    const result = await ensureOrgEventsStream({ jetstreamManager: async () => manager as never }, { manager: async () => manager });

    expect(result.action).toBe('created');
    expect(result.drifted).toEqual([]);
    expect(manager.lastAdded).toMatchObject({ name: 'ORG_EVENTS', subjects: ['dsh.org.>'], max_age: 604_800_000 * NANOS_PER_MS });
    expect(manager.calls).toEqual(['info:ORG_EVENTS', 'add']);
  });

  it('流已存在且配置一致 → unchanged，不 add 不 update', async () => {
    const manager = fakeManager(desired());
    const result = await ensureOrgEventsStream({ jetstreamManager: async () => manager as never }, { manager: async () => manager });

    expect(result.action).toBe('unchanged');
    expect(result.drifted).toEqual([]);
    expect(manager.calls).toEqual(['info:ORG_EVENTS']);
  });

  it('max_age 漂移（被人改成 1 天）→ updated，且只覆盖本条关心的字段', async () => {
    const drifted = { ...desired(), max_age: 24 * 3600 * 1000 * NANOS_PER_MS, allow_rollup_hdrs: true } as StreamConfig;
    const manager = fakeManager(drifted);
    const result = await ensureOrgEventsStream({ jetstreamManager: async () => manager as never }, { manager: async () => manager });

    expect(result.action).toBe('updated');
    expect(result.drifted).toEqual(['max_age']);
    expect(manager.lastUpdated).toMatchObject({
      max_age: 604_800_000 * NANOS_PER_MS,
      // 未列入对齐字段的保持原值（update 是整体替换，不能把它冲掉）
      allow_rollup_hdrs: true,
      name: 'ORG_EVENTS',
    });
  });

  it('缺 allow_msg_ttl（老流未开 per-message TTL）→ updated，漂移单列 allow_msg_ttl，合并后补齐', async () => {
    // 老服务端 / 老建流路径回包里不带这个字段（等价 false），目标配置要求 true。
    const existingWithoutTtl = {
      name: 'ORG_EVENTS',
      subjects: ['dsh.org.>'],
      retention: 'limits',
      discard: 'old',
      storage: 'file',
      num_replicas: 1,
      max_age: ORG_EVENTS_MAX_AGE_MS * NANOS_PER_MS,
      max_bytes: ORG_EVENTS_MAX_BYTES,
      duplicate_window: ORG_EVENTS_DUPLICATE_WINDOW_MS * NANOS_PER_MS,
    } as StreamConfig;
    const manager = fakeManager(existingWithoutTtl);
    const result = await ensureOrgEventsStream({ jetstreamManager: async () => manager as never }, { manager: async () => manager });

    expect(result.action).toBe('updated');
    expect(result.drifted).toEqual(['allow_msg_ttl']);
    expect(manager.lastUpdated).toMatchObject({ allow_msg_ttl: true });
  });

  it('allow_msg_ttl 已为 true → 不算漂移，unchanged 不 update', async () => {
    const manager = fakeManager(desired());
    const result = await ensureOrgEventsStream({ jetstreamManager: async () => manager as never }, { manager: async () => manager });

    expect(result.action).toBe('unchanged');
    expect(result.drifted).toEqual([]);
    expect(manager.calls).toEqual(['info:ORG_EVENTS']);
  });

  it('subjects / discard / replicas 同时漂移 → 全部列出', async () => {
    const drifted = {
      ...desired(),
      subjects: ['dsh.org.org-a.>'],
      discard: 'new',
      num_replicas: 3,
    } as StreamConfig;
    const manager = fakeManager(drifted);
    const result = await ensureOrgEventsStream({ jetstreamManager: async () => manager as never }, { manager: async () => manager });

    expect(result.action).toBe('updated');
    expect(result.drifted).toEqual(['subjects', 'discard', 'num_replicas']);
    expect(manager.lastUpdated).toMatchObject({ subjects: ['dsh.org.>'], discard: 'old', num_replicas: 1 });
  });

  it('subjects 顺序不同不算漂移（NATS 不保证顺序）', async () => {
    const actual = { ...desired(), subjects: ['dsh.org.>'] } as StreamConfig;
    expect(diffStreamConfig(actual, { ...desired(), subjects: ['dsh.org.>'] })).toEqual([]);
    expect(
      diffStreamConfig({ ...actual, subjects: ['dsh.org.b.>', 'dsh.org.a.>'] }, { ...desired(), subjects: ['dsh.org.a.>', 'dsh.org.b.>'] }),
    ).toEqual([]);
  });

  it('NATS 未就绪：重试后成功（第 2 次成功）', async () => {
    const manager = fakeManager(null);
    let first = true;
    const sleeps: number[] = [];
    const result = await ensureOrgEventsStream(
      { jetstreamManager: async () => manager as never },
      {
        attempts: 3,
        retryDelayMs: 100,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        manager: async () => {
          if (first) {
            first = false;
            throw new Error('connect ECONNREFUSED');
          }
          return manager;
        },
      },
    );
    expect(result.action).toBe('created');
    expect(sleeps).toEqual([100]);
  });

  it('重试用尽 → 抛出带尝试次数的错误（启动兜底必须大声失败，不能静默带病启动）', async () => {
    const sleeps: number[] = [];
    await expect(
      ensureOrgEventsStream(
        { jetstreamManager: async () => Promise.reject(new Error('down')) },
        {
          attempts: 2,
          retryDelayMs: 50,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
          manager: async () => Promise.reject(new Error('no nats')),
        },
      ),
    ).rejects.toThrow(/ORG_EVENTS 建流失败（尝试 2 次）/);
    expect(sleeps).toEqual([50]);
  });

  it('非法 attempts 直接拒', async () => {
    await expect(
      ensureOrgEventsStream({ jetstreamManager: async () => fakeManager(null) as never }, { attempts: 0 }),
    ).rejects.toThrow(/attempts 非法/);
  });

  it('info 报非 404 的错（权限/集群故障）→ 原样上抛，不当「流不存在」去建', async () => {
    const manager = fakeManager(null);
    manager.infoError = Object.assign(new Error('permissions violation'), { code: '503' });
    await expect(
      ensureOrgEventsStream({ jetstreamManager: async () => manager as never }, { attempts: 1, manager: async () => manager }),
    ).rejects.toThrow(/尝试 1 次/);
    expect(manager.calls).toEqual(['info:ORG_EVENTS']);
  });

  /* ───── 真客户端形状守卫（I30 修正）：seam 必须按 `{streams:{info,add,update}}` 建 ───── */

  it('真客户端形状：jetstreamManager() 返回 {streams:{info,add,update}} —— 生产分支从 .streams 取管理面', async () => {
    const inner = fakeManager(null);
    const seen: string[] = [];
    // 与 nats 2.29 的 JetStreamManager 同形：流管理挂在 streams 子面，manager 顶层没有 info/add/update
    const connection = {
      jetstreamManager: async () => ({
        streams: {
          info: async (name: string) => {
            seen.push(`info:${name}`);
            return inner.info(name);
          },
          add: async (config: StreamConfig) => {
            seen.push('add');
            return inner.add(config);
          },
          update: async (name: string, config: StreamConfig) => {
            seen.push(`update:${name}`);
            return inner.update(name, config);
          },
        },
      }),
    };

    const result = await ensureOrgEventsStream(connection);

    expect(result.action).toBe('created');
    expect(seen).toEqual([`info:${ORG_EVENTS_STREAM}`, 'add']);
    expect(inner.lastAdded).toMatchObject({ name: 'ORG_EVENTS', subjects: ['dsh.org.>'] });
  });

  it('旧错形状守卫：manager 顶层只有 info/add/update（没有 streams）→ 明确失败，不得被当成管理面', async () => {
    const inner = fakeManager(null);
    const wrongShaped = {
      jetstreamManager: async () => ({
        info: inner.info.bind(inner),
        add: inner.add.bind(inner),
        update: inner.update.bind(inner),
      }),
    };

    await expect(ensureOrgEventsStream(wrongShaped, { attempts: 1 })).rejects.toThrow(
      /ORG_EVENTS 建流失败（尝试 1 次）/,
    );
    // 顶层方法一次都不该被调到：错形状必须炸在这里，而不是「碰巧能用」
    expect(inner.calls).toEqual([]);
  });
});

describe('mergeStreamConfig（B29-I30）', () => {
  it('保留服务端独有字段，覆盖对齐字段，name 永远用现有的', () => {
    const merged = mergeStreamConfig(
      { name: 'ORG_EVENTS', subjects: ['dsh.org.>'], max_age: 1, allow_direct: true } as StreamConfig,
      { name: 'ORG_EVENTS', subjects: ['dsh.org.>'], max_age: 99, studio: undefined } as StreamConfig,
    );
    expect(merged).toMatchObject({ name: 'ORG_EVENTS', max_age: 99, allow_direct: true });
    expect(Object.prototype.hasOwnProperty.call(merged, 'studio')).toBe(true);
  });
});
