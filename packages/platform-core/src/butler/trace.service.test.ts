import { describe, expect, it, vi } from 'vitest';
import type { Principal } from '@dsh/shared';
import type { TraceStep } from '../c7/trace.controller.js';
import {
  PgWakeLogTraceQuery,
  TRACE_WAKE_LIMIT,
  TraceService,
  toWakeSegments,
  type WakeLogTracePort,
  type WakeLogTraceRow,
} from './trace.service.js';

const VIEWER: Principal = { type: 'user', id: 'u-1' };

function row(over: Partial<WakeLogTraceRow> = {}): WakeLogTraceRow {
  return {
    wakeId: 'wake-1',
    orgId: 'org-1',
    triggerEventId: 'evt-1',
    startedAt: '2026-12-04T10:00:00.000Z',
    endedAt: '2026-12-04T10:00:02.000Z',
    sessionId: 'sess-1',
    outcome: 'ok',
    ...over,
  };
}

function step(over: Partial<TraceStep> = {}): TraceStep {
  return { index: 0, kind: 'thinking', title: 'plan', ...over };
}

function port(rows: WakeLogTraceRow[] | (() => Promise<WakeLogTraceRow[]>)): WakeLogTracePort {
  return {
    listBySession: typeof rows === 'function' ? vi.fn(rows) : vi.fn(async () => rows),
  };
}

describe('toWakeSegments（同一次触发重试合成一段）', () => {
  it('同一 trigger 的两次尝试 → 一段：started 最早、ended 最晚、attempts=2、outcome 取末次', () => {
    const segments = toWakeSegments([
      row({ wakeId: 'w1', startedAt: '2026-12-04T10:00:00.000Z', endedAt: '2026-12-04T10:00:01.000Z', outcome: 'failed' }),
      row({ wakeId: 'w2', startedAt: '2026-12-04T10:00:05.000Z', endedAt: '2026-12-04T10:00:09.000Z', outcome: 'ok' }),
    ]);
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({
      triggerEventId: 'evt-1',
      startedAt: '2026-12-04T10:00:00.000Z',
      endedAt: '2026-12-04T10:00:09.000Z',
      attempts: 2,
      outcome: 'ok',
      wakeId: 'w2',
    });
  });

  it('两个 trigger → 两段，按 startedAt 升序', () => {
    const segments = toWakeSegments([
      row({ wakeId: 'w2', triggerEventId: 'evt-2', startedAt: '2026-12-04T11:00:00.000Z' }),
      row({ wakeId: 'w1', triggerEventId: 'evt-1', startedAt: '2026-12-04T10:00:00.000Z' }),
    ]);
    expect(segments.map((s) => s.triggerEventId)).toEqual(['evt-1', 'evt-2']);
  });

  it('仍在 running 的唤醒 → endedAt=null（不编造结束时间）', () => {
    const segments = toWakeSegments([row({ endedAt: null, outcome: 'running' })]);
    expect(segments[0]?.endedAt).toBeNull();
    expect(segments[0]?.outcome).toBe('running');
  });

  it('endedAt 全为空但有重试过 → 仍合成一段、endedAt=null', () => {
    const segments = toWakeSegments([
      row({ wakeId: 'w1', endedAt: null, outcome: 'running' }),
      row({ wakeId: 'w2', startedAt: '2026-12-04T10:00:05.000Z', endedAt: null, outcome: 'running' }),
    ]);
    expect(segments).toHaveLength(1);
    expect(segments[0]?.attempts).toBe(2);
    expect(segments[0]?.endedAt).toBeNull();
  });
});

