import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isUlid } from '@dsh/shared';
import {
  MIN_REPEAT_SECONDS,
  SCHEDULE_DDL,
  SCHEDULE_OWNER_TYPES,
  SCHEDULE_REPOSITORY,
  SCHEDULE_STATUSES,
  ScheduleRepository,
  isScheduleOwnerType,
  isScheduleStatus,
  nextFireAtFor,
  type PgPoolLike,
} from './schedule.repository.js';

class FakePool implements PgPoolLike {
  readonly calls: { text: string; params?: unknown[] }[] = [];
  private readonly queue: { rows: Record<string, unknown>[] }[] = [];

  enqueue(result: { rows: Record<string, unknown>[] }): this {
    this.queue.push(result);
    return this;
  }

  async query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ text, params });
    const next = this.queue.shift();
    if (next === undefined) return { rows: [] };
    return next;
  }

  get lastCall(): { text: string; params?: unknown[] } {
    return this.calls[this.calls.length - 1] as { text: string; params?: unknown[] };
  }
}

function scheduleRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    schedule_id: 'sch_01HXYZ00000000000000000000',
    org_id: 'org-1',
    owner_type: 'agent',
    owner_id: 'agt_1',
    title: '每日站会提醒',
    payload: { prompt: '提醒团队站会' },
    fire_at: '2026-12-05T01:00:00.000Z',
    repeat_every_seconds: null,
    status: 'pending',
    last_fired_at: null,
    created_at: '2026-12-04T01:00:00Z',
    ...overrides,
  };
}

const AT = new Date('2026-12-04T02:00:00.000Z');

describe('取值校验与常量', () => {
  it('三态与三类归属', () => {
    for (const s of SCHEDULE_STATUSES) expect(isScheduleStatus(s)).toBe(true);
    expect(isScheduleStatus('done')).toBe(false);
    for (const o of SCHEDULE_OWNER_TYPES) expect(isScheduleOwnerType(o)).toBe(true);
    expect(isScheduleOwnerType('bot')).toBe(false);
  });

  it('重复间隔下限 60s（低于它等于让 15s 一轮的 ticker 忙循环）', () => {
    expect(MIN_REPEAT_SECONDS).toBe(60);
  });

  it('DI token 稳定', () => {
    expect(SCHEDULE_REPOSITORY).toBe('SCHEDULE_REPOSITORY');
  });
});

describe('create', () => {
  it('生成 sch_+ULID、pending、payload 序列化、fireAt 用 ISO', async () => {
    const pool = new FakePool();
    const repo = new ScheduleRepository(pool);
    pool.enqueue({ rows: [scheduleRow()] });

    const created = await repo.create({
      orgId: 'org-1',
      ownerType: 'agent',
      ownerId: 'agt_1',
      title: '每日站会提醒',
      payload: { prompt: '提醒团队站会' },
      fireAt: AT,
    });

    const call = pool.lastCall;
    expect(call.text).toContain('INSERT INTO schedule');
    expect(call.params?.[1]).toBe('org-1');
    expect(call.params?.[2]).toBe('agent');
    expect(call.params?.[3]).toBe('agt_1');
    expect(call.params?.[5]).toBe('{"prompt":"提醒团队站会"}');
    expect(call.params?.[6]).toBe('2026-12-04T02:00:00.000Z');
    expect(call.params?.[7]).toBeNull();
    const id = String(call.params?.[0]);
    expect(id.startsWith('sch_')).toBe(true);
    expect(isUlid(id.slice(4))).toBe(true);
    expect(created.status).toBe('pending');
  });

  it('重复排程透传 repeatEverySeconds', async () => {
    const pool = new FakePool();
    const repo = new ScheduleRepository(pool);
    pool.enqueue({ rows: [scheduleRow({ repeat_every_seconds: 86400 })] });
    const created = await repo.create({
      orgId: 'org-1',
      ownerType: 'user',
      ownerId: 'u-1',
      fireAt: AT,
      repeatEverySeconds: 86400,
    });
    expect(pool.lastCall.params?.[7]).toBe(86400);
    expect(created.repeatEverySeconds).toBe(86400);
  });

  it('非法入参一律不查库：空 orgId / 空 ownerId / 非法 ownerType / 非法 Date / 重复间隔 <60 / payload 数组', async () => {
    const pool = new FakePool();
    const repo = new ScheduleRepository(pool);
    const base = { orgId: 'org-1', ownerType: 'agent' as const, ownerId: 'agt_1', fireAt: AT };

    await expect(repo.create({ ...base, orgId: '' })).rejects.toThrow(/orgId/);
    await expect(repo.create({ ...base, ownerId: '' })).rejects.toThrow(/ownerId/);
    await expect(repo.create({ ...base, ownerType: 'bot' as unknown as 'agent' })).rejects.toThrow(
      /ownerType/,
    );
    await expect(repo.create({ ...base, fireAt: new Date('nope') })).rejects.toThrow(/fireAt/);
    await expect(repo.create({ ...base, repeatEverySeconds: 30 })).rejects.toThrow(/repeatEverySeconds/);
    await expect(repo.create({ ...base, payload: [] as unknown as Record<string, unknown> })).rejects.toThrow(
      /payload/,
    );
    expect(pool.calls).toHaveLength(0);
  });
});

