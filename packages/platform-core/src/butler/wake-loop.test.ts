import { describe, expect, it } from 'vitest';
import type { OrgEvent } from '@dsh/shared';
import { generateUlid } from '@dsh/shared';
import { startWakeLoop, type WakeLoopOptions, type WakeRunner } from './wake-loop.js';

/** 到期键口径（I36）：	ick:<id>:<fireAt>；这里只用来给事件造个业务幂等键。 */
const tickKey = (id: string, at: string): string => `tick:` + id + `:` + at;

/* ───────────────────────────── 假 NATS（只够 I34 的 ensure + consume） ───────────────────────────── */

interface FakeMessage {
  subject: string;
  payload: string;
  deliveryCount: number;
  outcome: 'pending' | 'ack' | 'nak' | 'term';
  nakDelayMs?: number;
}

class Feed {
  private readonly queue: FakeMessage[] = [];
  private readonly waiters: Array<(result: IteratorResult<FakeMessage>) => void> = [];
  stopped = false;

  push(message: FakeMessage): void {
    if (this.stopped) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: message, done: false });
      return;
    }
    this.queue.push(message);
  }

  stop(): void {
    this.stopped = true;
    while (this.waiters.length > 0) this.waiters.shift()?.({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<FakeMessage> {
    return {
      next: (): Promise<IteratorResult<FakeMessage>> => {
        if (this.queue.length > 0) {
          return Promise.resolve({ value: this.queue.shift() as FakeMessage, done: false });
        }
        if (this.stopped) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

function messageOf(event: OrgEvent, deliveryCount = 1): FakeMessage {
  return {
    subject: `dsh.org.${event.org_id}.${event.domain}.${event.type.slice(event.type.indexOf('.') + 1)}`,
    payload: JSON.stringify(event),
    deliveryCount,
    outcome: 'pending',
  };
}

/** 把 FakeMessage 包成 I34 认得的 NATS 消息面（ack/nak/term 记账）。 */
function wrap(message: FakeMessage) {
  return {
    subject: message.subject,
    string: () => message.payload,
    info: { deliveryCount: message.deliveryCount },
    headers: { get: (key: string): string | undefined => (key === 'Nats-Msg-Id' ? JSON.parse(message.payload).event_id : undefined) },
    ack(): void {
      message.outcome = 'ack';
    },
    nak(delayMs?: number): void {
      message.outcome = 'nak';
      message.nakDelayMs = delayMs;
    },
    term(): void {
      message.outcome = 'term';
    },
  };
}

interface Harness {
  feed: Feed;
  connection: {
    jetstreamManager(): Promise<{ consumers: Record<string, unknown> }>;
    jetstream(): { consumers: { get: (stream: string, opts: { name: string }) => Promise<{ consume: () => Promise<unknown> }> } };
  };
  events: FakeMessage[];
}

function makeConnection(): Harness {
  const feed = new Feed();
  const events: FakeMessage[] = [];
  // 消费循环拿到的是「已 wrap 的消息」：这里在 consume 里把 FakeMessage 流包一层
  const wrapped = {
    [Symbol.asyncIterator](): AsyncIterator<ReturnType<typeof wrap>> {
      const inner = feed[Symbol.asyncIterator]();
      return {
        async next() {
          const result = await inner.next();
          if (result.done) return { value: undefined, done: true };
          events.push(result.value);
          return { value: wrap(result.value), done: false };
        },
      };
    },
    stop(): void {
      feed.stop();
    },
  };
  const connection = {
    async jetstreamManager() {
      return {
        consumers: {
          async info() {
            const error = new Error('consumer not found') as Error & { code?: string };
            error.code = '404';
            throw error;
          },
          async add(_stream: string, config: unknown) {
            return { config };
          },
          async update(_stream: string, _name: string, config: unknown) {
            return { config };
          },
        },
      };
    },
    jetstream() {
      return {
        consumers: {
          async get() {
            return { consume: async () => wrapped };
          },
        },
      };
    },
  };
  return { feed, connection, events };
}

/* ───────────────────────────── 假依赖 ───────────────────────────── */

interface ClaimRecord {
  consumer: string;
  eventId: string;
  idempotencyKey?: string;
}

function makeDedupe(overrides: { claimed?: boolean } = {}) {
  const calls: string[] = [];
  const claims: ClaimRecord[] = [];
  const completed: string[] = [];
  const released: string[] = [];
  const dedupe = {
    async claim(input: ClaimRecord) {
      claims.push(input);
      calls.push(`claim:${input.eventId}`);
      const claimed = overrides.claimed ?? true;
      return claimed
        ? { claimed: true as const, takeover: false, attempts: 1, leaseUntil: new Date().toISOString() }
        : { claimed: false as const, reason: 'done' as const, processedAt: new Date().toISOString(), eventId: input.eventId };
    },
    async complete(input: { consumer: string; eventId: string }) {
      completed.push(input.eventId);
      calls.push(`complete:${input.eventId}`);
      return true;
    },
    async release(input: { consumer: string; eventId: string }) {
      released.push(input.eventId);
      calls.push(`release:${input.eventId}`);
      return true;
    },
  };
  return { dedupe, calls, claims, completed, released };
}

function makeWakeLog(failStart = false) {
  const starts: Array<{ orgId: string; triggerEventId: string }> = [];
  const finishes: Array<{ wakeId: string; outcome: string }> = [];
  let seq = 0;
  const wakeLog = {
    async start(input: { orgId: string; triggerEventId: string }) {
      if (failStart) throw new Error('wake_log 插入失败');
      starts.push(input);
      seq += 1;
      return { wakeId: `wk-${seq}` } as never;
    },
    async finish(wakeId: string, input: { outcome: string }) {
      finishes.push({ wakeId, outcome: input.outcome });
      return {} as never;
    },
  };
  return { wakeLog, starts, finishes };
}

function eventOf(over: Partial<OrgEvent> = {}): OrgEvent {
  return {
    event_id: generateUlid(),
    type: 'org.schedule-due',
    org_id: 'org-a',
    domain: 'org',
    subject_ref: 'schedule:sch-1',
    occurred_at: new Date().toISOString(),
    idempotency_key: tickKey('sch-1', '2026-12-04T09:00:00.000Z'),
    principal: { type: 'system', id: 'ticker' },
    ...over,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('waitFor 超时');
}

const baseOptions: WakeLoopOptions = { name: 'test-wake', maxConcurrentOrgs: 4 };

/* ───────────────────────────── 用例 ───────────────────────────── */

describe('B29-I43 唤醒循环：按 org 过滤 → 每 org 串行 → 跑一轮 → ack', () => {
  it('durable 全名 `org-<name>`；stats 初始全 0', async () => {
    const h = makeConnection();
    const { dedupe } = makeDedupe();
    const handle = await startWakeLoop(
      baseOptions,
      { connection: h.connection as never, dedupe, runner: async () => ({ outcome: 'ok' }) },
    );
    expect(handle.durableName).toBe('org-test-wake');
    expect(handle.stats()).toMatchObject({
      received: 0, selfSkipped: 0, orgFiltered: 0, duplicate: 0, ran: 0, ok: 0, failed: 0, dead: 0, stopped: false,
    });
    handle.stop();
    await handle.done();
  });

  it('默认 durable 名是 org-wake', async () => {
    const h = makeConnection();
    const { dedupe } = makeDedupe();
    const handle = await startWakeLoop({}, { connection: h.connection as never, dedupe, runner: async () => ({ outcome: 'ok' }) });
    expect(handle.durableName).toBe('org-wake');
    handle.stop();
    await handle.done();
  });

  it('一条正常事件：claim(durable 全名 + 幂等键) → runner → wakeLog ok → complete → ack', async () => {
    const h = makeConnection();
    const d = makeDedupe();
    const w = makeWakeLog();
    const seen: Array<{ orgId: string; triggerEventId: string; deliveryCount: number }> = [];
    const event = eventOf();
    const handle = await startWakeLoop(
      baseOptions,
      {
        connection: h.connection as never,
        dedupe: d.dedupe,
        wakeLog: w.wakeLog,
        runner: async (input) => {
          seen.push({ orgId: input.orgId, triggerEventId: input.triggerEventId, deliveryCount: input.deliveryCount });
          return { outcome: 'ok', detail: 'done' };
        },
      },
    );
    h.feed.push(messageOf(event));
    await waitFor(() => handle.stats().ok === 1);

    expect(seen).toEqual([{ orgId: 'org-a', triggerEventId: event.event_id, deliveryCount: 1 }]);
    expect(d.claims[0]).toEqual({
      consumer: 'org-test-wake',
      eventId: event.event_id,
      idempotencyKey: event.idempotency_key,
    });
    expect(w.starts).toEqual([{ orgId: 'org-a', triggerEventId: event.event_id }]);
    expect(w.finishes).toEqual([{ wakeId: 'wk-1', outcome: 'ok' }]);
    expect(d.completed).toEqual([event.event_id]);
    expect(d.released).toEqual([]);
    expect(h.events[0].outcome).toBe('ack');
    handle.stop();
    await handle.done();
  });

  it('自身事件（principal=butler:<org>）直接跳过：不 claim、不跑 runner', async () => {
    const h = makeConnection();
    const d = makeDedupe();
    let ran = 0;
    const handle = await startWakeLoop(
      baseOptions,
      { connection: h.connection as never, dedupe: d.dedupe, runner: async () => { ran += 1; return { outcome: 'ok' }; } },
    );
    h.feed.push(messageOf(eventOf({ principal: { type: 'agent', id: 'butler:org-a' } })));
    await waitFor(() => handle.stats().selfSkipped === 1);

    expect(ran).toBe(0);
    expect(d.claims).toEqual([]);
    expect(h.events[0].outcome).toBe('ack');
    handle.stop();
    await handle.done();
  });

  it('selfPrincipals 登记的 agent 主体也算「自己」', async () => {
    const h = makeConnection();
    const d = makeDedupe();
    let ran = 0;
    const handle = await startWakeLoop(
      { ...baseOptions, selfPrincipals: ['agent:agt_self'] },
      { connection: h.connection as never, dedupe: d.dedupe, runner: async () => { ran += 1; return { outcome: 'ok' }; } },
    );
    h.feed.push(messageOf(eventOf({ principal: { type: 'agent', id: 'agent:agt_self' } })));
    await waitFor(() => handle.stats().selfSkipped === 1);
    expect(ran).toBe(0);
    handle.stop();
    await handle.done();
  });

  it('orgAllowList 之外的组织：orgFiltered +1，不 claim 不跑', async () => {
    const h = makeConnection();
    const d = makeDedupe();
    let ran = 0;
    const handle = await startWakeLoop(
      { ...baseOptions, orgAllowList: ['org-a'] },
      { connection: h.connection as never, dedupe: d.dedupe, runner: async () => { ran += 1; return { outcome: 'ok' }; } },
    );
    h.feed.push(messageOf(eventOf({ org_id: 'org-b', subject_ref: 'schedule:sch-9' })));
    await waitFor(() => handle.stats().orgFiltered === 1);
    expect(ran).toBe(0);
    expect(d.claims).toEqual([]);
    expect(h.events[0].outcome).toBe('ack');
    handle.stop();
    await handle.done();
  });

  it('I33 判重（claim 未抢到）→ duplicate + ack，不跑 runner、不 complete', async () => {
    const h = makeConnection();
    const d = makeDedupe({ claimed: false });
    let ran = 0;
    const handle = await startWakeLoop(
      baseOptions,
      { connection: h.connection as never, dedupe: d.dedupe, runner: async () => { ran += 1; return { outcome: 'ok' }; } },
    );
    h.feed.push(messageOf(eventOf()));
    await waitFor(() => handle.stats().duplicate === 1);
    expect(ran).toBe(0);
    expect(d.completed).toEqual([]);
    expect(h.events[0].outcome).toBe('ack');
    handle.stop();
    await handle.done();
  });

  it('同一 org 两条事件串行：第二条在第一条结束后才开始', async () => {
    const h = makeConnection();
    const d = makeDedupe();
    const order: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const runner: WakeRunner = async (input) => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      order.push(`start:${input.event.event_id.slice(-4)}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push(`end:${input.event.event_id.slice(-4)}`);
      running -= 1;
      return { outcome: 'ok' };
    };
    const handle = await startWakeLoop({ ...baseOptions, maxConcurrentOrgs: 4 }, { connection: h.connection as never, dedupe: d.dedupe, runner });
    const e1 = eventOf({ subject_ref: 'schedule:sch-1' });
    const e2 = eventOf({ subject_ref: 'schedule:sch-2', idempotency_key: tickKey('sch-2', '2026-12-04T09:00:00.000Z') });
    h.feed.push(messageOf(e1));
    h.feed.push(messageOf(e2));
    await waitFor(() => handle.stats().ok === 2);

    expect(maxRunning).toBe(1);
    expect(order).toHaveLength(4);
    expect(order[0].startsWith('start:')).toBe(true);
    expect(order[1].startsWith('end:')).toBe(true);
    handle.stop();
    await handle.done();
  });

  it('不同 org 并行（两个 runner 同时在跑）', async () => {
    const h = makeConnection();
    const d = makeDedupe();
    let running = 0;
    let maxRunning = 0;
    const gate: Array<() => void> = [];
    const runner: WakeRunner = async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await new Promise<void>((resolve) => gate.push(resolve));
      running -= 1;
      return { outcome: 'ok' };
    };
    const handle = await startWakeLoop({ ...baseOptions, maxConcurrentOrgs: 4 }, { connection: h.connection as never, dedupe: d.dedupe, runner });
    h.feed.push(messageOf(eventOf({ org_id: 'org-a' })));
    h.feed.push(messageOf(eventOf({ org_id: 'org-b', subject_ref: 'schedule:sch-2', idempotency_key: tickKey('sch-2', 'x') })));
    await waitFor(() => running === 2);
    expect(maxRunning).toBe(2);
    expect(handle.stats().activeOrgs).toBe(2);
    gate.forEach((release) => release());
    await waitFor(() => handle.stats().ok === 2);
    handle.stop();
    await handle.done();
  });

  it('runner 抛异常 → failed + release + wakeLog failed + nak（retry）', async () => {
    const h = makeConnection();
    const d = makeDedupe();
    const w = makeWakeLog();
    const handle = await startWakeLoop(
      baseOptions,
      {
        connection: h.connection as never,
        dedupe: d.dedupe,
        wakeLog: w.wakeLog,
        runner: async () => {
          throw new Error('模型超时');
        },
      },
    );
    const event = eventOf();
    h.feed.push(messageOf(event));
    await waitFor(() => handle.stats().failed === 1);

    expect(d.released).toEqual([event.event_id]);
    expect(d.completed).toEqual([]);
    expect(w.finishes).toEqual([{ wakeId: 'wk-1', outcome: 'failed' }]);
    expect(h.events[0].outcome).toBe('nak');
    expect(h.events[0].nakDelayMs).toBeGreaterThan(0);
    handle.stop();
    await handle.done();
  });

  it('runner 返回 failed 且 retryable:false → dead + term（不再重投），但仍 release', async () => {
    const h = makeConnection();
    const d = makeDedupe();
    const handle = await startWakeLoop(
      baseOptions,
      {
        connection: h.connection as never,
        dedupe: d.dedupe,
        runner: async () => ({ outcome: 'failed', reason: '主体已吊销', retryable: false }),
      },
    );
    h.feed.push(messageOf(eventOf()));
    await waitFor(() => handle.stats().dead === 1);
    expect(d.released).toHaveLength(1);
    expect(h.events[0].outcome).toBe('term');
    handle.stop();
    await handle.done();
  });

  it('失败后重投成功：第一次 release，第二次 complete（不重复计 ok）', async () => {
    const h = makeConnection();
    const d = makeDedupe();
    let attempt = 0;
    const handle = await startWakeLoop(
      baseOptions,
      {
        connection: h.connection as never,
        dedupe: d.dedupe,
        runner: async () => {
          attempt += 1;
          return attempt === 1 ? { outcome: 'failed', reason: 'temporary' } : { outcome: 'ok' };
        },
      },
    );
    const event = eventOf();
    h.feed.push(messageOf(event, 1));
    await waitFor(() => handle.stats().failed === 1);
    expect(h.events[0].outcome).toBe('nak');
    h.feed.push(messageOf(event, 2));
    await waitFor(() => handle.stats().ok === 1);

    expect(d.released).toEqual([event.event_id]);
    expect(d.completed).toEqual([event.event_id]);
    expect(h.events[1].outcome).toBe('ack');
    handle.stop();
    await handle.done();
  });

  it('wakeLog 缺省：不记账也照常跑（不抛）', async () => {
    const h = makeConnection();
    const d = makeDedupe();
    const handle = await startWakeLoop(
      baseOptions,
      { connection: h.connection as never, dedupe: d.dedupe, runner: async () => ({ outcome: 'ok' }) },
    );
    h.feed.push(messageOf(eventOf()));
    await waitFor(() => handle.stats().ok === 1);
    expect(d.completed).toHaveLength(1);
    handle.stop();
    await handle.done();
  });

  it('wakeLog.start 抛错：不中断唤醒，finish 不再被调', async () => {
    const h = makeConnection();
    const d = makeDedupe();
    const w = makeWakeLog(true);
    const errors: string[] = [];
    const handle = await startWakeLoop(
      { ...baseOptions, onError: (error) => errors.push(error.message) },
      { connection: h.connection as never, dedupe: d.dedupe, wakeLog: w.wakeLog, runner: async () => ({ outcome: 'ok' }) },
    );
    h.feed.push(messageOf(eventOf()));
    await waitFor(() => handle.stats().ok === 1);
    expect(w.finishes).toEqual([]);
    expect(errors.some((m) => m.includes('wake_log 插入失败'))).toBe(true);
    handle.stop();
    await handle.done();
  });

  it('maxConcurrentOrgs 非法直接拒', async () => {
    const h = makeConnection();
    const { dedupe } = makeDedupe();
    await expect(
      startWakeLoop({ ...baseOptions, maxConcurrentOrgs: 0 }, { connection: h.connection as never, dedupe, runner: async () => ({ outcome: 'ok' }) }),
    ).rejects.toThrow(/maxConcurrentOrgs 必须是正整数/);
  });

  it('stop 幂等；done 等循环退出；stats.stopped 置位', async () => {
    const h = makeConnection();
    const d = makeDedupe();
    const handle = await startWakeLoop(baseOptions, { connection: h.connection as never, dedupe: d.dedupe, runner: async () => ({ outcome: 'ok' }) });
    handle.stop();
    handle.stop();
    await handle.done();
    expect(handle.stats().stopped).toBe(true);
    expect(handle.stats().activeOrgs).toBe(0);
  });

  it('stats 六项累计自洽（自身 1 + 过滤 1 + 重复 1 + 成功 1）', async () => {
    const h = makeConnection();
    // claim 只对一条放行，其余判重
    let claims = 0;
    const dedupe = {
      async claim(input: ClaimRecord) {
        claims += 1;
        return claims === 2
          ? { claimed: true as const, takeover: false, attempts: 1, leaseUntil: new Date().toISOString() }
          : { claimed: false as const, reason: 'done' as const, processedAt: new Date().toISOString(), eventId: input.eventId };
      },
      async complete() { return true; },
      async release() { return true; },
    };
    const handle = await startWakeLoop(
      { ...baseOptions, orgAllowList: ['org-a'] },
      { connection: h.connection as never, dedupe, runner: async () => ({ outcome: 'ok' }) },
    );
    h.feed.push(messageOf(eventOf({ principal: { type: 'agent', id: 'butler:org-a' } })));       // self
    h.feed.push(messageOf(eventOf({ org_id: 'org-z', subject_ref: 'schedule:z', idempotency_key: 'k-z' }))); // filtered
    h.feed.push(messageOf(eventOf({ subject_ref: 'schedule:dupe', idempotency_key: 'k-dupe' })));  // claim#1 → duplicate
    h.feed.push(messageOf(eventOf({ subject_ref: 'schedule:ok', idempotency_key: 'k-ok' })));      // claim#2 → ok
    await waitFor(() => handle.stats().ok === 1 && handle.stats().duplicate === 1 && handle.stats().received === 4);

    expect(handle.stats()).toMatchObject({
      received: 4, selfSkipped: 1, orgFiltered: 1, duplicate: 1, ran: 1, ok: 1, failed: 0, dead: 0,
    });
    handle.stop();
    await handle.done();
  });
});
