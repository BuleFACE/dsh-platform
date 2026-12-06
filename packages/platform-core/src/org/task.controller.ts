/**
 * B29-I25 · 任务四端点（契约 §3.2-B3）：
 *   `POST /v1/tasks` / `GET /v1/tasks` / `GET /v1/tasks/:taskId` / `POST /v1/tasks/:id/status`
 *
 * 契约逐字要点：
 *   - 建任务：`201 {taskId, orgId, status:"created", createdBy, createdAt, …同请求字段}`；
 *     **`createdBy` 取自令牌主体，不取 body**（body 里给 `createdBy` 一律忽略）。
 *   - 列表：`?status=created|in_progress|done&assigneeId=&dueBefore=` → §1.5 分页
 *     （`dueBefore` 是**开区间上界**：`dueAt < dueBefore`；`dueAt=null` 的任务**不受 dueBefore 过滤**）。
 *   - 状态迁移：`POST /v1/tasks/:id/status {to, note}` → `200 {taskId, from, to, updatedAt}`；
 *     **只顺向 created → in_progress → done**，跳级/回退/`done` 再迁 → `409 TASK_STATE_CONFLICT{details.from/to}`。
 *   - 时间一律毫秒 ISO（§7.1）。
 *
 * 一处必须记账的缺口（见回执 §五-1）：
 *   `task` 表**没有 `updated_at` 列**（I24 的 DDL 只有 `created_at`）。契约要求状态接口回 `updatedAt`，
 *   本条只能回**响应时刻**（`options.now()`），并在回执里写明它是"提交成功的那一刻"而不是落库列值。
 *   要真值必须给 `task` 加 `updated_at`（DDL 属 B30，且 B29 内不动 `migrations/`）。
 *
 * 与 Nest 的关系：与 I21/I23/I37/I40 同款（框架无关 `handleHttp` + `http.createServer` 薄壳）。
 * 鉴权同样是端口 + 演示期静态令牌（fail-closed）；平台令牌校验是 I14/I15 的活。
 */

import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  type Task,
  type TaskAssigneeType,
  type TaskRepository,
  type TaskStatus,
  canTransition,
  isTaskAssigneeType,
  isTaskStatus,
} from './task.repository.js';

export const TASKS_PATH = '/v1/tasks';
export const TASK_MAX_BODY_BYTES = 64 * 1024;
export const TASK_MAX_LIMIT = 200;
export const TASK_DEFAULT_LIMIT = 50;

/* ───────────────────────────── 鉴权端口 ───────────────────────────── */

export interface TaskSubject {
  uid: string;
  orgId?: string;
  scopes: string[];
  typ: 'user' | 'service' | 'agent';
}

export type TaskAuthResult =
  | { ok: true; subject: TaskSubject }
  | { ok: false; status: 401 | 403; code: 'UNAUTHORIZED' | 'TOKEN_SCOPE_MISMATCH'; message: string };

export interface TaskAuthPort {
  authorize(headers: Record<string, string | undefined>): TaskAuthResult;
}

function headerValue(headers: Record<string, string | undefined>, name: string): string | undefined {
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function bearerOf(headers: Record<string, string | undefined>): string | undefined {
  const auth = headerValue(headers, 'authorization');
  if (auth === undefined || auth.trim() === '') return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match === null ? undefined : (match[1] ?? '').trim();
}

/** 演示期实现（fail-closed）。 */
export function staticTaskTokenAuth(options: { token: string | undefined; subject: TaskSubject }): TaskAuthPort {
  const want = typeof options.token === 'string' ? options.token.trim() : '';
  return {
    authorize(headers) {
      if (want === '') return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
      const provided = bearerOf(headers);
      if (provided === undefined || provided === '' || provided.length !== want.length) {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
      }
      if (!timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(want, 'utf8'))) {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
      }
      return { ok: true, subject: options.subject };
    },
  };
}

/* ───────────────────────────── HTTP 形状 ───────────────────────────── */

export interface TaskHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

