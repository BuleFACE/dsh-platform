/**
 * B29-I25 单测：任务四端点（契约 §3.2-B3）。
 *
 * 重点：① createdBy 只认令牌主体；② 状态机只顺向，跳级/回流/终态再迁都是 409 + details.from/to；
 * ③ 列表 dueBefore 是开区间且不吃 dueAt=null；④ cursor 与仓储 `created_at DESC, task_id DESC` 同序。
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  TASK_DEFAULT_LIMIT,
  TASK_MAX_LIMIT,
  TaskController,
  type TaskControllerOptions,
  type TaskHttpRequest,
  createTaskNodeHandler,
  decodeTaskCursor,
  encodeTaskCursor,
  matchTaskRoute,
  parseTaskCreateBody,
  parseTaskListQuery,
  parseTaskStatusBody,
  staticTaskTokenAuth,
  toIso,
  toTaskView,
} from './task.controller.js';
import type { Task, TaskStatus } from './task.repository.js';

const TOKEN = 'v1-task-token';
const ORG = 'org-a';
const CREATED = new Date('2026-12-04T09:30:00.000Z');
const NOW = new Date('2026-12-04T10:00:00.000Z');

function task(over: Partial<Task> = {}): Task {
  return {
    taskId: 'tsk_01J9',
    orgId: ORG,
    title: '写季度风险报告',
    goal: '覆盖三条业务线',
    acceptance: '三层评审通过',
    assigneeType: 'agent',
    assigneeId: 'agt_007',
    status: 'created',
    dueAt: CREATED.toString(),
    createdBy: 'u-1234',
    createdAt: CREATED.toString(),
    ...over,
  };
}

function makeController(
  options: {
    tasks?: Task[];
    one?: Task | null;
    onCreate?: () => Task;
    onTransition?: (to: TaskStatus) => Task;
    scopes?: string[];
    orgId?: string | null;
    token?: string;
  } = {},
) {
  const calls: string[] = [];
  const created: unknown[] = [];
  const deps: TaskControllerOptions = {
    auth: staticTaskTokenAuth({
      token: options.token ?? TOKEN,
      subject: {
        uid: 'u-1234',
        ...(options.orgId === null ? {} : { orgId: options.orgId ?? ORG }),
        scopes: options.scopes ?? ['task:read', 'task:write'],
        typ: 'user',
      },
    }),
    repository: {
      async create(input) {
        created.push(input);
        if (options.onCreate) return options.onCreate();
        return task({
          taskId: 'tsk_new',
          title: input.title,
          goal: input.goal ?? '',
          acceptance: input.acceptance ?? '',
          assigneeType: input.assigneeType,
          assigneeId: input.assigneeId,
          createdBy: input.createdBy,
          dueAt: input.dueAt == null ? null : input.dueAt.toString(),
        });
      },
      async get(taskId) {
        calls.push(`get:${taskId}`);
        return options.one === undefined ? task({ taskId }) : options.one;
      },
      async list(orgId, opts) {
        calls.push(`list:${orgId}:${opts?.status ?? '-'}`);
        return options.tasks ?? [];
      },
      async transition(taskId, to) {
        calls.push(`transition:${taskId}:${to}`);
        if (options.onTransition) return options.onTransition(to);
        return task({ taskId, status: to });
      },
    },
    now: () => NOW,
    onError: (error, context) => calls.push(`err:${context.phase}:${error.message}`),
  };
  return { controller: new TaskController(deps), calls, created };
}

function req(over: Partial<TaskHttpRequest> = {}): TaskHttpRequest {
  return { method: 'GET', path: '/v1/tasks', headers: { authorization: `Bearer ${TOKEN}` }, ...over };
}

const CREATE_BODY = JSON.stringify({
  title: '写季度风险报告',
  goal: '覆盖三条业务线',
  acceptance: '三层评审通过',
  assigneeType: 'agent',
  assigneeId: 'agt_007',
  dueAt: '2026-12-05T01:00:00.000Z',
});

describe('matchTaskRoute', () => {
  it('三种形状；别的 null', () => {
    expect(matchTaskRoute('/v1/tasks')).toEqual({ kind: 'collection' });
    expect(matchTaskRoute('/v1/tasks?status=done')).toEqual({ kind: 'collection' });
    expect(matchTaskRoute('/v1/tasks/tsk_1')).toEqual({ kind: 'item', taskId: 'tsk_1' });
    expect(matchTaskRoute('/v1/tasks/tsk_1/status')).toEqual({ kind: 'status', taskId: 'tsk_1' });
    expect(matchTaskRoute('/v1/tasks/tsk_1/other')).toBeNull();
    expect(matchTaskRoute('/v1/tasks/a/b/status')).toBeNull();
    expect(matchTaskRoute('/v1/presets')).toBeNull();
  });
});

describe('toIso / toTaskView', () => {
  it('dueAt / createdAt 都归一；dueAt=null 保持 null', () => {
    const view = toTaskView(task());
    expect(view.createdAt).toBe('2026-12-04T09:30:00.000Z');
    expect(view.dueAt).toBe('2026-12-04T09:30:00.000Z');
    expect(toTaskView(task({ dueAt: null })).dueAt).toBeNull();
    expect(JSON.stringify(view)).not.toContain('GMT');
    expect(() => toIso('不是时刻', 'dueAt')).toThrow(/不是合法时刻/);
  });
});

describe('parseTaskCreateBody', () => {
  it('必填与枚举；dueAt 只收 ISO（不收 Date.toString）', () => {
    const ok = parseTaskCreateBody(CREATE_BODY);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.body.dueAt?.toISOString()).toBe('2026-12-05T01:00:00.000Z');

    expect(parseTaskCreateBody(JSON.stringify({ title: '' })).ok).toBe(false);
    expect(parseTaskCreateBody(JSON.stringify({ title: 'x'.repeat(201) })).ok).toBe(false);
    expect(parseTaskCreateBody(JSON.stringify({ title: 't', assigneeType: 'robot', assigneeId: 'a' })).ok).toBe(false);
    expect(parseTaskCreateBody(JSON.stringify({ title: 't', assigneeType: 'human', assigneeId: 'a.b' })).ok).toBe(false);
    expect(
      parseTaskCreateBody(
        JSON.stringify({ title: 't', assigneeType: 'human', assigneeId: 'u-1', dueAt: CREATED.toString() }),
      ).ok,
    ).toBe(false);
    // null 合法（无截止）
    const noDue = parseTaskCreateBody(JSON.stringify({ title: 't', assigneeType: 'human', assigneeId: 'u-1', dueAt: null }));
    expect(noDue.ok && noDue.body.dueAt).toBeNull();
  });

  it('带偏移的 ISO 也认（+08:00）', () => {
    const parsed = parseTaskCreateBody(
      JSON.stringify({ title: 't', assigneeType: 'human', assigneeId: 'u-1', dueAt: '2026-12-05T09:00:00+08:00' }),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.body.dueAt?.toISOString()).toBe('2026-12-05T01:00:00.000Z');
  });
});

describe('parseTaskListQuery / parseTaskStatusBody', () => {
  it('status 枚举、dueBefore ISO、limit 默认/截断/非法', () => {
    const plain = parseTaskListQuery('');
    expect(plain.ok && plain.query.limit).toBe(TASK_DEFAULT_LIMIT);
    expect(plain.ok && plain.query.dueBefore).toBeNull();

    const big = parseTaskListQuery('limit=9999');
    expect(big.ok && big.query.limit).toBe(TASK_MAX_LIMIT);

    const bad = parseTaskListQuery('limit=0');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe('INVALID_LIMIT');

    expect(parseTaskListQuery('status=blocked').ok).toBe(false);
    expect(parseTaskListQuery(`dueBefore=${encodeURIComponent(CREATED.toString())}`).ok).toBe(false);

    const full = parseTaskListQuery('status=in_progress&assigneeId=agt_1&dueBefore=2026-12-06T00:00:00.000Z');
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.query.status).toBe('in_progress');
      expect(full.query.assigneeId).toBe('agt_1');
      expect(full.query.dueBefore).toBe('2026-12-06T00:00:00.000Z');
    }
  });

  it('status body 只认三态；note 缺省空串', () => {
    const ok = parseTaskStatusBody(JSON.stringify({ to: 'in_progress' }));
    expect(ok.ok && ok.body.note).toBe('');
    expect(parseTaskStatusBody(JSON.stringify({ to: 'blocked' })).ok).toBe(false);
    expect(parseTaskStatusBody('').ok).toBe(false);
    expect(parseTaskStatusBody(JSON.stringify({ to: 'done', note: 5 })).ok).toBe(false);
  });
});

describe('cursor（DESC 序）', () => {
  it('往返；坏 cursor null', () => {
    const cursor = encodeTaskCursor(task());
    expect(decodeTaskCursor(cursor)).toEqual({ createdAt: '2026-12-04T09:30:00.000Z', taskId: 'tsk_01J9' });
    expect(decodeTaskCursor('!!!')).toBeNull();
    expect(decodeTaskCursor(Buffer.from('没有分隔符', 'utf8').toString('base64url'))).toBeNull();
  });
});

describe('TaskController · create', () => {
  it('201 + 契约字段；createdBy 取令牌主体（body 里给了也不认）', async () => {
    const { controller, created } = makeController();
    const res = await controller.handleHttp(
      req({ method: 'POST', body: JSON.stringify({ ...JSON.parse(CREATE_BODY), createdBy: 'u-hacker', orgId: 'org-b' }) }),
    );
    expect(res.status).toBe(201);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body.status).toBe('created');
    expect(body.createdBy).toBe('u-1234');
    expect(body.createdAt).toBe('2026-12-04T09:30:00.000Z');
    expect(body.dueAt).toBe('2026-12-05T01:00:00.000Z');
    expect((created[0] as { orgId: string }).orgId).toBe(ORG);
    expect((created[0] as { createdBy: string }).createdBy).toBe('u-1234');
  });

  it('缺 task:write → 403；缺令牌 → 401；未绑组织 → 400', async () => {
    const readOnly = makeController({ scopes: ['task:read'] });
    expect((await readOnly.controller.handleHttp(req({ method: 'POST', body: CREATE_BODY }))).status).toBe(403);

    const anon = makeController();
    expect((await anon.controller.handleHttp(req({ method: 'POST', body: CREATE_BODY, headers: {} }))).status).toBe(401);

    const noOrg = makeController({ orgId: null });
    const res = await noOrg.controller.handleHttp(req({ method: 'POST', body: CREATE_BODY }));
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.details.field).toBe('orgId');
  });

  it('body 非法 → 400 + field；库错 → 503 不回显 SQL', async () => {
    const { controller } = makeController();
    const bad = await controller.handleHttp(req({ method: 'POST', body: JSON.stringify({ title: '' }) }));
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body).error.details.field).toBe('title');

    const broken = makeController({
      onCreate: () => {
        throw new Error('insert into task … duplicate key');
      },
    });
    const res = await broken.controller.handleHttp(req({ method: 'POST', body: CREATE_BODY }));
    expect(res.status).toBe(503);
    expect(res.body).not.toContain('insert into');
  });
});

describe('TaskController · get / list', () => {
  it('单条 200；不存在 404；跨 org 403', async () => {
    expect((await makeController().controller.handleHttp(req({ path: '/v1/tasks/tsk_01J9' }))).status).toBe(200);

    const missing = makeController({ one: null });
    const res = await missing.controller.handleHttp(req({ path: '/v1/tasks/tsk_x' }));
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body).error.code).toBe('TASK_NOT_FOUND');

    const cross = makeController({ one: task({ orgId: 'org-b' }) });
    const res2 = await cross.controller.handleHttp(req({ path: '/v1/tasks/tsk_01J9' }));
    expect(res2.status).toBe(403);
    expect(JSON.parse(res2.body).error.code).toBe('ORG_MISMATCH');
  });

  it('列表：status 下推仓储；assigneeId/dueBefore 在这里过滤（dueAt=null 不被 dueBefore 命中）', async () => {
    const tasks = [
      task({ taskId: 'tsk_1', assigneeId: 'agt_1', dueAt: '2026-12-05T00:00:00.000Z' }),
      task({ taskId: 'tsk_2', assigneeId: 'agt_2', dueAt: '2026-12-05T00:00:00.000Z' }),
      task({ taskId: 'tsk_3', assigneeId: 'agt_1', dueAt: null }),
    ];
    const { controller, calls } = makeController({ tasks });
    const res = await controller.handleHttp(
      req({ path: '/v1/tasks?status=created&assigneeId=agt_1&dueBefore=2026-12-06T00:00:00.000Z' }),
    );
    expect(res.status).toBe(200);
    expect((JSON.parse(res.body) as { items: Array<{ taskId: string }> }).items.map((item) => item.taskId)).toEqual(['tsk_1']);
    expect(calls).toContain(`list:${ORG}:created`);
  });

  it('分页：DESC 序两页不跳不重', async () => {
    const tasks = ['a', 'b', 'c'].map((name, index) =>
      task({
        taskId: `tsk_${name}`,
        createdAt: new Date(Date.parse('2026-12-04T09:00:00.000Z') + index * 60_000).toString(),
      }),
    );
    // 仓储是 DESC，喂进来的顺序也按 DESC
    const desc = [...tasks].reverse();
    const { controller } = makeController({ tasks: desc });
    const first = JSON.parse((await controller.handleHttp(req({ path: '/v1/tasks?limit=2' }))).body) as {
      items: Array<{ taskId: string }>;
      nextCursor: string;
      hasMore: boolean;
    };
    expect(first.items.map((item) => item.taskId)).toEqual(['tsk_c', 'tsk_b']);
    const second = JSON.parse(
      (await controller.handleHttp(req({ path: `/v1/tasks?limit=2&cursor=${encodeURIComponent(first.nextCursor)}` }))).body,
    ) as { items: Array<{ taskId: string }>; hasMore: boolean };
    expect(second.items.map((item) => item.taskId)).toEqual(['tsk_a']);
    expect(second.hasMore).toBe(false);
  });

  it('坏 cursor → 400；未绑组织 → 400；别的 method → 404', async () => {
    const { controller } = makeController();
    expect((await controller.handleHttp(req({ path: '/v1/tasks?cursor=!!!' }))).status).toBe(400);
    const noOrg = makeController({ orgId: null });
    expect((await noOrg.controller.handleHttp(req())).status).toBe(400);
    expect((await controller.handleHttp(req({ method: 'DELETE' }))).status).toBe(404);
  });
});

describe('TaskController · transition', () => {
  it('created → in_progress → done；回 from/to + updatedAt', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(
      req({ method: 'POST', path: '/v1/tasks/tsk_01J9/status', body: JSON.stringify({ to: 'in_progress' }) }),
    );
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      taskId: 'tsk_01J9',
      from: 'created',
      to: 'in_progress',
      updatedAt: NOW.toISOString(),
    });
  });

  it('跳级 created → done → 409 TASK_STATE_CONFLICT + details.from/to（不打库）', async () => {
    const { controller, calls } = makeController();
    const res = await controller.handleHttp(
      req({ method: 'POST', path: '/v1/tasks/tsk_01J9/status', body: JSON.stringify({ to: 'done' }) }),
    );
    expect(res.status).toBe(409);
    const parsed = JSON.parse(res.body) as { error: { code: string; details: { from: string; to: string } } };
    expect(parsed.error.code).toBe('TASK_STATE_CONFLICT');
    expect(parsed.error.details).toEqual({ from: 'created', to: 'done' });
    expect(calls.filter((c) => c.startsWith('transition:'))).toHaveLength(0);
  });

  it('done 是终态：done → in_progress 也 409', async () => {
    const { controller } = makeController({ one: task({ status: 'done' }) });
    const res = await controller.handleHttp(
      req({ method: 'POST', path: '/v1/tasks/tsk_01J9/status', body: JSON.stringify({ to: 'in_progress' }) }),
    );
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).error.details).toEqual({ from: 'done', to: 'in_progress' });
  });

  it('in_progress → done 放行', async () => {
    const { controller } = makeController({ one: task({ status: 'in_progress' }) });
    const res = await controller.handleHttp(
      req({ method: 'POST', path: '/v1/tasks/tsk_01J9/status', body: JSON.stringify({ to: 'done' }) }),
    );
    expect(res.status).toBe(200);
    expect((JSON.parse(res.body) as { to: string }).to).toBe('done');
  });

  it('不存在 404；跨 org 403；缺 scope 403；body 非法 400', async () => {
    const missing = makeController({ one: null });
    expect(
      (await missing.controller.handleHttp(req({ method: 'POST', path: '/v1/tasks/tsk_x/status', body: JSON.stringify({ to: 'in_progress' }) }))).status,
    ).toBe(404);

    const cross = makeController({ one: task({ orgId: 'org-b' }) });
    expect(
      (await cross.controller.handleHttp(req({ method: 'POST', path: '/v1/tasks/tsk_01J9/status', body: JSON.stringify({ to: 'in_progress' }) }))).status,
    ).toBe(403);

    const readOnly = makeController({ scopes: ['task:read'] });
    expect(
      (await readOnly.controller.handleHttp(req({ method: 'POST', path: '/v1/tasks/tsk_01J9/status', body: JSON.stringify({ to: 'in_progress' }) }))).status,
    ).toBe(403);

    const badBody = makeController();
    const res = await badBody.controller.handleHttp(
      req({ method: 'POST', path: '/v1/tasks/tsk_01J9/status', body: JSON.stringify({ to: 'nope' }) }),
    );
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.details.field).toBe('to');
  });

  it('仓储并发冲突 → 409 CONFLICT（不是 500）', async () => {
    const { controller } = makeController({
      onTransition: () => {
        throw new Error('task.transition 并发冲突：tsk_01J9 状态已被改写');
      },
    });
    const res = await controller.handleHttp(
      req({ method: 'POST', path: '/v1/tasks/tsk_01J9/status', body: JSON.stringify({ to: 'in_progress' }) }),
    );
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).error.code).toBe('CONFLICT');
  });
});

describe('createTaskNodeHandler（真 HTTP 一把）', () => {
  it('POST 建 → GET 单条 → POST status', async () => {
    const { controller } = makeController();
    const server = createServer(createTaskNodeHandler(controller));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${String(port)}`;
    try {
      const created = await fetch(`${base}/v1/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
        body: CREATE_BODY,
      });
      expect(created.status).toBe(201);

      const got = await fetch(`${base}/v1/tasks/tsk_new`, { headers: { authorization: `Bearer ${TOKEN}` } });
      expect(got.status).toBe(200);

      const moved = await fetch(`${base}/v1/tasks/tsk_new/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ to: 'in_progress' }),
      });
      expect(moved.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
