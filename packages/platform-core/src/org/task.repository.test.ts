import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isUlid } from '@dsh/shared';
import {
  TASK_DDL,
  TASK_STATUSES,
  canTransition,
  isTaskAssigneeType,
  isTaskStatus,
  TaskRepository,
  type PgPoolLike,
} from './task.repository.js';

/** 记录调用并按队列返回 canned rows 的 fake pool（对齐 session-binding.test 注入风格）。 */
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
    return this.calls[this.calls.length - 1];
  }
}

function taskRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    task_id: 'tsk_01HXYZ00000000000000000000',
    org_id: 'org-1',
    title: '拆第二条任务',
    goal: '把延期诉求落到任务上',
    acceptance: '回执含新到期时间',
    assignee_type: 'human',
    assignee_id: 'u-1',
    status: 'created',
    due_at: null,
    created_by: 'agent-1',
    created_at: '2026-12-04T01:00:00Z',
    ...overrides,
  };
}

describe('任务状态机与取值校验', () => {
  it('isTaskStatus / isTaskAssigneeType 只认白名单取值', () => {
    for (const s of TASK_STATUSES) expect(isTaskStatus(s)).toBe(true);
    expect(isTaskStatus('rejected')).toBe(false);
    expect(isTaskStatus(undefined)).toBe(false);
    expect(isTaskAssigneeType('human')).toBe(true);
    expect(isTaskAssigneeType('agent')).toBe(true);
    expect(isTaskAssigneeType('bot')).toBe(false);
  });

  it.each<[string, string, boolean]>([
    ['created', 'in_progress', true],
    ['in_progress', 'done', true],
    ['created', 'done', false],
    ['done', 'in_progress', false],
    ['done', 'created', false],
    ['in_progress', 'created', false],
  ])('%s → %s 应为 %s', (from, to, allowed) => {
    expect(canTransition(from as never, to as never)).toBe(allowed);
  });
});

describe('TaskRepository.create', () => {
  it('生成 tsk_ 前缀 + ULID 的 id，参数绑定正确，status 缺省 created、due_at 为 null', async () => {
    const pool = new FakePool().enqueue({ rows: [taskRow()] });
    const repo = new TaskRepository(pool);
    const result = await repo.create({
      orgId: 'org-1',
      title: '拆第二条任务',
      goal: '把延期诉求落到任务上',
      acceptance: '回执含新到期时间',
      assigneeType: 'human',
      assigneeId: 'u-1',
      createdBy: 'agent-1',
    });
    expect(result.taskId).toMatch(/^tsk_/);
    expect(isUlid(result.taskId.slice('tsk_'.length))).toBe(true);
    expect(result.status).toBe('created');
    expect(result.dueAt).toBeNull();
    expect(pool.lastCall.text).toContain('INSERT INTO task');
    expect(pool.lastCall.text).toContain('RETURNING');
    const params = pool.lastCall.params ?? [];
    expect(String(params[0])).toMatch(/^tsk_/);
    expect(isUlid(String(params[0]).slice('tsk_'.length))).toBe(true);
    expect(params[1]).toBe('org-1');
    expect(params[2]).toBe('拆第二条任务');
    expect(params[5]).toBe('human');
    expect(params[6]).toBe('u-1');
    expect(params[7]).toBe('created');
    expect(params[8]).toBeNull();
    expect(params[9]).toBe('agent-1');
  });

  it('传入 dueAt 时绑定 ISO 字符串', async () => {
    const pool = new FakePool().enqueue({ rows: [taskRow({ due_at: '2026-12-05T09:00:00.000Z' })] });
    const repo = new TaskRepository(pool);
    const due = new Date('2026-12-05T09:00:00Z');
    await repo.create({
      orgId: 'org-1',
      title: '任务',
      assigneeType: 'agent',
      assigneeId: 'a-1',
      createdBy: 'u-1',
      dueAt: due,
    });
    expect(pool.lastCall.params?.[8]).toBe('2026-12-05T09:00:00.000Z');
  });

  it('空关键字段在触库前抛错，不发查询', async () => {
    const repo = new TaskRepository(new FakePool());
    await expect(
      repo.create({ orgId: '', title: 't', assigneeType: 'human', assigneeId: 'u', createdBy: 'c' }),
    ).rejects.toThrow(/不能为空/);
    await expect(
      repo.create({ orgId: 'o', title: '', assigneeType: 'human', assigneeId: 'u', createdBy: 'c' }),
    ).rejects.toThrow(/不能为空/);
  });

  it('非法 assigneeType 在触库前抛错', async () => {
    const repo = new TaskRepository(new FakePool());
    await expect(
      repo.create({
        orgId: 'o',
        title: 't',
        assigneeType: 'bot' as never,
        assigneeId: 'u',
        createdBy: 'c',
      }),
    ).rejects.toThrow(/非法 assigneeType/);
  });
});

