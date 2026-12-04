import { describe, expect, it } from 'vitest';
import { validateOrgEvent } from '@dsh/shared';
import type { Schedule } from '../schedule.repository.js';
import { nextFireAtFor } from '../schedule.repository.js';
import type { Task } from '../task.repository.js';
import type { OrgConfig } from '../org-config.repository.js';
import {
  DEFAULT_ORG_LIMIT,
  DEFAULT_SCHEDULE_LIMIT,
  DEFAULT_TASK_LIMIT_PER_ORG,
  DueScanner,
  TICKER_PRINCIPAL,
  eventIdFor,
  scheduleDueEvent,
  scheduleTickKey,
  taskDueEvent,
  taskTickKey,
} from './scanner.js';

/* ───────────────────────────── 夹子 ───────────────────────────── */

const NOW = new Date('2026-12-04T09:00:00.000Z');

function scheduleOf(over: Partial<Schedule> = {}): Schedule {
  return {
    scheduleId: 'sch-1',
    orgId: 'org-a',
    ownerType: 'agent',
    ownerId: 'agent:agt_1',
    title: '每日站会',
    payload: {},
    fireAt: '2026-12-04T09:00:00.000Z',
    repeatEverySeconds: null,
    status: 'pending',
    lastFiredAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

function taskOf(over: Partial<Task> = {}): Task {
  return {
    taskId: 'tsk-1',
    orgId: 'org-a',
    title: '交周报',
    goal: '交周报',
    acceptance: '已交',
    assigneeType: 'agent',
    assigneeId: 'agent:agt_1',
    status: 'in_progress',
    dueAt: '2026-12-04T08:00:00.000Z',
    createdBy: 'agent:agt_0',
    createdAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

function orgOf(orgId: string): OrgConfig {
  return {
    orgId,
    name: orgId,
    parentOrgId: null,
    responsibilities: '',
    members: [],
    subscriptions: [],
    schedules: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

function portsOf(input: {
  schedules?: Schedule[];
  tasks?: Record<string, Task[]>;
  orgs?: string[];
  markFiredFails?: Set<string>;
}) {
  const calls: string[] = [];
  const fired: Array<{ scheduleId: string; next: string | null }> = [];
  const state = {
    schedules: [...(input.schedules ?? [])],
    tasks: { ...(input.tasks ?? {}) },
  };
  const ports = {
    schedules: {
      async listDue(now: Date, limit: number): Promise<Schedule[]> {
        calls.push(`listDue:${now.toISOString()}:${String(limit)}`);
        return state.schedules.filter((s) => s.fireAt <= now.toISOString()).slice(0, limit);
      },
      async markFired(scheduleId: string, nextFireAt?: Date | null): Promise<Schedule> {
        calls.push(`markFired:${scheduleId}:${nextFireAt === null || nextFireAt === undefined ? 'null' : nextFireAt.toISOString()}`);
        if (input.markFiredFails?.has(scheduleId)) throw new Error(`schedule.markFired 失败：日程不存在 ${scheduleId}`);
        const found = state.schedules.find((s) => s.scheduleId === scheduleId);
        if (!found) throw new Error(`schedule.markFired 失败：日程不存在 ${scheduleId}`);
        fired.push({ scheduleId, next: nextFireAt === null || nextFireAt === undefined ? null : nextFireAt.toISOString() });
        found.fireAt = nextFireAt === null || nextFireAt === undefined ? found.fireAt : nextFireAt.toISOString();
        found.status = nextFireAt === null || nextFireAt === undefined ? 'fired' : 'pending';
        // 模拟 DB：已推进的排程不再出现在下一轮 listDue 里
        if (found.status === 'fired') state.schedules = state.schedules.filter((s) => s.scheduleId !== scheduleId);
        return { ...found };
      },
    },
    tasks: {
      async listDue(orgId: string, now: Date): Promise<Task[]> {
        calls.push(`taskListDue:${orgId}:${now.toISOString()}`);
        return state.tasks[orgId] ?? [];
      },
    },
    orgs: {
      async list(options: { limit?: number } = {}): Promise<OrgConfig[]> {
        calls.push(`orgList:${String(options.limit)}`);
        return (input.orgs ?? []).map(orgOf);
      },
    },
  };
  return { ports, calls, fired, state };
}

/* ───────────────────────────── 用例 ───────────────────────────── */

describe('B29-I36 到期扫描：排程/任务 → OrgEvent', () => {
  it('一次性排程：出 1 条 org.schedule-due，键用本轮 fireAt，markFired(null) 进 fired 终态', async () => {
    const h = portsOf({ schedules: [scheduleOf()] });
    const result = await new DueScanner(h.ports).scan({ now: NOW, includeTasks: false });

    expect(result.events).toHaveLength(1);
    const [event] = result.events;
    expect(event.type).toBe('org.schedule-due');
    expect(event.domain).toBe('org');
    expect(event.org_id).toBe('org-a');
    expect(event.subject_ref).toBe('schedule:sch-1');
    expect(event.idempotency_key).toBe('tick:sch-1:2026-12-04T09:00:00.000Z');
    expect(event.principal).toEqual({ type: 'system', id: 'ticker' });
    expect(event.occurred_at).toBe(NOW.toISOString());
    expect(validateOrgEvent(event).ok).toBe(true);

    expect(h.fired).toEqual([{ scheduleId: 'sch-1', next: null }]);
    expect(result.schedules[0]).toMatchObject({ scheduleId: 'sch-1', nextFireAt: null, status: 'fired', fireAt: '2026-12-04T09:00:00.000Z' });
    expect(result.skipped).toEqual([]);
  });

  it('重复排程：键取「本轮触发时刻」而不是推进后的 fireAt（否则下一次触发会撞键）', async () => {
    const schedule = scheduleOf({ repeatEverySeconds: 3600 });
    const h = portsOf({ schedules: [schedule] });
    const result = await new DueScanner(h.ports).scan({ now: NOW, includeTasks: false });

    const [event] = result.events;
    expect(event.idempotency_key).toBe('tick:sch-1:2026-12-04T09:00:00.000Z');
    const next = nextFireAtFor(schedule, NOW) as Date;
    expect(h.fired).toEqual([{ scheduleId: 'sch-1', next: next.toISOString() }]);
    expect(event.idempotency_key).not.toBe(`tick:sch-1:${next.toISOString()}`);
    expect(result.schedules[0].nextFireAt).toBe(next.toISOString());
  });

  it('同一排程第二轮扫描不再出事件（已在库里推进），证明抢占有效', async () => {
    const h = portsOf({ schedules: [scheduleOf({ repeatEverySeconds: 3600 })] });
    const scanner = new DueScanner(h.ports);
    const first = await scanner.scan({ now: NOW, includeTasks: false });
    const second = await scanner.scan({ now: NOW, includeTasks: false });

    expect(first.events).toHaveLength(1);
    expect(second.events).toHaveLength(0);
    expect(h.fired).toHaveLength(1);
  });

  it('markFired 抢不到（0 行 / 并发）→ skipped=concurrent-claim，本轮不出事件、不抛', async () => {
    const h = portsOf({ schedules: [scheduleOf({ scheduleId: 'sch-race' })], markFiredFails: new Set(['sch-race']) });
    const result = await new DueScanner(h.ports).scan({ now: NOW, includeTasks: false });

    expect(result.events).toEqual([]);
    expect(result.skipped).toEqual([
      expect.objectContaining({ kind: 'schedule', id: 'sch-race', reason: 'concurrent-claim' }),
    ]);
  });

  it('orgId 含点号：排程跳过（bad-org-id），不调 markFired', async () => {
    const h = portsOf({ schedules: [scheduleOf({ orgId: 'org.a' })] });
    const result = await new DueScanner(h.ports).scan({ now: NOW, includeTasks: false });

    expect(result.events).toEqual([]);
    expect(result.skipped[0]).toMatchObject({ kind: 'schedule', reason: 'bad-org-id' });
    expect(h.fired).toEqual([]);
    expect(h.calls.some((c) => c.startsWith('markFired'))).toBe(false);
  });

  it('任务到期：每条一个 task.due，键 tick:<taskId>:<dueAt>，不推进任何状态', async () => {
    const h = portsOf({ orgs: ['org-a'], tasks: { 'org-a': [taskOf()] } });
    const result = await new DueScanner(h.ports).scan({ now: NOW, includeSchedules: false });

    expect(result.events).toHaveLength(1);
    const [event] = result.events;
    expect(event.type).toBe('task.due');
    expect(event.domain).toBe('task');
    expect(event.subject_ref).toBe('task:tsk-1');
    expect(event.idempotency_key).toBe('tick:tsk-1:2026-12-04T08:00:00.000Z');
    expect(validateOrgEvent(event).ok).toBe(true);
    // 只有一次 listDue，没有任何写方法
    expect(h.calls.filter((c) => c.startsWith('taskListDue'))).toHaveLength(1);
    expect(h.calls.some((c) => c.startsWith('markFired'))).toBe(false);
    // 任务表没动
    expect(h.state.tasks['org-a'][0].status).toBe('in_progress');
  });

  it('同一任务连续两轮扫描：同 dueAt → 同 idempotency_key 且同 event_id（交给 I33/NATS 去重）', async () => {
    const h = portsOf({ orgs: ['org-a'], tasks: { 'org-a': [taskOf()] } });
    const scanner = new DueScanner(h.ports);
    const first = await scanner.scan({ now: NOW, includeSchedules: false });
    const second = await scanner.scan({ now: now(NOW, 15_000), includeSchedules: false });

    expect(first.events).toHaveLength(1);
    expect(second.events).toHaveLength(1);
    expect(second.events[0].idempotency_key).toBe(first.events[0].idempotency_key);
    expect(second.events[0].event_id).toBe(first.events[0].event_id);
    // occurred_at 变了（两轮不同），但键与 id 不跟着变
    expect(second.events[0].occurred_at).not.toBe(first.events[0].occurred_at);
  });

  it('每 org 任务上限生效（taskLimitPerOrg=1 时 3 条只出 1 条）', async () => {
    const h = portsOf({
      orgs: ['org-a'],
      tasks: {
        'org-a': [
          taskOf({ taskId: 'tsk-1' }),
          taskOf({ taskId: 'tsk-2' }),
          taskOf({ taskId: 'tsk-3' }),
        ],
      },
    });
    const result = await new DueScanner(h.ports).scan({ now: NOW, includeSchedules: false, taskLimitPerOrg: 1 });
    expect(result.tasks.map((t) => t.taskId)).toEqual(['tsk-1']);
  });

  it('任务侧 orgId 非法：整组织跳过（bad-org-id），不查任务', async () => {
    const h = portsOf({ orgs: ['org a'], tasks: { 'org a': [taskOf()] } });
    const result = await new DueScanner(h.ports).scan({ now: NOW, includeSchedules: false });

    expect(result.events).toEqual([]);
    expect(result.skipped[0]).toMatchObject({ kind: 'task', orgId: 'org a', reason: 'bad-org-id' });
    expect(h.calls.some((c) => c.startsWith('taskListDue'))).toBe(false);
  });

  it('顺序：排程事件排在任务事件之前', async () => {
    const h = portsOf({ schedules: [scheduleOf()], orgs: ['org-a'], tasks: { 'org-a': [taskOf()] } });
    const result = await new DueScanner(h.ports).scan({ now: NOW });
    expect(result.events.map((e) => e.type)).toEqual(['org.schedule-due', 'task.due']);
  });

  it('includeSchedules:false / includeTasks:false 各自关断', async () => {
    const h = portsOf({ schedules: [scheduleOf()], orgs: ['org-a'], tasks: { 'org-a': [taskOf()] } });
    const onlyTasks = await new DueScanner(h.ports).scan({ now: NOW, includeSchedules: false });
    expect(onlyTasks.events.map((e) => e.type)).toEqual(['task.due']);

    const h2 = portsOf({ schedules: [scheduleOf()], orgs: ['org-a'], tasks: { 'org-a': [taskOf()] } });
    const onlySchedules = await new DueScanner(h2.ports).scan({ now: NOW, includeTasks: false });
    expect(onlySchedules.events.map((e) => e.type)).toEqual(['org.schedule-due']);
  });

  it('参数校验：limit 非正整数 / now 非法 → 直接拒（不静默按默认值跑）', async () => {
    const h = portsOf({ schedules: [] });
    const scanner = new DueScanner(h.ports);
    await expect(scanner.scan({ scheduleLimit: 0 })).rejects.toThrow(/scheduleLimit 必须是正整数/);
    await expect(scanner.scan({ taskLimitPerOrg: -1 })).rejects.toThrow(/taskLimitPerOrg 必须是正整数/);
    await expect(scanner.scan({ orgLimit: 1.5 })).rejects.toThrow(/orgLimit 必须是正整数/);
    await expect(scanner.scan({ now: new Date('nope') })).rejects.toThrow(/now 必须是合法 Date/);
  });

  it('默认上限：scheduleLimit 50 / taskLimitPerOrg 50 / orgLimit 100 透到仓储', async () => {
    const h = portsOf({ schedules: [], orgs: [] });
    await new DueScanner(h.ports).scan({ now: NOW });
    expect(h.calls).toContain(`listDue:${NOW.toISOString()}:${String(DEFAULT_SCHEDULE_LIMIT)}`);
    expect(h.calls).toContain(`orgList:${String(DEFAULT_ORG_LIMIT)}`);
    expect(DEFAULT_TASK_LIMIT_PER_ORG).toBe(50);
  });

  it('now 注入：构造器给时钟，scan 不传 now 也能用', async () => {
    const h = portsOf({ schedules: [scheduleOf()] });
    const result = await new DueScanner(h.ports, { now: () => NOW }).scan({ includeTasks: false });
    expect(result.scannedAt).toBe(NOW.toISOString());
    expect(result.events).toHaveLength(1);
  });

  it('确定性 event_id：同 seed 同 id；换时刻换 id；形状是 26 位 ULID 字符集', () => {
    const a = eventIdFor('org.schedule-due', 'sch-1', '2026-12-04T09:00:00.000Z');
    const b = eventIdFor('org.schedule-due', 'sch-1', '2026-12-04T09:00:00.000Z');
    const c = eventIdFor('org.schedule-due', 'sch-1', '2026-12-05T09:00:00.000Z');
    const d = eventIdFor('task.due', 'sch-1', '2026-12-04T09:00:00.000Z');

    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(d);
    expect(a).toHaveLength(26);
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it('真机形状：pg 把 timestamptz 解析成 Date → 键必须是 ISO（不是 Date.toString 那种带时区的串）', () => {
    // 第 8 波真机冒烟抓到的：仓储类型写 string，运行时是 Date
    const schedule = { ...scheduleOf(), fireAt: new Date('2026-12-04T09:00:00.000Z') as unknown as string };
    const event = scheduleDueEvent(schedule as never, NOW.toISOString());
    expect(event.idempotency_key).toBe('tick:sch-1:2026-12-04T09:00:00.000Z');
    expect(event.idempotency_key).not.toContain('GMT');

    const task = { ...taskOf(), dueAt: new Date('2026-12-04T08:00:00.000Z') as unknown as string };
    const taskEvent = taskDueEvent(task as never, NOW.toISOString());
    expect(taskEvent.idempotency_key).toBe('tick:tsk-1:2026-12-04T08:00:00.000Z');
    expect(taskEvent.idempotency_key).not.toContain('GMT');
  });

  it('时间非法：直接拒（不拿 Invalid Date 去拼键）', () => {
    expect(() => scheduleDueEvent({ ...scheduleOf(), fireAt: 'not-a-time' } as never, NOW.toISOString())).toThrow(/fireAt 不是合法时刻/);
    expect(() => taskDueEvent({ ...taskOf(), dueAt: 'not-a-time' } as never, NOW.toISOString())).toThrow(/dueAt 不是合法时刻/);
  });

  it('两个构造器都是纯函数（不改入参、键式固定）', () => {
    const schedule = scheduleOf({ repeatEverySeconds: 60 });
    const before = JSON.stringify(schedule);
    const at = NOW.toISOString();
    const event = scheduleDueEvent(schedule, at);
    expect(JSON.stringify(schedule)).toBe(before);
    expect(event.idempotency_key).toBe(scheduleTickKey('sch-1', schedule.fireAt));
    expect(event.principal).toEqual(TICKER_PRINCIPAL);

    const task = taskOf();
    const taskEvent = taskDueEvent(task, at);
    expect(taskEvent.idempotency_key).toBe(taskTickKey('tsk-1', '2026-12-04T08:00:00.000Z'));
    expect(taskEvent.event_id).toBe(eventIdFor('task.due', 'tsk-1', '2026-12-04T08:00:00.000Z'));
  });

  it('任务没有 dueAt 时退化用本轮时刻作键右半边（不该出现，但不抛）', () => {
    const event = taskDueEvent(taskOf({ dueAt: null }), NOW.toISOString());
    expect(event.idempotency_key).toBe(taskTickKey('tsk-1', NOW.toISOString()));
    expect(validateOrgEvent(event).ok).toBe(true);
  });
});

function now(base: Date, deltaMs: number): Date {
  return new Date(base.getTime() + deltaMs);
}
