import { describe, expect, it } from 'vitest';
import { TASK_TOOL_NAMES, TaskTools, type TaskToolContext } from './task-tools.js';
import { canTransition, type Task, type TaskCreateInput, type TaskRepository, type TaskStatus } from '../../org/task.repository.js';

function ctx(over: Partial<TaskToolContext> = {}): TaskToolContext {
  return { orgId: 'org-1', triggerEventId: 'evt-1', principalId: 'butler:org-1', ...over };
}

interface FakeRepo extends Pick<TaskRepository, 'create' | 'get' | 'transition'> {
  rows: Map<string, Task>;
  creations: TaskCreateInput[];
  failCreate?: Error;
}

function fakeRepo(): FakeRepo {
  const rows = new Map<string, Task>();
  let seq = 0;
  const repo: FakeRepo = {
    rows,
    creations: [],
    async create(input: TaskCreateInput) {
      if (repo.failCreate) throw repo.failCreate;
      seq += 1;
      const task: Task = {
        taskId: `tsk_sm${seq}`,
        orgId: input.orgId,
        title: input.title,
        goal: input.goal ?? '',
        acceptance: input.acceptance ?? '',
        assigneeType: input.assigneeType,
        assigneeId: input.assigneeId,
        status: 'created',
        dueAt: input.dueAt ? input.dueAt.toISOString() : null,
        createdBy: input.createdBy,
        createdAt: new Date(1_700_000_000_000 + seq).toISOString(),
      };
      rows.set(task.taskId, task);
      repo.creations.push(input);
      return task;
    },
    async get(taskId: string) {
      return rows.get(taskId) ?? null;
    },
    async transition(taskId: string, to: TaskStatus) {
      const current = rows.get(taskId);
      if (!current) throw new Error(`task.transition 失败：任务不存在 ${taskId}`);
      if (!canTransition(current.status, to)) {
        throw new Error(`task.transition 非法迁移：${current.status} → ${to}`);
      }
      const next: Task = { ...current, status: to };
      rows.set(taskId, next);
      return next;
    },
  };
  return repo;
}

function tools(repo: FakeRepo, opts?: { now?: () => number }) {
  return new TaskTools(repo as unknown as TaskRepository, opts);
}

describe('TaskTools 定义（B29-I38）', () => {
  it('tools/list：三条工具、名字稳定、create 不暴露 orgId 入参', () => {
    const defs = tools(fakeRepo()).definitions();
    expect(defs.map((d) => d.name)).toEqual([...TASK_TOOL_NAMES]);
    const create = defs.find((d) => d.name === 'task.create')!;
    const schema = create.inputSchema as { required: string[]; properties: Record<string, unknown> };
    expect(schema.required.sort()).toEqual(['assigneeId', 'assigneeType', 'title']);
    expect(Object.keys(schema.properties).sort()).toEqual(
      ['acceptance', 'assigneeId', 'assigneeType', 'dueAt', 'goal', 'title'],
    );
    expect(schema.properties).not.toHaveProperty('orgId');
    const update = defs.find((d) => d.name === 'task.update')!;
    expect((update.inputSchema as { properties: { status: { enum: string[] } } }).properties.status.enum).toEqual([
      'created',
      'in_progress',
      'done',
    ]);
  });

  it('未知工具 → bad-arguments（不抛错）', async () => {
    const res = await tools(fakeRepo()).call('task.delete', {}, ctx());
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ ok: false, code: 'bad-arguments' });
  });
});

