/**
 * B29-I24 · org 模块第一块地基：任务表仓储（v2 §4.4）。
 *
 * 模型：{ task_id, org_id, title, goal, acceptance, assignee_type(human|agent),
 *        assignee_id, status(created|in_progress|done), due_at, created_by, created_at }
 * 三态只顺向：created → in_progress → done；无 parent_task_id、无 rejected 回流、无五态。
 *
 * 边界：本轮只做 PG 读写 + 状态机守卫 + 并发条件更新；任务端点（I25）、task 工具（I38）、
 * 到期扫描 ticker（I36）均建在本仓储之上，本轮不接线、不提前加幂等列。
 */

import { generateUlid } from '@dsh/shared';
import { toIso, toIsoOrNull } from '../common/time.js';
import type { PgPoolLike } from '../session/session-binding.js';

/** 任务三态取值。 */
export const TASK_STATUSES = ['created', 'in_progress', 'done'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** 任务承接方类型。 */
export const TASK_ASSIGNEE_TYPES = ['human', 'agent'] as const;
export type TaskAssigneeType = (typeof TASK_ASSIGNEE_TYPES)[number];

/** 允许的状态迁移：created → in_progress → done；done 为终态，无出边，不允许回流/直跳。 */
const ALLOWED_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  created: ['in_progress'],
  in_progress: ['done'],
  done: [],
};

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value);
}

export function isTaskAssigneeType(value: unknown): value is TaskAssigneeType {
  return typeof value === 'string' && (TASK_ASSIGNEE_TYPES as readonly string[]).includes(value);
}

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export interface Task {
  taskId: string;
  orgId: string;
  title: string;
  goal: string;
  acceptance: string;
  assigneeType: TaskAssigneeType;
  assigneeId: string;
  status: TaskStatus;
  /** 到期时刻 ISO 字符串；未设到期为 null。 */
  dueAt: string | null;
  createdBy: string;
  createdAt: string;
}

export interface TaskCreateInput {
  orgId: string;
  title: string;
  goal?: string;
  acceptance?: string;
  assigneeType: TaskAssigneeType;
  assigneeId: string;
  createdBy: string;
  dueAt?: Date | null;
}

/**
 * DDL 唯一权威为 migrations/003_task.sql；本常量与其逐字一致，
 * 测试读 .sql 与常量比对形成防漂移闸门（对齐 session/migrations「代码里有 DDL 常量」惯例）。
 */
export const TASK_DDL = `-- B29-I24 · org 任务表（v2 §4.4）：三态 created → in_progress → done，只顺向；due_at 可空。
-- 代码侧 TASK_DDL 常量（../task.repository.ts）与本文件逐字一致，测试设防漂移闸门。
CREATE TABLE IF NOT EXISTS task (
  task_id       TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL CHECK (org_id <> ''),
  title         TEXT NOT NULL CHECK (title <> ''),
  goal          TEXT NOT NULL DEFAULT '',
  acceptance    TEXT NOT NULL DEFAULT '',
  assignee_type TEXT NOT NULL CHECK (assignee_type IN ('human','agent')),
  assignee_id   TEXT NOT NULL CHECK (assignee_id <> ''),
  status        TEXT NOT NULL DEFAULT 'created'
                CHECK (status IN ('created','in_progress','done')),
  due_at        TIMESTAMPTZ,
  created_by    TEXT NOT NULL CHECK (created_by <> ''),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_task_org_status ON task (org_id, status);
CREATE INDEX IF NOT EXISTS idx_task_due_at       ON task (due_at);
`;

const TASK_COLUMNS =
  'task_id, org_id, title, goal, acceptance, assignee_type, assignee_id, status, due_at, created_by, created_at';

function mapRow(row: Record<string, unknown> | undefined): Task {
  if (row === undefined) throw new Error('task 查询返回空行');
  if (!isTaskStatus(row.status)) throw new Error(`task 状态非法：${String(row.status)}`);
  if (!isTaskAssigneeType(row.assignee_type)) {
    throw new Error(`task 承接方类型非法：${String(row.assignee_type)}`);
  }
  return {
    taskId: String(row.task_id),
    orgId: String(row.org_id),
    title: String(row.title),
    goal: String(row.goal ?? ''),
    acceptance: String(row.acceptance ?? ''),
    assigneeType: row.assignee_type,
    assigneeId: String(row.assignee_id),
    status: row.status,
    dueAt: toIsoOrNull(row.due_at, 'task.due_at'),
    createdBy: String(row.created_by),
    createdAt: toIso(row.created_at, 'task.created_at'),
  };
}

