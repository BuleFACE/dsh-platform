import { describe, expect, it } from 'vitest';
import { generateUlid, type OrgEvent } from '@dsh/shared';
import {
  DEFAULT_ACK_WAIT_MS,
  DEFAULT_MAX_ACK_PENDING,
  DEFAULT_MAX_DELIVER,
  buildOrgEventConsumerConfig,
  consumerName,
  diffOrgEventConsumerConfig,
  ensureOrgEventConsumer,
  parseOrgEventMessage,
  runOrgEventConsumer,
  type ConsumersManagerLike,
  type OrgEventConsumerConfig,
  type OrgEventMessageLike,
  type OrgEventMessagesLike,
} from './consumer.js';

function event(over: Partial<OrgEvent> = {}): OrgEvent {
  return {
    event_id: generateUlid(1_700_000_000_000),
    type: 'org.morning',
    org_id: 'org-a',
    domain: 'org',
    subject_ref: 'org:org-a',
    occurred_at: '2026-12-05T01:00:00.000Z',
    principal: { type: 'agent', id: 'agt_butler1' },
    ...over,
  };
}

interface Delivered extends OrgEventMessageLike {
  actions: string[];
  nakDelay?: number;
}

function message(body: unknown, over: { deliveryCount?: number; msgId?: string } = {}): Delivered {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const msg: Delivered = {
    subject: 'dsh.org.org-a.org.morning',
    actions: [],
    string: () => text,
    info: { deliveryCount: over.deliveryCount ?? 1 },
    headers:
      over.msgId === undefined
        ? undefined
        : { get: (key: string) => (key.toLowerCase() === 'nats-msg-id' ? over.msgId : undefined) },
    ack() {
      msg.actions.push('ack');
    },
    nak(delayMs?: number) {
      msg.actions.push('nak');
      msg.nakDelay = delayMs;
    },
    term() {
      msg.actions.push('term');
    },
  };
  return msg;
}

/** 可控的异步消息流：push 一条就交给循环，end 结束迭代。 */
class FakeMessages implements OrgEventMessagesLike {
  private readonly queue: OrgEventMessageLike[] = [];
  private readonly waiters: Array<(result: IteratorResult<OrgEventMessageLike>) => void> = [];
  private closed = false;
  stopCalls = 0;