export interface TaskHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface TaskControllerOptions {
  auth: TaskAuthPort;
  repository: Pick<TaskRepository, 'create' | 'get' | 'list' | 'transition'>;
  maxBodyBytes?: number;
  now?: () => Date;
  onError?: (error: Error, context: { phase: 'auth' | 'create' | 'list' | 'get' | 'transition' }) => void;
}

function jsonResponse(status: number, payload: unknown): TaskHttpResponse {
  return { status, headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(payload) };
}

/** 契约 §1.3 错误信封。 */
export function taskError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): TaskHttpResponse {
  return jsonResponse(status, { error: { code, message, ...(details === undefined ? {} : { details }) } });
}

/** 时间归一（§7.1）：仓储给 `Date.toString()`（`dueAt`/`createdAt`），出参必须是毫秒 ISO。 */
export function toIso(value: string | Date | null | undefined, field: string): string {
  if (value === null || value === undefined || value === '') {
    throw new Error(`task：${field} 为空，无法归一成 ISO`);
  }
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) throw new Error(`task：${field} 不是合法时刻（${String(value)}）`);
  return new Date(ms).toISOString();
}

/* ───────────────────────────── 路由 ───────────────────────────── */

export type TaskRoute = { kind: 'collection' } | { kind: 'item'; taskId: string } | { kind: 'status'; taskId: string };

export function matchTaskRoute(path: string): TaskRoute | null {
  const clean = (path.split('?')[0] ?? '').replace(/\/+$/, '');
  if (clean === TASKS_PATH) return { kind: 'collection' };
  if (!clean.startsWith(`${TASKS_PATH}/`)) return null;
  const segments = clean.slice(TASKS_PATH.length + 1).split('/');
  if (segments.length === 1 && segments[0] !== '') return { kind: 'item', taskId: decodeURIComponent(segments[0] ?? '') };
  if (segments.length === 2 && segments[0] !== '' && segments[1] === 'status') {
    return { kind: 'status', taskId: decodeURIComponent(segments[0] ?? '') };
  }
  return null;
}

/* ───────────────────────────── 出参 ───────────────────────────── */

export interface TaskView {
  taskId: string;
  orgId: string;
  title: string;
  goal: string;
  acceptance: string;
  assigneeType: TaskAssigneeType;
  assigneeId: string;
  status: TaskStatus;
  dueAt: string | null;
  createdBy: string;
  createdAt: string;
}

export function toTaskView(task: Task): TaskView {
  return {
    taskId: task.taskId,
    orgId: task.orgId,
    title: task.title,
    goal: task.goal,
    acceptance: task.acceptance,
    assigneeType: task.assigneeType,
    assigneeId: task.assigneeId,
    status: task.status,
    dueAt: task.dueAt === null ? null : toIso(task.dueAt, 'dueAt'),
    createdBy: task.createdBy,
    createdAt: toIso(task.createdAt, 'createdAt'),
  };
}

/* ───────────────────────────── body / query ───────────────────────────── */

export interface TaskCreateBody {
  title: string;
  goal: string;
  acceptance: string;
  assigneeType: TaskAssigneeType;
  assigneeId: string;
  dueAt: Date | null;
}

export type TaskBodyParse = { ok: true; body: TaskCreateBody } | { ok: false; field: string; message: string };

/** 只接受 ISO 毫秒 `Z`（§7.1）；也容忍带偏移的 ISO（`+08:00`），但**不接受** `Date.toString()` 那种本地格式。 */
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