describe('listDue：扫描器的唯一入口', () => {
  it('只取 pending 且 fire_at <= now，按 fire_at 升序、limit 生效', async () => {
    const pool = new FakePool();
    const repo = new ScheduleRepository(pool);
    pool.enqueue({ rows: [scheduleRow(), scheduleRow({ schedule_id: 'sch_2' })] });

    const due = await repo.listDue(AT, 10);

    const call = pool.lastCall;
    expect(call.text).toContain("WHERE status = 'pending' AND fire_at <= $1");
    expect(call.text).toContain('ORDER BY fire_at ASC, schedule_id ASC');
    expect(call.text).toContain('LIMIT $2');
    expect(call.params).toEqual(['2026-12-04T02:00:00.000Z', 10]);
    expect(due).toHaveLength(2);
  });

  it('默认 limit=50；非法 now / limit 抛错且不查库', async () => {
    const pool = new FakePool();
    const repo = new ScheduleRepository(pool);
    pool.enqueue({ rows: [] });
    await repo.listDue();
    expect(pool.lastCall.params?.[1]).toBe(50);

    await expect(repo.listDue(new Date('nope'))).rejects.toThrow(/now/);
    await expect(repo.listDue(AT, 0)).rejects.toThrow(/limit/);
    expect(pool.calls).toHaveLength(1);
  });
});

describe('markFired：一次性置 fired、重复排程 re-arm', () => {
  it('不给 nextFireAt → status=fired、last_fired_at 有值、带 pending 条件', async () => {
    const pool = new FakePool();
    const repo = new ScheduleRepository(pool);
    pool.enqueue({
      rows: [scheduleRow({ status: 'fired', last_fired_at: '2026-12-04T02:00:01Z' })],
    });

    const fired = await repo.markFired('sch_1');

    const call = pool.lastCall;
    expect(call.text).toContain("SET status = 'fired', last_fired_at = now()");
    expect(call.text).toContain("WHERE schedule_id = $1 AND status = 'pending'");
    expect(fired.status).toBe('fired');
    expect(fired.lastFiredAt).toBe('2026-12-04T02:00:01Z');
  });

  it('给 nextFireAt → 仍 pending、fire_at 推后、last_fired_at 有值（重复排程不会被误置 fired）', async () => {
    const pool = new FakePool();
    const repo = new ScheduleRepository(pool);
    const next = new Date('2026-12-05T02:00:00.000Z');
    pool.enqueue({
      rows: [
        scheduleRow({
          repeat_every_seconds: 86400,
          fire_at: next.toISOString(),
          last_fired_at: '2026-12-04T02:00:01Z',
        }),
      ],
    });

    const rearmed = await repo.markFired('sch_1', next);

    const call = pool.lastCall;
    expect(call.text).toContain('SET fire_at = $2, last_fired_at = now()');
    expect(call.text).toContain("WHERE schedule_id = $1 AND status = 'pending'");
    expect(call.params?.[1]).toBe(next.toISOString());
    expect(rearmed.status).toBe('pending');
    expect(rearmed.fireAt).toBe(next.toISOString());
  });

  it('不存在 → 「不存在」；已 fired/cancelled → 「不能重复触发」', async () => {
    const pool = new FakePool();
    const repo = new ScheduleRepository(pool);

    pool.enqueue({ rows: [] });
    pool.enqueue({ rows: [] });
    await expect(repo.markFired('sch_missing')).rejects.toThrow(/不存在/);

    pool.enqueue({ rows: [] });
    pool.enqueue({ rows: [scheduleRow({ status: 'fired', last_fired_at: '2026-12-04T02:00:01Z' })] });
    await expect(repo.markFired('sch_1')).rejects.toThrow(/不能重复触发/);
  });

  it('非法 nextFireAt / 空 id 抛错', async () => {
    const pool = new FakePool();
    const repo = new ScheduleRepository(pool);
    await expect(repo.markFired('sch_1', new Date('nope'))).rejects.toThrow(/nextFireAt/);
    await expect(repo.markFired('')).rejects.toThrow(/scheduleId/);
    expect(pool.calls).toHaveLength(0);
  });
});

describe('cancel', () => {
  it('pending → cancelled', async () => {
    const pool = new FakePool();
    const repo = new ScheduleRepository(pool);
    pool.enqueue({ rows: [scheduleRow({ status: 'cancelled' })] });
    const cancelled = await repo.cancel('sch_1');
    expect(pool.lastCall.text).toContain("SET status = 'cancelled'");
    expect(pool.lastCall.text).toContain("AND status = 'pending'");
    expect(cancelled.status).toBe('cancelled');
  });

  it('不存在 / 已是终态 → 抛错（终态不可再取消）', async () => {
    const pool = new FakePool();
    const repo = new ScheduleRepository(pool);
    pool.enqueue({ rows: [] });
    pool.enqueue({ rows: [] });
    await expect(repo.cancel('sch_missing')).rejects.toThrow(/不存在/);

    pool.enqueue({ rows: [] });
    pool.enqueue({ rows: [scheduleRow({ status: 'fired', last_fired_at: '2026-12-04T02:00:01Z' })] });
    await expect(repo.cancel('sch_1')).rejects.toThrow(/不能取消/);
  });
});

