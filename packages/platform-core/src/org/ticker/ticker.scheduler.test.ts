import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgEvent } from '@dsh/shared';
import { scheduleDueEvent, taskDueEvent, type ScanDueResult } from './scanner.js';
import {
  TICKER_INTERVAL_MS,
  TickerScheduler,
  assertAsOfWithinRange,
  type TickerPublishPort,
  type TickerScanPort,
} from './ticker.scheduler.js';
import type { OrgEventPublishResult } from '../events/publisher.js';

const AT = '2026-12-04T09:30:00.000Z';

function scheduleEvent(scheduleId = 'sch_1', orgId = 'org-a', fireAt = '2026-12-04T09:00:00.000Z'): OrgEvent {
  return scheduleDueEvent(
    { scheduleId, orgId, ownerType: 'agent', ownerId: 'butler:org-a', title: 't', payload: {}, fireAt },
    AT,
  );
}

function taskEvent(taskId = 'tsk_1', orgId = 'org-a', dueAt = '2026-12-04T09:00:00.000Z'): OrgEvent {
  return taskDueEvent({ taskId, orgId, dueAt }, AT);
}

function scanResult(events: OrgEvent[]): ScanDueResult {
  return {
    scannedAt: AT,
    events,
    schedules: events
      .filter((event) => event.type === 'org.schedule-due')
      .map((event) => ({
        scheduleId: event.subject_ref.replace('schedule:', ''),
        orgId: event.org_id,
        fireAt: '2026-12-04T09:00:00.000Z',
        nextFireAt: null,
        status: 'fired' as const,
        eventId: event.event_id,
      })),
    tasks: events
      .filter((event) => event.type === 'task.due')
      .map((event) => ({
        taskId: event.subject_ref.replace('task:', ''),
        orgId: event.org_id,
        dueAt: '2026-12-04T09:00:00.000Z',
        eventId: event.event_id,
      })),
    skipped: [],
  };
}

interface Harness {
  scheduler: TickerScheduler;
  published: Array<{ eventId: string; subject: string }>;
  scanCalls: Array<Record<string, unknown> | undefined>;
  logs: string[];
  warns: string[];
}

function harnessOf(options: {
  events?: OrgEvent[];
  scan?: (options?: Record<string, unknown>) => Promise<ScanDueResult>;
  publish?: (event: unknown) => Promise<OrgEventPublishResult>;
  intervalMs?: number;
  runOnStart?: boolean;
} = {}): Harness {
  const published: Array<{ eventId: string; subject: string }> = [];
  const scanCalls: Array<Record<string, unknown> | undefined> = [];
  const logs: string[] = [];
  const warns: string[] = [];
  const events = options.events ?? [scheduleEvent()];

  const scanner: TickerScanPort = {
    async scan(scanOptions) {
      scanCalls.push(scanOptions as Record<string, unknown> | undefined);
      if (options.scan !== undefined) return options.scan(scanOptions as Record<string, unknown> | undefined);
      return scanResult(events);
    },
  };
  const publisher: TickerPublishPort = {
    async publish(event) {
      const one = event as OrgEvent;
      if (options.publish !== undefined) return options.publish(event);
      published.push({ eventId: one.event_id, subject: `dsh.org.${one.org_id}.x` });
      return { ok: true, eventId: one.event_id, subject: `dsh.org.${one.org_id}.x`, seq: published.length, duplicate: false, attempts: 1 };
    },
  };
  const scheduler = new TickerScheduler(
    { scanner, publisher },
    {
      ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
      ...(options.runOnStart === undefined ? {} : { runOnStart: options.runOnStart }),
      logger: { log: (m) => logs.push(m), warn: (m) => warns.push(m) },
    },
  );
  return { scheduler, published, scanCalls, logs, warns };
}