export function parseTaskCreateBody(raw: string): TaskBodyParse {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: false, field: 'body', message: 'body 不能为空' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, field: 'body', message: 'body 不是合法 JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, field: 'body', message: 'body 必须是对象' };
  }
  const obj = parsed as Record<string, unknown>;

  const title = obj.title;
  if (typeof title !== 'string' || title.trim() === '') return { ok: false, field: 'title', message: 'title 必填且不能为空' };
  if (title.trim().length > 200) return { ok: false, field: 'title', message: 'title 最多 200 字' };

  const goal = obj.goal ?? '';
  if (typeof goal !== 'string') return { ok: false, field: 'goal', message: 'goal 必须是字符串' };
  const acceptance = obj.acceptance ?? '';
  if (typeof acceptance !== 'string') return { ok: false, field: 'acceptance', message: 'acceptance 必须是字符串' };

  const assigneeType = obj.assigneeType;
  if (!isTaskAssigneeType(assigneeType)) {
    return { ok: false, field: 'assigneeType', message: 'assigneeType 只能是 human / agent' };
  }
  const assigneeId = obj.assigneeId;
  if (typeof assigneeId !== 'string' || assigneeId.trim() === '') {
    return { ok: false, field: 'assigneeId', message: 'assigneeId 不能为空' };
  }
  // 承接方 id 要拼进 subject/事件里，点号与空白一律不收（与 I21/I23 同口径）
  if (/[\s.]/.test(assigneeId)) {
    return { ok: false, field: 'assigneeId', message: 'assigneeId 不能含空白或点号' };
  }

  const dueAtRaw = obj.dueAt;
  let dueAt: Date | null = null;
  if (dueAtRaw !== undefined && dueAtRaw !== null) {
    if (typeof dueAtRaw !== 'string' || !ISO_PATTERN.test(dueAtRaw)) {
      return { ok: false, field: 'dueAt', message: 'dueAt 必须是 ISO 毫秒时间（或 null）' };
    }
    const date = new Date(dueAtRaw);
    if (!Number.isFinite(date.getTime())) return { ok: false, field: 'dueAt', message: 'dueAt 不是合法时刻' };
    dueAt = date;
  }

  return {
    ok: true,
    body: { title: title.trim(), goal, acceptance, assigneeType, assigneeId: assigneeId.trim(), dueAt },
  };
}

export interface TaskListQuery {
  status?: TaskStatus;
  assigneeId?: string;
  dueBefore: string | null;
  limit: number;
  cursor: string | null;
}

export type TaskQueryParse = { ok: true; query: TaskListQuery } | { ok: false; code: string; message: string };

export function parseTaskListQuery(rawQuery: string | undefined): TaskQueryParse {
  const params = new URLSearchParams(rawQuery ?? '');

  const statusRaw = (params.get('status') ?? '').trim();
  let status: TaskStatus | undefined;
  if (statusRaw !== '') {
    if (!isTaskStatus(statusRaw)) return { ok: false, code: 'INVALID_ARGUMENT', message: 'status 只能是 created / in_progress / done' };
    status = statusRaw;
  }

  const assigneeId = (params.get('assigneeId') ?? '').trim();
  const dueBeforeRaw = (params.get('dueBefore') ?? '').trim();
  let dueBefore: string | null = null;
  if (dueBeforeRaw !== '') {
    if (!ISO_PATTERN.test(dueBeforeRaw)) return { ok: false, code: 'INVALID_ARGUMENT', message: 'dueBefore 必须是 ISO 毫秒时间' };
    const date = new Date(dueBeforeRaw);
    if (!Number.isFinite(date.getTime())) return { ok: false, code: 'INVALID_ARGUMENT', message: 'dueBefore 不是合法时刻' };
    dueBefore = new Date(date.getTime()).toISOString();
  }

  const limitRaw = params.get('limit');
  let limit = TASK_DEFAULT_LIMIT;
  if (limitRaw !== null && limitRaw.trim() !== '') {
    const parsedLimit = Number(limitRaw);
    if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
      return { ok: false, code: 'INVALID_LIMIT', message: 'limit 必须是正整数' };
    }
    limit = Math.min(parsedLimit, TASK_MAX_LIMIT);
  }

  const cursorRaw = params.get('cursor');
  return {
    ok: true,
    query: {
      ...(status === undefined ? {} : { status }),
      ...(assigneeId === '' ? {} : { assigneeId }),
      dueBefore,
      limit,
      cursor: cursorRaw === null || cursorRaw.trim() === '' ? null : cursorRaw.trim(),
    },
  };
}

export interface TaskStatusBody {
  to: TaskStatus;
  note: string;
}

export type TaskStatusParse = { ok: true; body: TaskStatusBody } | { ok: false; field: string; message: string };