  push(msg: OrgEventMessageLike): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: msg, done: false });
    else this.queue.push(msg);
  }

  end(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined as never, done: true });
  }

  stop(): void {
    this.stopCalls += 1;
    this.end();
  }

  [Symbol.asyncIterator](): AsyncIterator<OrgEventMessageLike> {
    return {
      next: () => {
        const queued = this.queue.shift();
        if (queued) return Promise.resolve({ value: queued, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`等待超时：${label}`);
}

describe('consumer 配置（B29-I34）', () => {
  it('durable 名统一加 org- 前缀', () => {
    expect(consumerName('wake')).toBe('org-wake');
    expect(consumerName('org-wake')).toBe('org-wake');
    expect(consumerName('  wake  ')).toBe('org-wake');
    expect(() => consumerName('   ')).toThrow(/name 不能为空/);
  });

  it('目标配置：explicit ack / 从 all 起 / 5 次投递 / 30s ack_wait / 64 在飞 / filter dsh.org.>', () => {
    const config = buildOrgEventConsumerConfig({ name: 'wake' });
    expect(config).toMatchObject({
      durable_name: 'org-wake',
      ack_policy: 'explicit',
      deliver_policy: 'all',
      replay_policy: 'instant',
      filter_subjects: ['dsh.org.>'],
      max_deliver: DEFAULT_MAX_DELIVER,
      ack_wait: DEFAULT_ACK_WAIT_MS * 1_000_000,
      max_ack_pending: DEFAULT_MAX_ACK_PENDING,
    });
    expect(buildOrgEventConsumerConfig({ name: 'wake', deliverPolicy: 'new' }).deliver_policy).toBe('new');
    expect(buildOrgEventConsumerConfig({ name: 'wake', deliverPolicy: 'last' }).deliver_policy).toBe('last');
  });

  it('非法配置直接拒', () => {
    expect(() => buildOrgEventConsumerConfig({ name: 'w', maxDeliver: 0 })).toThrow(/maxDeliver/);
    expect(() => buildOrgEventConsumerConfig({ name: 'w', ackWaitMs: 0 })).toThrow(/ackWaitMs/);
    expect(() => buildOrgEventConsumerConfig({ name: 'w', maxAckPending: 1.5 })).toThrow(/maxAckPending/);
    expect(() => buildOrgEventConsumerConfig({ name: 'w', filterSubjects: [] })).toThrow(/filterSubjects/);
  });

  it('漂移只比关注字段，filter_subjects 排序不算漂移', () => {
    const desired = buildOrgEventConsumerConfig({ name: 'wake' });
    expect(diffOrgEventConsumerConfig(desired, desired)).toEqual([]);
    expect(
      diffOrgEventConsumerConfig(
        { ...desired, filter_subjects: ['dsh.org.b.>', 'dsh.org.a.>'] },
        { ...desired, filter_subjects: ['dsh.org.a.>', 'dsh.org.b.>'] },
      ),
    ).toEqual([]);
    expect(diffOrgEventConsumerConfig({ ...desired, max_deliver: 9 }, desired)).toEqual(['max_deliver']);
  });
});

interface FakeConsumers extends ConsumersManagerLike {
  calls: string[];
  existing: OrgEventConsumerConfig | null;
  infoError?: Error;
  lastAdded?: OrgEventConsumerConfig;
  lastUpdated?: OrgEventConsumerConfig;
}

function fakeConsumers(existing: OrgEventConsumerConfig | null): FakeConsumers {
  const m: FakeConsumers = {
    calls: [],
    existing,
    async info(stream, name) {
      m.calls.push(`info:${stream}/${name}`);
      if (m.infoError) throw m.infoError;
      if (m.existing === null) {
        const error = new Error('consumer not found') as Error & { code?: string };
        error.code = '404';
        throw error;
      }
      return { config: m.existing as never };
    },
    async add(stream, config) {
      m.calls.push(`add:${stream}`);
      m.lastAdded = config as OrgEventConsumerConfig;
      m.existing = config as OrgEventConsumerConfig;
      return { config: config as never };
    },
    async update(stream, name, config) {
      m.calls.push(`update:${stream}/${name}`);
      m.lastUpdated = config as OrgEventConsumerConfig;
      m.existing = config as OrgEventConsumerConfig;
      return { config: config as never };
    },
  };
  return m;
}

const fakeConn = { jetstreamManager: async () => ({ consumers: fakeConsumers(null) }) as never };

describe('ensureOrgEventConsumer（B29-I34）', () => {
  it('不存在 → created，提交的就是目标配置', async () => {
    const manager = fakeConsumers(null);
    const result = await ensureOrgEventConsumer(fakeConn, { name: 'wake' }, { manager: async () => manager });
    expect(result.action).toBe('created');
    expect(manager.lastAdded).toMatchObject({ durable_name: 'org-wake', ack_policy: 'explicit', max_deliver: 5 });
    expect(manager.calls).toEqual(['info:ORG_EVENTS/org-wake', 'add:ORG_EVENTS']);
  });

  it('一致 → unchanged，不 add 不 update', async () => {
    const manager = fakeConsumers(buildOrgEventConsumerConfig({ name: 'wake' }));
    const result = await ensureOrgEventConsumer(fakeConn, { name: 'wake' }, { manager: async () => manager });
    expect(result.action).toBe('unchanged');
    expect(manager.calls).toEqual(['info:ORG_EVENTS/org-wake']);
  });

  it('max_deliver 漂移 → updated，且顺带保留 server 独有字段', async () => {
    const manager = fakeConsumers({ ...buildOrgEventConsumerConfig({ name: 'wake' }), max_deliver: 99, num_replicas: 1 } as never);
    const result = await ensureOrgEventConsumer(fakeConn, { name: 'wake' }, { manager: async () => manager });
    expect(result.action).toBe('updated');
    expect(result.drifted).toEqual(['max_deliver']);
    expect(manager.lastUpdated).toMatchObject({ max_deliver: 5, num_replicas: 1, durable_name: 'org-wake' });
  });

  it('deliver_policy 漂移只记录不覆盖（server 不允许改起点）', async () => {
    const manager = fakeConsumers({ ...buildOrgEventConsumerConfig({ name: 'wake' }), deliver_policy: 'new' } as never);
    const result = await ensureOrgEventConsumer(fakeConn, { name: 'wake' }, { manager: async () => manager });
    expect(result.action).toBe('unchanged');
    expect(result.drifted).toEqual(['deliver_policy']);
    expect(manager.calls).toEqual(['info:ORG_EVENTS/org-wake']);
  });

  it('NATS 未就绪：重试后成功；用尽大声失败', async () => {
    const manager = fakeConsumers(null);
    let first = true;
    const sleeps: number[] = [];
    const ok = await ensureOrgEventConsumer(
      fakeConn,
      { name: 'wake' },
      {
        manager: async () => {
          if (first) {
            first = false;
            throw new Error('connect ECONNREFUSED');
          }
          return manager;
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    );
    expect(ok.action).toBe('created');
    expect(sleeps).toEqual([500]);

    await expect(
      ensureOrgEventConsumer(
        fakeConn,
        { name: 'wake' },
        {
          attempts: 2,
          manager: async () => Promise.reject(new Error('no nats')),
          sleep: async () => {},
        },
      ),
    ).rejects.toThrow(/org-wake 建 consumer 失败（尝试 2 次）/);
    await expect(
      ensureOrgEventConsumer(fakeConn, { name: 'wake' }, { attempts: 0 }),
    ).rejects.toThrow(/attempts 非法/);
  });

  it('info 非 404 的错误原样上抛（权限/集群故障不当成「不存在」）', async () => {
    const manager = fakeConsumers(null);
    manager.infoError = Object.assign(new Error('permissions violation'), { code: '503' });
    await expect(
      ensureOrgEventConsumer(fakeConn, { name: 'wake' }, { attempts: 1, manager: async () => manager }),
    ).rejects.toThrow(/尝试 1 次/);
  });
});

describe('parseOrgEventMessage（B29-I34）', () => {
  it('合法信封解析成功；坏 JSON / 校验不过返回原因', () => {
    const ok = parseOrgEventMessage({ string: () => JSON.stringify(event()) });
    expect(ok.ok).toBe(true);

    expect(parseOrgEventMessage({ string: () => '{not json' })).toMatchObject({ ok: false, reason: 'bad-json' });
    expect(parseOrgEventMessage({ string: () => JSON.stringify({ ...event(), domain: 'task' }) })).toMatchObject({
      ok: false,
      reason: 'domain_type_mismatch',
    });
  });
});

describe('runOrgEventConsumer 投递语义（B29-I34）', () => {
  it('ack：处理成功即 ack，下一轮继续', async () => {
    const messages = new FakeMessages();
    const seen: string[] = [];
    const handle = runOrgEventConsumer({
      messages,
      handler: (d) => {
        seen.push(d.event.event_id);
        return 'ack';
      },
    });
    const first = message(event());
    messages.push(first);
    await until(() => handle.stats().acked === 1, 'ack');
    expect(first.actions).toEqual(['ack']);
    expect(seen).toHaveLength(1);
    messages.end();
    await handle.done();
  });

  it('retry：nak 带线性退避；deliveryCount 每次来自消息', async () => {
    const messages = new FakeMessages();
    const handle = runOrgEventConsumer({ messages, handler: () => 'retry' });
    const first = message(event(), { deliveryCount: 1 });
    const second = message(event(), { deliveryCount: 2 });
    messages.push(first);
    await until(() => first.actions.length === 1, 'first nak');
    messages.push(second);
    await until(() => second.actions.length === 1, 'second nak');
    expect(first.actions).toEqual(['nak']);
    expect(first.nakDelay).toBe(500);
    expect(second.nakDelay).toBe(1_000);
    expect(handle.stats()).toMatchObject({ received: 2, retried: 2, acked: 0 });
    messages.end();
    await handle.done();
  });

  it('retry 到 max_deliver → 转 term（毒消息不死循环）', async () => {
    const messages = new FakeMessages();
    const handle = runOrgEventConsumer({ messages, handler: () => 'retry', maxDeliver: 3 });
    const last = message(event(), { deliveryCount: 3 });
    messages.push(last);
    await until(() => last.actions.length === 1, 'term');
    expect(last.actions).toEqual(['term']);
    expect(handle.stats()).toMatchObject({ retried: 0, dropped: 1 });
    messages.end();
    await handle.done();
  });

  it('drop：直接 term（不重投）', async () => {
    const messages = new FakeMessages();
    const handle = runOrgEventConsumer({ messages, handler: () => 'drop' });
    const msg = message(event());
    messages.push(msg);
    await until(() => msg.actions.length === 1, 'term');
    expect(msg.actions).toEqual(['term']);
    expect(handle.stats().dropped).toBe(1);
    messages.end();
    await handle.done();
  });

  it('handler 抛异常 → 记 handlerErrors 并 nak（不让一条坏消息打死循环）', async () => {
    const messages = new FakeMessages();
    const errors: string[] = [];
    const handle = runOrgEventConsumer({
      messages,
      handler: () => {
        throw new Error('模型超时');
      },
      onError: (error) => {
        errors.push(error.message);
      },
    });
    const msg = message(event());
    messages.push(msg);
    await until(() => msg.actions.length === 1, 'nak');
    expect(msg.actions).toEqual(['nak']);
    expect(handle.stats()).toMatchObject({ handlerErrors: 1, retried: 1 });
    expect(errors).toEqual(['模型超时']);
    messages.end();
    await handle.done();
  });

  it('坏消息（坏 JSON / 校验不过）直接 term，且不调 handler', async () => {
    const messages = new FakeMessages();
    let handled = 0;
    const handle = runOrgEventConsumer({
      messages,
      handler: () => {
        handled += 1;
        return 'ack';
      },
    });
    const badJson = message('{oops');
    const badEvent = message({ ...event(), event_id: 'not-a-ulid' });
    messages.push(badJson);
    await until(() => badJson.actions.length === 1, 'term1');
    messages.push(badEvent);
    await until(() => badEvent.actions.length === 1, 'term2');
    expect(badJson.actions).toEqual(['term']);
    expect(badEvent.actions).toEqual(['term']);
    expect(handled).toBe(0);
    expect(handle.stats()).toMatchObject({ invalid: 2, acked: 0 });
    messages.end();
    await handle.done();
  });

  it('delivery 里带 subject / msgId / deliveryCount，handler 能直接拿去幂等', async () => {
    const messages = new FakeMessages();
    const got: Array<Record<string, unknown>> = [];
    const handle = runOrgEventConsumer({
      messages,
      handler: (d) => {
        got.push({ subject: d.subject, msgId: d.msgId, deliveryCount: d.deliveryCount, eventId: d.event.event_id });
        return 'ack';
      },
    });
    const ev = event();
    const msg = message(ev, { msgId: ev.event_id, deliveryCount: 2 });
    messages.push(msg);
    await until(() => got.length === 1, 'handler');
    expect(got[0]).toEqual({
      subject: 'dsh.org.org-a.org.morning',
      msgId: ev.event_id,
      deliveryCount: 2,
      eventId: ev.event_id,
    });
    messages.end();
    await handle.done();
  });

  it('stop：停止拉取、done 收敛、stats 标记 stopped', async () => {
    const messages = new FakeMessages();
    const handle = runOrgEventConsumer({ messages, handler: () => 'ack' });
    handle.stop();
    await handle.done();
    expect(messages.stopCalls).toBe(1);
    expect(handle.stats().stopped).toBe(true);
  });

  it('串行处理：前一条没处理完不会开始下一条（组织内因果不乱序）', async () => {
    const messages = new FakeMessages();
    const order: string[] = [];
    let release: (() => void) | undefined;
    const handle = runOrgEventConsumer({
      messages,
      handler: async (d) => {
        order.push(`start:${d.event.subject_ref}`);
        if (d.event.subject_ref === 'first') {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        order.push(`end:${d.event.subject_ref}`);
        return 'ack';
      },
    });
    messages.push(message(event({ subject_ref: 'first' })));
    messages.push(message(event({ subject_ref: 'second' })));
    await until(() => order.length === 1, 'first start');
    expect(order).toEqual(['start:first']);
    release?.();
    await until(() => handle.stats().acked === 2, 'both acked');
    expect(order).toEqual(['start:first', 'end:first', 'start:second', 'end:second']);
    messages.end();
    await handle.done();
  });
});