describe('TickerScheduler · 一轮', () => {
  it('把扫描到的每条事件按序发出去，并在结果里带出 scheduleId/fireAt', async () => {
    const events = [scheduleEvent('sch_1'), taskEvent('tsk_1')];
    const h = harnessOf({ events });
    const round = await h.scheduler.runOnce('manual');

    expect(h.published.map((p) => p.eventId)).toEqual(events.map((e) => e.event_id));
    expect(round.ok).toBe(true);
    expect(round.scanned).toBe(2);
    expect(round.scheduleEvents).toBe(1);
    expect(round.taskEvents).toBe(1);
    expect(round.published).toBe(2);
    expect(round.events[0]).toMatchObject({
      eventId: events[0]?.event_id,
      kind: 'schedule',
      orgId: 'org-a',
      scheduleId: 'sch_1',
      fireAt: '2026-12-04T09:00:00.000Z',
      ok: true,
    });
    expect(round.events[1]).toMatchObject({ kind: 'task', taskId: 'tsk_1', dueAt: '2026-12-04T09:00:00.000Z' });
    expect(h.logs.join('\n')).toContain('发布=2');
  });

  it('server 判重（duplicate:true）单独计数，不算失败', async () => {
    const h = harnessOf({
      publish: async (event) => ({
        ok: true,
        eventId: (event as OrgEvent).event_id,
        subject: 'dsh.org.org-a.x',
        seq: 7,
        duplicate: true,
        attempts: 1,
      }),
    });
    const round = await h.scheduler.runOnce('manual');
    expect(round.published).toBe(1);
    expect(round.duplicates).toBe(1);
    expect(round.failed).toBe(0);
    expect(round.ok).toBe(true);
    expect(round.events[0]?.duplicate).toBe(true);
  });

  it('单条发布失败不打断整轮：其余照发，failed 计数，ok=false', async () => {
    const events = [scheduleEvent('sch_1'), scheduleEvent('sch_2')];
    let n = 0;
    const h = harnessOf({
      events,
      publish: async (event) => {
        n += 1;
        if (n === 1) {
          return { ok: false, reason: 'publish-failed', detail: 'stream 不可用', attempts: 3 };
        }
        return {
          ok: true,
          eventId: (event as OrgEvent).event_id,
          subject: 'dsh.org.org-a.x',
          seq: 2,
          duplicate: false,
          attempts: 1,
        };
      },
    });
    const round = await h.scheduler.runOnce('manual');
    expect(round.failed).toBe(1);
    expect(round.published).toBe(1);
    expect(round.ok).toBe(false);
    expect(round.events[0]?.reason).toBe('publish-failed');
    expect(h.scheduler.stats.failed).toBe(1);
    expect(h.warns.join('\n')).toContain('失败=1');
  });

  it('publisher 抛异常也折成 publish-threw，不炸整轮（publisher 契约本不该抛）', async () => {
    const events = [scheduleEvent('sch_1'), scheduleEvent('sch_2')];
    let n = 0;
    const h = harnessOf({
      events,
      publish: async (event) => {
        n += 1;
        if (n === 1) throw new Error('NATS 连接断了');
        return {
          ok: true,
          eventId: (event as OrgEvent).event_id,
          subject: 'dsh.org.org-a.x',
          seq: 1,
          duplicate: false,
          attempts: 1,
        };
      },
    });
    const round = await h.scheduler.runOnce('manual');
    expect(round.events[0]).toMatchObject({ ok: false, reason: 'publish-threw', detail: 'NATS 连接断了' });
    expect(round.published).toBe(1);
  });

  it('扫描抛错 → 不向外抛，ok=false 且带 error，stats.errors 累加', async () => {
    const h = harnessOf({
      scan: async () => {
        throw new Error('pg 连不上');
      },
    });
    const round = await h.scheduler.runOnce('manual');
    expect(round.ok).toBe(false);
    expect(round.error).toBe('pg 连不上');
    expect(round.events).toEqual([]);
    expect(h.scheduler.stats.errors).toBe(1);
    expect(h.scheduler.stats.lastError).toBe('pg 连不上');
    expect(h.warns.join('\n')).toContain('扫描失败');
  });

  it('asOf 原样传给扫描器（拨钟）；不传则用时钟', async () => {
    const h = harnessOf({});
    const asOf = new Date('2026-12-05T01:00:00.000Z');
    await h.scheduler.runOnce('manual', { asOf, includeSchedules: false, scheduleLimit: 7 });
    expect(h.scanCalls[0]).toMatchObject({ now: asOf, includeSchedules: false, scheduleLimit: 7 });
    await h.scheduler.runOnce('manual');
    expect(h.scanCalls[1]?.now).toBeInstanceOf(Date);
  });

  it('非法 interval（< 1s 或非整数）在构造期就拒', () => {
    const scanner: TickerScanPort = { async scan() { return scanResult([]); } };
    const publisher: TickerPublishPort = { async publish() { return { ok: true, eventId: 'x', subject: 's', seq: 1, duplicate: false, attempts: 1 }; } };
    expect(() => new TickerScheduler({ scanner, publisher }, { intervalMs: 999 })).toThrow(/intervalMs/);
    expect(() => new TickerScheduler({ scanner, publisher }, { intervalMs: 1500.5 })).toThrow(/intervalMs/);
    expect(new TickerScheduler({ scanner, publisher }).intervalMs).toBe(TICKER_INTERVAL_MS);
  });
});