export function parseTaskStatusBody(raw: string): TaskStatusParse {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: false, field: 'body', message: 'body 不能为空（要 {"to": …}）' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, field: 'body', message: 'body 不是合法 JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, field: 'body', message: 'body 必须是对象' };
  }
  const obj = parsed as Record<string, unknown>;
  if (!isTaskStatus(obj.to)) {
    return { ok: false, field: 'to', message: 'to 只能是 created / in_progress / done' };
  }
  if (typeof obj.to !== 'string') return { ok: false, field: 'to', message: 'to 必须是字符串' };
  const note = obj.note ?? '';
  if (typeof note !== 'string') return { ok: false, field: 'note', message: 'note 必须是字符串' };
  return { ok: true, body: { to: obj.to, note } };
}

/* ───────────────────────────── cursor ───────────────────────────── */

/** 仓储 `list` 的顺序是 `created_at DESC, task_id DESC`，cursor 必须同序。 */
export function encodeTaskCursor(task: Task): string {
  return Buffer.from(`${toIso(task.createdAt, 'createdAt')}\u001f${task.taskId}`, 'utf8').toString('base64url');
}

export function decodeTaskCursor(cursor: string): { createdAt: string; taskId: string } | null {
  try {
    const text = Buffer.from(cursor, 'base64url').toString('utf8');
    const index = text.indexOf('\u001f');
    if (index <= 0) return null;
    const createdAt = text.slice(0, index);
    const taskId = text.slice(index + 1);
    if (taskId === '' || !Number.isFinite(new Date(createdAt).getTime())) return null;
    return { createdAt, taskId };
  } catch {
    return null;
  }
}

/** DESC 序比较：`a` 是否排在 `b` 之后（严格）。 */
function isAfterDesc(
  a: { createdAt: string; taskId: string },
  b: { createdAt: string; taskId: string },
): boolean {
  const left = new Date(a.createdAt).getTime();
  const right = new Date(b.createdAt).getTime();
  if (left !== right) return left < right;
  return a.taskId < b.taskId;
}

/* ───────────────────────────── 控制器 ───────────────────────────── */

export class TaskController {
  readonly maxBodyBytes: number;
  private readonly now: () => Date;

  constructor(private readonly options: TaskControllerOptions) {
    this.maxBodyBytes = options.maxBodyBytes ?? TASK_MAX_BODY_BYTES;
    this.now = options.now ?? (() => new Date());
  }

  async handleHttp(request: TaskHttpRequest): Promise<TaskHttpResponse> {
    const method = (request.method ?? 'GET').toUpperCase();
    const route = matchTaskRoute(request.path);
    if (route === null) return taskError(404, 'NOT_FOUND', '路由不存在');

    const auth = this.options.auth.authorize(request.headers);
    if (!auth.ok) {
      this.notify(new Error(`task 鉴权失败：${auth.code}`), { phase: 'auth' });
      return taskError(auth.status, auth.code, auth.message);
    }
    const subject = auth.subject;

    if (route.kind === 'collection' && method === 'POST') return this.handleCreate(request, subject);
    if (route.kind === 'collection' && method === 'GET') return this.handleList(request, subject);
    if (route.kind === 'item' && method === 'GET') return this.handleGet(route.taskId, subject);
    if (route.kind === 'status' && method === 'POST') return this.handleTransition(route.taskId, request, subject);

    // 契约 §5 无 405：与 I21/I23/I37 口径一致按 NOT_FOUND 回
    return taskError(404, 'NOT_FOUND', `不支持 ${method} ${request.path.split('?')[0] ?? ''}`);
  }