/**
 * task 仓储（platform-core 独占写）。仅做 PG 读写 + 状态机/并发守卫，
 * 不承担投影、幂等去重、端点鉴权等后续职责。
 */
export class TaskRepository {
  constructor(private readonly pool: PgPoolLike) {}

  /** 新建任务；task_id = `tsk_` + ULID；status 缺省 created。 */
  async create(input: TaskCreateInput): Promise<Task> {
    if (input.orgId === '' || input.title === '' || input.assigneeId === '' || input.createdBy === '') {
      throw new Error('task.create 失败：orgId / title / assigneeId / createdBy 不能为空');
    }
    if (!isTaskAssigneeType(input.assigneeType)) {
      throw new Error(`task.create 非法 assigneeType：${String(input.assigneeType)}`);
    }
    const taskId = `tsk_${generateUlid()}`;
    const status: TaskStatus = 'created';
    const dueAt = input.dueAt == null ? null : input.dueAt.toISOString();
    const sql = `
      INSERT INTO task (task_id, org_id, title, goal, acceptance, assignee_type, assignee_id, status, due_at, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING ${TASK_COLUMNS}`;
    const { rows } = await this.pool.query(sql, [
      taskId,
      input.orgId,
      input.title,
      input.goal ?? '',
      input.acceptance ?? '',
      input.assigneeType,
      input.assigneeId,
      status,
      dueAt,
      input.createdBy,
    ]);
    return mapRow(rows[0]);
  }

  async get(taskId: string): Promise<Task | null> {
    const { rows } = await this.pool.query(
      `SELECT ${TASK_COLUMNS} FROM task WHERE task_id = $1`,
      [taskId],
    );
    return rows.length === 0 ? null : mapRow(rows[0]);
  }

  /** 按组织列出；可叠加状态过滤。按 created_at 倒序，同刻用 task_id 兜底保证稳定排序。 */
  async list(orgId: string, opts?: { status?: TaskStatus }): Promise<Task[]> {
    const status = opts?.status;
    const where = status === undefined ? 'WHERE org_id = $1' : 'WHERE org_id = $1 AND status = $2';
    const params = status === undefined ? [orgId] : [orgId, status];
    const { rows } = await this.pool.query(
      `SELECT ${TASK_COLUMNS} FROM task ${where} ORDER BY created_at DESC, task_id DESC`,
      params,
    );
    return rows.map((row) => mapRow(row));
  }

  /**
   * 状态机守卫迁移：非法迁移抛错；条件 UPDATE（WHERE task_id=$1 AND status=当前态）防并发覆盖，
   * 命中 0 行视为并发冲突抛错。
   */
  async transition(taskId: string, to: TaskStatus): Promise<Task> {
    const current = await this.get(taskId);
    if (current === null) {
      throw new Error(`task.transition 失败：任务不存在 ${taskId}`);
    }
    if (!canTransition(current.status, to)) {
      throw new Error(`task.transition 非法迁移：${current.status} → ${to}`);
    }
    const { rows } = await this.pool.query(
      `UPDATE task
         SET status = $3
       WHERE task_id = $1 AND status = $2
       RETURNING ${TASK_COLUMNS}`,
      [taskId, current.status, to],
    );
    if (rows.length === 0) {
      throw new Error(`task.transition 并发冲突：${taskId} 状态已被改写`);
    }
    return mapRow(rows[0]);
  }

  /** 挑出未完成（status <> 'done'）且已到期（due_at <= now）的任务，按 due_at 升序（I36 ticker 直调）。 */
  async listDue(orgId: string, now: Date = new Date()): Promise<Task[]> {
    const { rows } = await this.pool.query(
      `SELECT ${TASK_COLUMNS} FROM task
        WHERE org_id = $1
          AND status <> 'done'
          AND due_at IS NOT NULL
          AND due_at <= $2
        ORDER BY due_at ASC, task_id ASC`,
      [orgId, now.toISOString()],
    );
    return rows.map((row) => mapRow(row));
  }
}