describe('TickerScheduler · 循环', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('15s 一轮；start 幂等；stop 后不再跑', async () => {
    const h = harnessOf({});
    h.scheduler.start();
    h.scheduler.start(); // 幂等：第二个定时器不叠加
    await vi.advanceTimersByTimeAsync(TICKER_INTERVAL_MS);
    expect(h.scheduler.stats.timerRounds).toBe(1);
    await vi.advanceTimersByTimeAsync(TICKER_INTERVAL_MS * 2);
    expect(h.scheduler.stats.timerRounds).toBe(3);
    await h.scheduler.stop();
    expect(h.scheduler.running).toBe(false);
    await vi.advanceTimersByTimeAsync(TICKER_INTERVAL_MS * 3);
    expect(h.scheduler.stats.timerRounds).toBe(3);
  });

  it('一轮还没跑完时定时器再进来 → 跳过并计数（不排队、不叠加）', async () => {
    let finish: (() => void) | null = null;
    const h = harnessOf({
      scan: async () =>
        new Promise<ScanDueResult>((resolve) => {
          finish = () => resolve(scanResult([scheduleEvent()]));
        }),
    });
    h.scheduler.start();
    await vi.advanceTimersByTimeAsync(TICKER_INTERVAL_MS); // 第一轮卡住
    expect(h.scheduler.stats.timerRounds).toBe(0);
    await vi.advanceTimersByTimeAsync(TICKER_INTERVAL_MS * 2); // 期间两次 tick
    expect(h.scheduler.stats.skippedOverlaps).toBe(2);
    finish?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.scheduler.stats.timerRounds).toBe(1);
    await h.scheduler.stop();
  });

  it('手动触发相反：有定时轮在跑时排队而不是跳过', async () => {
    let release: (() => void) | null = null;
    let calls = 0;
    const h = harnessOf({
      scan: async () => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return scanResult([scheduleEvent()]);
      },
    });
    h.scheduler.start();
    await vi.advanceTimersByTimeAsync(TICKER_INTERVAL_MS);
    const manual = h.scheduler.runOnce('manual');
    release?.();
    const round = await manual;
    expect(round.trigger).toBe('manual');
    expect(calls).toBe(2);
    expect(h.scheduler.stats.manualRounds).toBe(1);
    await h.scheduler.stop();
  });

  it('runOnStart=true 时启动即跑一轮', async () => {
    const h = harnessOf({ runOnStart: true });
    h.scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.scheduler.stats.timerRounds).toBe(1);
    await h.scheduler.stop();
  });

  it('空轮也记一行日志（演示时要看得见循环活着）', async () => {
    const h = harnessOf({ events: [] });
    const round = await h.scheduler.runOnce('manual');
    expect(round.scanned).toBe(0);
    expect(round.ok).toBe(true);
    expect(h.logs.join('\n')).toContain('本轮无到期项');
  });
});

describe('assertAsOfWithinRange', () => {
  const now = new Date('2026-12-04T09:00:00.000Z');
  it('30 天内放行、31 天拒', () => {
    expect(() => assertAsOfWithinRange(new Date('2027-01-03T09:00:00.000Z'), now)).not.toThrow();
    expect(() => assertAsOfWithinRange(new Date('2027-01-04T09:00:00.000Z'), now)).toThrow(/最多向未来拨 30 天/);
    // 过去时刻永远放行（补扫历史到期项是合法用法）
    expect(() => assertAsOfWithinRange(new Date('2020-01-01T00:00:00.000Z'), now)).not.toThrow();
  });
});