  private async handleCreate(request: TaskHttpRequest, subject: TaskSubject): Promise<TaskHttpResponse> {
    if (!hasScope(subject, 'task:write')) {
      return taskError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 task:write');
    }
    const raw = request.body ?? '';
    if (Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes) {
      return taskError(400, 'INVALID_ARGUMENT', `body 超过上限 ${this.maxBodyBytes} 字节`, { field: 'body' });
    }
    const parsed = parseTaskCreateBody(raw);
    if (!parsed.ok) return taskError(400, 'INVALID_ARGUMENT', parsed.message, { field: parsed.field });

    // 任务挂在令牌绑定的组织上：body 里不接受 orgId（接受就等于允许替别的组织建任务）
    const orgId = subject.orgId;
    if (orgId === undefined) {
      return taskError(400, 'INVALID_ARGUMENT', '令牌未绑定组织，无法建任务（服务主体请用带 org 的令牌）', {
        field: 'orgId',
      });
    }

    try {
      const task = await this.options.repository.create({
        orgId,
        title: parsed.body.title,
        goal: parsed.body.goal,
        acceptance: parsed.body.acceptance,
        assigneeType: parsed.body.assigneeType,
        assigneeId: parsed.body.assigneeId,
        // createdBy 只认令牌主体（body 里给了也忽略）
        createdBy: subject.uid,
        dueAt: parsed.body.dueAt,
      });
      return jsonResponse(201, toTaskView(task));
    } catch (error) {
      this.notify(asError(error), { phase: 'create' });
      return taskError(503, 'UPSTREAM_UNAVAILABLE', '任务创建失败，稍后重试');
    }
  }