describe('TraceService · 聚合 wake_log × C7 事件', () => {
  it('有唤醒 → 唤醒步排在会话步之前（都有时间戳时按时间排），trigger 指向最后一个唤醒', async () => {
    const service = new TraceService({ wakeLogs: port([row({ startedAt: '2026-12-04T10:00:00.000Z' })]) });
    const agg = await service.aggregate({
      sessionId: 'sess-1',
      orgId: 'org-1',
      steps: [step({ kind: 'thinking', title: 'plan', at: Date.parse('2026-12-04T10:00:01.000Z') })],
    });
    expect(agg.steps).toHaveLength(2);
    expect(agg.steps[0]).toMatchObject({ kind: 'status', status: 'completed', durationMs: 2_000 });
    expect(agg.steps[1]).toMatchObject({ kind: 'thinking', title: 'plan' });
    expect(agg.steps.map((s) => s.index)).toEqual([0, 1]);
    expect(agg.trigger).toEqual({
      source: 'org-event',
      eventId: 'evt-1',
      wakeId: 'wake-1',
      at: '2026-12-04T10:00:00.000Z',
    });
    expect(agg.wakeMs).toBe(2_000);
  });

  it('无唤醒记录 → steps 原样（副本），无 trigger、无 wakeMs', async () => {
    const service = new TraceService({ wakeLogs: port([]) });
    const input = [step({ title: 'a' })];
    const agg = await service.aggregate({ sessionId: 'sess-1', orgId: 'org-1', steps: input });
    expect(agg.steps).toEqual(input);
    expect(agg.steps).not.toBe(input);
    expect(agg.trigger).toBeUndefined();
    expect(agg.wakeMs).toBeUndefined();
    expect(agg.wakes).toEqual([]);
  });

  it('enrich 无唤醒 → 空对象（I48 侧保持基线，不把 debts 化）', async () => {
    const service = new TraceService({ wakeLogs: port([]) });
    const out = await service.enrich({ sessionId: 'sess-1', orgId: 'org-1', viewer: VIEWER, steps: [step()] });
    expect(out).toEqual({});
  });

  it('enrich 有唤醒 → steps + trigger 都给', async () => {
    const service = new TraceService({ wakeLogs: port([row()]) });
    const out = await service.enrich({ sessionId: 'sess-1', orgId: 'org-1', viewer: VIEWER, steps: [step()] });
    expect(out.steps).toHaveLength(2);
    expect(out.trigger?.eventId).toBe('evt-1');
  });

  it('唤醒状态三档：ok→completed、failed→failed、dead→failed、running→running', async () => {
    const cases: Array<[WakeLogTraceRow['outcome'], string]> = [
      ['ok', 'completed'],
      ['failed', 'failed'],
      ['dead', 'failed'],
      ['running', 'running'],
    ];
    for (const [outcome, expected] of cases) {
      const service = new TraceService({ wakeLogs: port([row({ outcome })]) });
      const agg = await service.aggregate({ sessionId: 'sess-1', orgId: 'org-1', steps: [] });
      expect(agg.steps[0]?.status).toBe(expected);
    }
  });

  it('重试次数如实写进标题（不把重试画成两次唤醒）', async () => {
    const service = new TraceService({
      wakeLogs: port([
        row({ wakeId: 'w1', startedAt: '2026-12-04T10:00:00.000Z', endedAt: '2026-12-04T10:00:01.000Z', outcome: 'failed' }),
        row({ wakeId: 'w2', startedAt: '2026-12-04T10:00:05.000Z', endedAt: '2026-12-04T10:00:07.000Z', outcome: 'ok' }),
      ]),
    });
    const agg = await service.aggregate({ sessionId: 'sess-1', orgId: 'org-1', steps: [] });
    expect(agg.steps).toHaveLength(1);
    expect(agg.steps[0]?.title).toContain('重试 1 次');
    expect(agg.wakes[0]?.attempts).toBe(2);
  });

  it('steps 里有缺时间戳的步 → 唤醒段在前、顺序稳定、index 连续', async () => {
    const service = new TraceService({ wakeLogs: port([row()]) });
    const agg = await service.aggregate({
      sessionId: 'sess-1',
      orgId: 'org-1',
      steps: [step({ title: 'no-time' }), step({ title: 'no-time-2' })],
    });
    expect(agg.steps.map((s) => s.title).slice(0, 1)).toEqual([expect.stringContaining('唤醒')]);
    expect(agg.steps.map((s) => s.index)).toEqual([0, 1, 2]);
  });

  it('两个不同触发 → 两步唤醒，trigger 取最后一个', async () => {
    const service = new TraceService({
      wakeLogs: port([
        row({ wakeId: 'w1', triggerEventId: 'evt-1', startedAt: '2026-12-04T10:00:00.000Z', endedAt: '2026-12-04T10:00:01.000Z' }),
        row({ wakeId: 'w2', triggerEventId: 'evt-2', startedAt: '2026-12-04T11:00:00.000Z', endedAt: '2026-12-04T11:00:01.000Z' }),
      ]),
    });
    const agg = await service.aggregate({ sessionId: 'sess-1', orgId: 'org-1', steps: [] });
    expect(agg.steps).toHaveLength(2);
    expect(agg.trigger?.eventId).toBe('evt-2');
    expect(agg.wakeMs).toBe(2_000);
  });

  it('端口调用参数：orgId/sessionId/limit 如实传（默认 50）', async () => {
    const fake = port([]);
    const service = new TraceService({ wakeLogs: fake });
    await service.aggregate({ sessionId: 'sess-9', orgId: 'org-9', steps: [] });
    expect(fake.listBySession).toHaveBeenCalledWith({ orgId: 'org-9', sessionId: 'sess-9', limit: TRACE_WAKE_LIMIT });
  });

  it('可注入 limit', async () => {
    const fake = port([]);
    const service = new TraceService({ wakeLogs: fake, limit: 5 });
    await service.aggregate({ sessionId: 'sess-9', orgId: 'org-9', steps: [] });
    expect(fake.listBySession).toHaveBeenCalledWith({ orgId: 'org-9', sessionId: 'sess-9', limit: 5 });
  });

  it('构造缺端口 → 抛（不给静默空聚合留口子）', () => {
    expect(() => new TraceService({} as unknown as { wakeLogs: WakeLogTracePort })).toThrow(/wakeLogs/);
  });
});