describe('task.create（B29-I38）', () => {
  it('组织取上下文而非入参；createdBy = 主体；返回结构化 task', async () => {
    const repo = fakeRepo();
    const res = await tools(repo).call(
      'task.create',
      { title: '整理机房台账', assigneeType: 'human', assigneeId: 'u2', goal: '月底前', acceptance: '台账可查' },
      ctx({ orgId: 'org-9', triggerEventId: 'evt-a' }),
    );

    expect(res.isError).toBeUndefined();
    expect(repo.creations[0]).toMatchObject({
      orgId: 'org-9',
      title: '整理机房台账',
      assigneeType: 'human',
      assigneeId: 'u2',
      goal: '月底前',
      acceptance: '台账可查',
      createdBy: 'butler:org-1',
    });
    const task = (res.structuredContent as { task: Task }).task;
    expect(task.status).toBe('created');
    expect(res.content[0]?.text).toContain('整理机房台账');
  });

  it('模型硬塞 orgId 也不生效（extra 参数被忽略，组织仍取上下文）', async () => {
    const repo = fakeRepo();
    await tools(repo).call(
      'task.create',
      { title: 't', assigneeType: 'agent', assigneeId: 'agt_1', orgId: 'org-evil' },
      ctx({ orgId: 'org-1' }),
    );
    expect(repo.creations[0]?.orgId).toBe('org-1');
  });

  it('参数错误 → bad-arguments：缺 title / 空 title / 非法 assigneeType / 坏 dueAt', async () => {
    const t = tools(fakeRepo());
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ assigneeType: 'human', assigneeId: 'u1' }, /缺少必填参数 title/],
      [{ title: '  ', assigneeType: 'human', assigneeId: 'u1' }, /title 不能为空/],
      [{ title: 'x', assigneeType: 'robot', assigneeId: 'u1' }, /assigneeType 只能是 human 或 agent/],
      [{ title: 'x', assigneeType: 'human', assigneeId: 'u1', dueAt: '下周一' }, /dueAt 不是合法时刻/],
      [{ title: 'x', assigneeType: 'human', assigneeId: '' }, /assigneeId 不能为空/],
      [{ title: 42, assigneeType: 'human', assigneeId: 'u1' }, /title 必须是字符串/],
    ];
    for (const [args, pattern] of cases) {
      const res = await t.call('task.create', args, ctx());
      expect(res.isError).toBe(true);
      expect(res.structuredContent?.code).toBe('bad-arguments');
      expect(String(res.structuredContent?.message)).toMatch(pattern);
    }
  });

  it('仓储报错 → internal（不抛），错误信息原样回给模型', async () => {
    const repo = fakeRepo();
    repo.failCreate = new Error('connect ECONNREFUSED 10.0.0.1:5432');
    const res = await tools(repo).call('task.create', { title: 'x', assigneeType: 'human', assigneeId: 'u1' }, ctx());
    expect(res.structuredContent).toMatchObject({ ok: false, code: 'internal' });
    expect(String(res.structuredContent?.message)).toContain('ECONNREFUSED');
  });

  it('缺 orgId 的上下文 → internal（组织边界必须由平台注入，绝不落默认组织）', async () => {
    const repo = fakeRepo();
    const res = await tools(repo).call('task.create', { title: 'x', assigneeType: 'human', assigneeId: 'u1' }, ctx({ orgId: '' }));
    expect(res.structuredContent).toMatchObject({ ok: false, code: 'internal' });
    expect(repo.creations).toHaveLength(0);
  });
});

describe('task.create / task.update 幂等（B29-I38）', () => {
  it('同 trigger_event_id + 同参数重复调用 → 只建一条，第二次标 idempotent', async () => {
    const repo = fakeRepo();
    const t = tools(repo);
    const args = { title: '派给运维', assigneeType: 'human', assigneeId: 'u2' };

    const first = await t.call('task.create', args, ctx({ triggerEventId: 'evt-1' }));
    const second = await t.call('task.create', args, ctx({ triggerEventId: 'evt-1' }));

    expect(repo.creations).toHaveLength(1);
    expect(first.structuredContent?.idempotent).toBeUndefined();
    expect(second.structuredContent).toMatchObject({ ok: true, idempotent: true });
    expect((second.structuredContent as { task: Task }).task.taskId).toBe(
      (first.structuredContent as { task: Task }).task.taskId,
    );
  });

  it('并发同键只单飞一次（两个请求同时进来也只建一条）', async () => {
    const repo = fakeRepo();
    const t = tools(repo);
    const args = { title: '并发', assigneeType: 'human', assigneeId: 'u2' };
    const [a, b] = await Promise.all([
      t.call('task.create', args, ctx({ triggerEventId: 'evt-c' })),
      t.call('task.create', args, ctx({ triggerEventId: 'evt-c' })),
    ]);
    expect(repo.creations).toHaveLength(1);
    expect((a.structuredContent as { task: Task }).task.taskId).toBe((b.structuredContent as { task: Task }).task.taskId);
  });

  it('幂等键含组织与参数摘要：换 trigger_event / 换组织 / 改参数都会各自生效', async () => {
    const repo = fakeRepo();
    const t = tools(repo);
    const args = { title: '同一标题', assigneeType: 'human', assigneeId: 'u2' };

    await t.call('task.create', args, ctx({ triggerEventId: 'evt-1' }));
    await t.call('task.create', args, ctx({ triggerEventId: 'evt-2' }));
    await t.call('task.create', args, ctx({ orgId: 'org-2', triggerEventId: 'evt-1' }));
    await t.call('task.create', { ...args, title: '换个标题' }, ctx({ triggerEventId: 'evt-1' }));

    expect(repo.creations).toHaveLength(4);
    expect(repo.creations.map((c) => c.orgId)).toEqual(['org-1', 'org-1', 'org-2', 'org-1']);
  });

  it('TTL 过期后同键重新执行（幂等表不是永久去重）', async () => {
    const repo = fakeRepo();
    let now = 1_000_000;
    const t = tools(repo, { now: () => now });
    const args = { title: 'ttl', assigneeType: 'human', assigneeId: 'u2' };

    await t.call('task.create', args, ctx({ triggerEventId: 'evt-t' }));
    now += 60 * 60 * 1000 + 1;
    await t.call('task.create', args, ctx({ triggerEventId: 'evt-t' }));
    expect(repo.creations).toHaveLength(2);
  });

  it('失败结果不进幂等表：修好参数后能真的重试', async () => {
    const repo = fakeRepo();
    const t = tools(repo);
    const bad = await t.call('task.create', { title: '', assigneeType: 'human', assigneeId: 'u1' }, ctx());
    expect(bad.isError).toBe(true);

    const good = await t.call('task.create', { title: 'ok', assigneeType: 'human', assigneeId: 'u1' }, ctx());
    expect(good.isError).toBeUndefined();
    expect(repo.creations).toHaveLength(1);
  });

  it('task.get 不占幂等表（只读，不能掩盖别处刚改过的状态）', async () => {
    const repo = fakeRepo();
    const t = tools(repo);
    const created = await t.call('task.create', { title: 'r', assigneeType: 'human', assigneeId: 'u1' }, ctx());
    const taskId = (created.structuredContent as { task: Task }).task.taskId;

    await t.call('task.get', { taskId }, ctx({ triggerEventId: 'evt-g' }));
    await t.call('task.update', { taskId, status: 'in_progress' }, ctx({ triggerEventId: 'evt-u' }));
    const after = await t.call('task.get', { taskId }, ctx({ triggerEventId: 'evt-g' }));

    expect((after.structuredContent as { task: Task }).task.status).toBe('in_progress');
    expect(t.stats().entries).toBe(2); // create + update 两条写结果
  });
});