describe('TaskRepository.get', () => {
  it('无行返回 null', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new TaskRepository(pool);
    expect(await repo.get('tsk-none')).toBeNull();
    expect(pool.lastCall.text).toContain('WHERE task_id = $1');
  });

  it('有行映射为 Task（due_at 非空转字符串）', async () => {
    const pool = new FakePool().enqueue({
      rows: [taskRow({ status: 'in_progress', due_at: '2026-12-05T09:00:00Z' })],
    });
    const repo = new TaskRepository(pool);
    const result = await repo.get('tsk-1');
    expect(result).toMatchObject({
      status: 'in_progress',
      assigneeType: 'human',
      dueAt: '2026-12-05T09:00:00.000Z',
    });
  });

  it('DB 返回非法 status 抛错（不静默吞脏数据）', async () => {
    const pool = new FakePool().enqueue({ rows: [taskRow({ status: 'rejected' })] });
    const repo = new TaskRepository(pool);
    await expect(repo.get('tsk-1')).rejects.toThrow(/状态非法/);
  });

  it('DB 返回非法 assignee_type 抛错', async () => {
    const pool = new FakePool().enqueue({ rows: [taskRow({ assignee_type: 'bot' })] });
    const repo = new TaskRepository(pool);
    await expect(repo.get('tsk-1')).rejects.toThrow(/承接方类型非法/);
  });
});

describe('TaskRepository.list', () => {
  it('按 org 过滤，created_at 倒序、task_id 兜底', async () => {
    const pool = new FakePool().enqueue({ rows: [taskRow(), taskRow({ task_id: 'tsk-2' })] });
    const repo = new TaskRepository(pool);
    const rows = await repo.list('org-1');
    expect(pool.lastCall.text).toContain('WHERE org_id = $1');
    expect(pool.lastCall.text).toContain('ORDER BY created_at DESC, task_id DESC');
    expect(pool.lastCall.params).toEqual(['org-1']);
    expect(rows).toHaveLength(2);
  });

  it('叠加状态过滤时绑定 status 参数', async () => {
    const pool = new FakePool().enqueue({ rows: [taskRow()] });
    const repo = new TaskRepository(pool);
    await repo.list('org-1', { status: 'created' });
    expect(pool.lastCall.text).toContain('AND status = $2');
    expect(pool.lastCall.params).toEqual(['org-1', 'created']);
  });
});

describe('TaskRepository.transition', () => {
  it('合法三步 created→in_progress→done 依次通过，条件 UPDATE 带当前态', async () => {
    const pool = new FakePool()
      .enqueue({ rows: [taskRow({ status: 'created' })] })
      .enqueue({ rows: [taskRow({ status: 'in_progress' })] })
      .enqueue({ rows: [taskRow({ status: 'in_progress' })] })
      .enqueue({ rows: [taskRow({ status: 'done' })] });
    const repo = new TaskRepository(pool);
    const step1 = await repo.transition('tsk-1', 'in_progress');
    expect(step1.status).toBe('in_progress');
    const step2 = await repo.transition('tsk-1', 'done');
    expect(step2.status).toBe('done');
    expect(pool.calls).toHaveLength(4);
    expect(pool.calls[1].text).toContain('WHERE task_id = $1 AND status = $2');
    expect(pool.calls[1].params).toEqual(['tsk-1', 'created', 'in_progress']);
    expect(pool.calls[3].params).toEqual(['tsk-1', 'in_progress', 'done']);
  });

  it('非法迁移 created→done 直跳抛错，且只发 get 不发 UPDATE', async () => {
    const pool = new FakePool().enqueue({ rows: [taskRow({ status: 'created' })] });
    const repo = new TaskRepository(pool);
    await expect(repo.transition('tsk-1', 'done')).rejects.toThrow(/非法迁移/);
    expect(pool.calls).toHaveLength(1);
  });

  it('任务不存在抛错', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new TaskRepository(pool);
    await expect(repo.transition('tsk-none', 'in_progress')).rejects.toThrow(/任务不存在/);
  });

  it('条件 UPDATE 命中 0 行视为并发冲突抛错', async () => {
    const pool = new FakePool()
      .enqueue({ rows: [taskRow({ status: 'created' })] })
      .enqueue({ rows: [] });
    const repo = new TaskRepository(pool);
    await expect(repo.transition('tsk-1', 'in_progress')).rejects.toThrow(/并发冲突/);
  });
});