describe('PgWakeLogTraceQuery', () => {
  function pool(rows: Record<string, unknown>[]) {
    return { query: vi.fn(async () => ({ rows })) };
  }

  it('SQL 按 org+session 过滤并带 LIMIT；行映射为 ISO 时间串', async () => {
    const fake = pool([
      {
        wake_id: 'w1',
        org_id: 'org-1',
        trigger_event_id: 'evt-1',
        started_at: new Date('2026-12-04T10:00:00.000Z'),
        ended_at: new Date('2026-12-04T10:00:02.000Z'),
        session_id: 'sess-1',
        outcome: 'ok',
      },
    ]);
    const q = new PgWakeLogTraceQuery(fake);
    const rows = await q.listBySession({ orgId: 'org-1', sessionId: 'sess-1', limit: 10 });
    expect(rows).toEqual([
      {
        wakeId: 'w1',
        orgId: 'org-1',
        triggerEventId: 'evt-1',
        startedAt: '2026-12-04T10:00:00.000Z',
        endedAt: '2026-12-04T10:00:02.000Z',
        sessionId: 'sess-1',
        outcome: 'ok',
      },
    ]);
    const sql = (fake.query.mock.calls[0] as unknown[])[0] as string;
    expect(sql).toContain('FROM wake_log');
    expect(sql).toContain('WHERE org_id = $1 AND session_id = $2');
    expect(sql).toContain('ORDER BY started_at DESC');
    expect((fake.query.mock.calls[0] as unknown[])[1]).toEqual(['org-1', 'sess-1', '10']);
  });

  it('session_id 为空的行保 null；outcome 非法直接抛（不给脏数据静默通过）', async () => {
    const q = new PgWakeLogTraceQuery(
      pool([
        {
          wake_id: 'w1',
          org_id: 'org-1',
          trigger_event_id: 'evt-1',
          started_at: '2026-12-04T10:00:00+00:00',
          ended_at: null,
          session_id: null,
          outcome: 'running',
        },
      ]),
    );
    const rows = await q.listBySession({ orgId: 'org-1', sessionId: 'sess-1', limit: 1 });
    expect(rows[0]?.sessionId).toBeNull();
    expect(rows[0]?.endedAt).toBeNull();

    const bad = new PgWakeLogTraceQuery(
      pool([
        {
          wake_id: 'w1',
          org_id: 'org-1',
          trigger_event_id: 'evt-1',
          started_at: '2026-12-04T10:00:00+00:00',
          ended_at: null,
          session_id: null,
          outcome: 'weird',
        },
      ]),
    );
    await expect(bad.listBySession({ orgId: 'org-1', sessionId: 'sess-1', limit: 1 })).rejects.toThrow(/outcome/);
  });

  it('limit 非法（0 / 负数 / 小数）被夹到 ≥1', async () => {
    const fake = pool([]);
    const q = new PgWakeLogTraceQuery(fake);
    await q.listBySession({ orgId: 'o', sessionId: 's', limit: 0 });
    expect((fake.query.mock.calls[0] as unknown[])[1]).toEqual(['o', 's', '1']);
    await q.listBySession({ orgId: 'o', sessionId: 's', limit: -3 });
    expect((fake.query.mock.calls[1] as unknown[])[1]).toEqual(['o', 's', '1']);
    await q.listBySession({ orgId: 'o', sessionId: 's', limit: 2.7 });
    expect((fake.query.mock.calls[2] as unknown[])[1]).toEqual(['o', 's', '2']);
  });
});