describe('task.update / task.get（B29-I38）', () => {
  it('update 顺向迁移 created → in_progress → done；同状态重复调用是 no-op 成功', async () => {
    const repo = fakeRepo();
    const t = tools(repo);
    const created = await t.call('task.create', { title: 'u', assigneeType: 'agent', assigneeId: 'agt_1' }, ctx());
    const taskId = (created.structuredContent as { task: Task }).task.taskId;

    const started = await t.call('task.update', { taskId, status: 'in_progress' }, ctx({ triggerEventId: 'e1' }));
    expect((started.structuredContent as { task: Task }).task.status).toBe('in_progress');

    const again = await t.call('task.update', { taskId, status: 'in_progress' }, ctx({ triggerEventId: 'e2' }));
    expect(again.structuredContent).toMatchObject({ ok: true, noop: true });

    const done = await t.call('task.update', { taskId, status: 'done' }, ctx({ triggerEventId: 'e3' }));
    expect((done.structuredContent as { task: Task }).task.status).toBe('done');
  });

  it('非法迁移（done → created）→ invalid-transition 结构化错误', async () => {
    const repo = fakeRepo();
    const t = tools(repo);
    const created = await t.call('task.create', { title: 'x', assigneeType: 'human', assigneeId: 'u1' }, ctx());
    const taskId = (created.structuredContent as { task: Task }).task.taskId;
    await t.call('task.update', { taskId, status: 'in_progress' }, ctx({ triggerEventId: 'e1' }));
    await t.call('task.update', { taskId, status: 'done' }, ctx({ triggerEventId: 'e2' }));

    const bad = await t.call('task.update', { taskId, status: 'created' }, ctx({ triggerEventId: 'e3' }));
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent).toMatchObject({ ok: false, code: 'invalid-transition' });
  });

  it('跨组织的 taskId → task-not-found（不泄露其它组织有没有这条任务）', async () => {
    const repo = fakeRepo();
    const t = tools(repo);
    const created = await t.call('task.create', { title: 'x', assigneeType: 'human', assigneeId: 'u1' }, ctx({ orgId: 'org-1' }));
    const taskId = (created.structuredContent as { task: Task }).task.taskId;

    const read = await t.call('task.get', { taskId }, ctx({ orgId: 'org-2' }));
    expect(read.structuredContent).toMatchObject({ ok: false, code: 'task-not-found' });

    const upd = await t.call('task.update', { taskId, status: 'in_progress' }, ctx({ orgId: 'org-2' }));
    expect(upd.structuredContent).toMatchObject({ ok: false, code: 'task-not-found' });
    expect(repo.rows.get(taskId)?.status).toBe('created');
  });

  it('taskId 不存在 / status 非法 → 各自的结构化错误', async () => {
    const t = tools(fakeRepo());
    expect((await t.call('task.get', { taskId: 'tsk_none' }, ctx())).structuredContent).toMatchObject({
      code: 'task-not-found',
    });
    expect((await t.call('task.update', { taskId: 'tsk_none', status: 'weird' }, ctx())).structuredContent).toMatchObject({
      code: 'bad-arguments',
    });
    expect((await t.call('task.update', { taskId: 'tsk_none', status: 'done' }, ctx())).structuredContent).toMatchObject({
      code: 'task-not-found',
    });
  });
});