describe('TaskRepository.listDue', () => {
  it('只挑未完成且到期的任务，按 due_at 升序，now 绑定 ISO', async () => {
    const pool = new FakePool().enqueue({
      rows: [taskRow({ due_at: '2026-12-05T09:00:00Z' }), taskRow({ task_id: 'tsk-2', due_at: '2026-12-05T10:00:00Z' })],
    });
    const repo = new TaskRepository(pool);
    const now = new Date('2026-12-05T12:00:00Z');
    const rows = await repo.listDue('org-1', now);
    expect(pool.lastCall.text).toContain("status <> 'done'");
    expect(pool.lastCall.text).toContain('due_at IS NOT NULL');
    expect(pool.lastCall.text).toContain('due_at <= $2');
    expect(pool.lastCall.text).toContain('ORDER BY due_at ASC, task_id ASC');
    expect(pool.lastCall.params).toEqual(['org-1', '2026-12-05T12:00:00.000Z']);
    expect(rows).toHaveLength(2);
  });

  it('now 缺省取当前时刻', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new TaskRepository(pool);
    await repo.listDue('org-1');
    expect(pool.lastCall.params?.[0]).toBe('org-1');
    expect(typeof pool.lastCall.params?.[1]).toBe('string');
  });
});

describe('DDL 防漂移闸门', () => {
  const normalize = (sql: string): string => sql.replace(/\r\n/g, '\n').trimEnd();

  it('TASK_DDL 与 003_task.sql 逐字一致（仅归一化行尾/末尾空白）', () => {
    const upSql = readFileSync(path.join(__dirname, 'migrations', '003_task.sql'), 'utf8');
    expect(normalize(TASK_DDL)).toBe(normalize(upSql));
  });

  it('DDL 含三态 CHECK、承接方 CHECK、due_at 可空、组织/到期索引', () => {
    expect(TASK_DDL).toContain('CREATE TABLE IF NOT EXISTS task');
    expect(TASK_DDL).toContain("CHECK (status IN ('created','in_progress','done'))");
    expect(TASK_DDL).toContain("CHECK (assignee_type IN ('human','agent'))");
    expect(TASK_DDL).toContain('due_at        TIMESTAMPTZ');
    expect(TASK_DDL).toContain('idx_task_org_status');
    expect(TASK_DDL).toContain('idx_task_due_at');
  });
});

describe('I-timefix：时间列毫秒不丢', () => {
  it('due_at 是 Date 时保留毫秒（ticker 到期比较不再退化成秒粒度）', async () => {
    const pool = new FakePool().enqueue({
      rows: [taskRow({ due_at: new Date('2026-12-04T13:12:44.369Z') })],
    });
    const repo = new TaskRepository(pool);
    const task = await repo.get('tsk-1');
    expect(task?.dueAt).toBe('2026-12-04T13:12:44.369Z');
    expect(JSON.stringify(task)).not.toContain('GMT');
  });

  it('created_at 是 Date 时保留毫秒；due_at 为 null 仍是 null', async () => {
    const pool = new FakePool().enqueue({
      rows: [taskRow({ due_at: null, created_at: new Date('2026-12-04T07:12:44.403Z') })],
    });
    const repo = new TaskRepository(pool);
    const task = await repo.get('tsk-1');
    expect(task?.createdAt).toBe('2026-12-04T07:12:44.403Z');
    expect(task?.dueAt).toBeNull();
  });
});