describe('listByOrg', () => {
  it('不传 status 时不分状态；传了就加状态过滤；limit 走占位符', async () => {
    const pool = new FakePool();
    const repo = new ScheduleRepository(pool);
    pool.enqueue({ rows: [scheduleRow()] });
    await repo.listByOrg('org-1');
    expect(pool.lastCall.text).toContain('WHERE org_id = $1');
    expect(pool.lastCall.params).toEqual(['org-1', 100]);

    pool.enqueue({ rows: [] });
    await repo.listByOrg('org-1', { status: 'pending', limit: 5 });
    expect(pool.lastCall.text).toContain('WHERE org_id = $1 AND status = $2');
    expect(pool.lastCall.params).toEqual(['org-1', 'pending', 5]);
  });

  it('非法入参抛错且不查库', async () => {
    const pool = new FakePool();
    const repo = new ScheduleRepository(pool);
    await expect(repo.listByOrg('')).rejects.toThrow(/orgId/);
    await expect(repo.listByOrg('org-1', { limit: 0 })).rejects.toThrow(/limit/);
    await expect(repo.listByOrg('org-1', { status: 'done' as unknown as 'pending' })).rejects.toThrow(/status/);
    expect(pool.calls).toHaveLength(0);
  });
});

describe('mapRow 严格校验', () => {
  it('非法 status / 非法 owner_type / 非对象 payload → 抛错', async () => {
    const pool = new FakePool();
    const repo = new ScheduleRepository(pool);

    pool.enqueue({ rows: [scheduleRow({ status: 'done' })] });
    await expect(repo.get('sch_1')).rejects.toThrow(/状态非法/);

    pool.enqueue({ rows: [scheduleRow({ owner_type: 'bot' })] });
    await expect(repo.get('sch_1')).rejects.toThrow(/归属类型非法/);

    pool.enqueue({ rows: [scheduleRow({ payload: [] })] });
    await expect(repo.get('sch_1')).rejects.toThrow(/payload/);
  });
});

describe('nextFireAtFor：按上一轮推进，不让抖动累积', () => {
  it('一次性排程返回 null', () => {
    expect(nextFireAtFor({ fireAt: '2026-12-04T02:00:00.000Z', repeatEverySeconds: null })).toBeNull();
  });

  it('重复排程 = 上一轮 + N 秒（不是 now + N 秒）', () => {
    const next = nextFireAtFor({ fireAt: '2026-12-04T02:00:00.000Z', repeatEverySeconds: 86400 });
    expect(next?.toISOString()).toBe('2026-12-05T02:00:00.000Z');

    // 即使 ticker 晚醒 10 分钟，下一轮仍按原计划推进，不会跟着 now 漂
    const late = nextFireAtFor(
      { fireAt: '2026-12-04T02:00:00.000Z', repeatEverySeconds: 3600 },
      new Date('2026-12-04T02:00:00.000Z'),
    );
    expect(late?.toISOString()).toBe('2026-12-04T03:00:00.000Z');
  });
});

describe('DDL 防漂移闸门与结构', () => {
  const normalize = (sql: string): string => sql.replace(/\r\n/g, '\n').trimEnd();

  it('SCHEDULE_DDL 与 004_schedule.sql 逐字一致', () => {
    const sql = readFileSync(path.join(__dirname, 'migrations', '004_schedule.sql'), 'utf8');
    expect(normalize(SCHEDULE_DDL)).toBe(normalize(sql));
  });

  it('三态 CHECK、归属 CHECK、重复下限 CHECK、fired 必须有 last_fired_at、到期索引', () => {
    expect(SCHEDULE_DDL).toContain('CREATE TABLE IF NOT EXISTS schedule');
    expect(SCHEDULE_DDL).toContain("CHECK (status IN ('pending','fired','cancelled'))");
    expect(SCHEDULE_DDL).toContain("CHECK (owner_type IN ('agent','user','system'))");
    expect(SCHEDULE_DDL).toContain('repeat_every_seconds >= 60');
    expect(SCHEDULE_DDL).toContain("CHECK (status <> 'fired' OR last_fired_at IS NOT NULL)");
    expect(SCHEDULE_DDL).toContain('idx_schedule_due');
    expect(SCHEDULE_DDL).toContain('idx_schedule_org');
  });

  it('刻意不做 cron：无 cron 列/无 cron 表达式解析', () => {
    expect(SCHEDULE_DDL).not.toMatch(/\bcron\b\s+(TEXT|VARCHAR)/i);
  });
});