  private async handleGet(taskId: string, subject: TaskSubject): Promise<TaskHttpResponse> {
    if (!hasScope(subject, 'task:read')) {
      return taskError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 task:read');
    }
    try {
      const task = await this.options.repository.get(taskId);
      if (task === null) return taskError(404, 'TASK_NOT_FOUND', `任务不存在（${taskId}）`);
      // 跨 org：403 不 404（不泄露任务存在性，与 I21 口径一致）
      if (subject.orgId !== undefined && task.orgId !== subject.orgId) {
        return taskError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId: task.orgId });
      }
      return jsonResponse(200, toTaskView(task));
    } catch (error) {
      this.notify(asError(error), { phase: 'get' });
      return taskError(503, 'UPSTREAM_UNAVAILABLE', '任务读取失败，稍后重试');
    }
  }

  private async handleList(request: TaskHttpRequest, subject: TaskSubject): Promise<TaskHttpResponse> {
    if (!hasScope(subject, 'task:read')) {
      return taskError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 task:read');
    }
    const rawQuery = request.path.includes('?') ? request.path.slice(request.path.indexOf('?') + 1) : '';
    const parsed = parseTaskListQuery(rawQuery);
    if (!parsed.ok) return taskError(400, parsed.code, parsed.message);
    const query = parsed.query;

    const orgId = subject.orgId;
    if (orgId === undefined) {
      return taskError(400, 'INVALID_ARGUMENT', '令牌未绑定组织，无法列任务', { field: 'orgId' });
    }

    try {
      /**
       * 仓储 `list` 只支持 `status` 过滤；`assigneeId` / `dueBefore` / 分页只能在这里做。
       * 顺序必须与仓储一致（`created_at DESC, task_id DESC`），否则 cursor 会跳/重。
       */
      const rows = await this.options.repository.list(orgId, query.status === undefined ? {} : { status: query.status });
      const filtered = rows.filter((task) => {
        if (query.assigneeId !== undefined && task.assigneeId !== query.assigneeId) return false;
        if (query.dueBefore !== null) {
          // 开区间上界；`dueAt=null`（无截止）不算"到期前"，不被这条过滤命中
          if (task.dueAt === null) return false;
          return new Date(task.dueAt).getTime() < new Date(query.dueBefore).getTime();
        }
        return true;
      });

      let start = 0;
      if (query.cursor !== null) {
        const decoded = decodeTaskCursor(query.cursor);
        if (decoded === null) return taskError(400, 'INVALID_ARGUMENT', 'cursor 不合法');
        const index = filtered.findIndex(
          (task) => task.taskId === decoded.taskId && toIso(task.createdAt, 'createdAt') === decoded.createdAt,
        );
        start =
          index >= 0
            ? index + 1
            : filtered.filter((task) => !isAfterDesc({ createdAt: toIso(task.createdAt, 'createdAt'), taskId: task.taskId }, decoded))
                .length;
      }

      const page = filtered.slice(start, start + query.limit);
      const hasMore = start + page.length < filtered.length;
      return jsonResponse(200, {
        items: page.map((task) => toTaskView(task)),
        nextCursor: hasMore && page.length > 0 ? encodeTaskCursor(page[page.length - 1] as Task) : null,
        hasMore,
      });
    } catch (error) {
      this.notify(asError(error), { phase: 'list' });
      return taskError(503, 'UPSTREAM_UNAVAILABLE', '任务列表读取失败，稍后重试');
    }
  }

  private async handleTransition(
    taskId: string,
    request: TaskHttpRequest,
    subject: TaskSubject,
  ): Promise<TaskHttpResponse> {
    if (!hasScope(subject, 'task:write')) {
      return taskError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 task:write');
    }
    const raw = request.body ?? '';
    if (Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes) {
      return taskError(400, 'INVALID_ARGUMENT', `body 超过上限 ${this.maxBodyBytes} 字节`, { field: 'body' });
    }
    const parsed = parseTaskStatusBody(raw);
    if (!parsed.ok) return taskError(400, 'INVALID_ARGUMENT', parsed.message, { field: parsed.field });

    let current: Task | null;
    try {
      current = await this.options.repository.get(taskId);
    } catch (error) {
      this.notify(asError(error), { phase: 'transition' });
      return taskError(503, 'UPSTREAM_UNAVAILABLE', '任务读取失败，稍后重试');
    }
    if (current === null) return taskError(404, 'TASK_NOT_FOUND', `任务不存在（${taskId}）`);
    if (subject.orgId !== undefined && current.orgId !== subject.orgId) {
      return taskError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId: current.orgId });
    }

    // 状态机先在本层判一次：跳级/回流/终态再迁都回 409 + details.from/to（契约 §3.2-B3）
    if (!canTransition(current.status, parsed.body.to)) {
      return taskError(409, 'TASK_STATE_CONFLICT', `不允许的状态迁移：${current.status} → ${parsed.body.to}`, {
        from: current.status,
        to: parsed.body.to,
      });
    }

    try {
      const updated = await this.options.repository.transition(taskId, parsed.body.to);
      return jsonResponse(200, {
        taskId: updated.taskId,
        from: current.status,
        to: updated.status,
        // task 表无 updated_at 列 → 这里回"提交成功的那一刻"，见文件头与回执 §五-1
        updatedAt: this.now().toISOString(),
      });
    } catch (error) {
      this.notify(asError(error), { phase: 'transition' });
      const message = asError(error).message;
      if (/非法迁移/.test(message)) {
        return taskError(409, 'TASK_STATE_CONFLICT', '状态已被改写，请重新读取', {
          from: current.status,
          to: parsed.body.to,
        });
      }
      if (/并发冲突/.test(message)) {
        return taskError(409, 'CONFLICT', '任务状态已被他人改写，请重新读取', { taskId });
      }
      if (/不存在/.test(message)) return taskError(404, 'TASK_NOT_FOUND', `任务不存在（${taskId}）`);
      return taskError(503, 'UPSTREAM_UNAVAILABLE', '任务状态更新失败，稍后重试');
    }
  }

  private notify(error: Error, context: { phase: 'auth' | 'create' | 'list' | 'get' | 'transition' }): void {
    try {
      this.options.onError?.(error, context);
    } catch {
      // 观测自爆不拖垮响应
    }
  }
}

function hasScope(subject: TaskSubject, scope: string): boolean {
  return subject.scopes.includes(scope) || subject.scopes.includes('*');
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/* ───────────────────────────── node 薄壳 ───────────────────────────── */

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buf.length;
    if (size > limit) throw new Error('body 超限');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createTaskNodeHandler(
  controller: TaskController,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      let body = '';
      try {
        if ((req.method ?? 'GET').toUpperCase() === 'POST') {
          body = await readBody(req, controller.maxBodyBytes);
        }
      } catch {
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: { code: 'INVALID_ARGUMENT', message: 'body 读取失败或超限' } }));
        return;
      }
      const headers: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        headers[key] = Array.isArray(value) ? value[0] : value;
      }
      const response = await controller.handleHttp({
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        headers,
        body,
      });
      res.statusCode = response.status;
      for (const [key, value] of Object.entries(response.headers)) res.setHeader(key, value);
      res.end(response.body);
    })();
  };
}
