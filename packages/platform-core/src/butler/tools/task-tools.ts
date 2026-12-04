/**
 * B29-I38 · 管家工具 MCP：`task.create` / `task.update` / `task.get`。
 *
 * 定位（评审 BL-2）：管家要「拆任务、派给人、改期」就必须有工具面。工具由 platform-core 自带 `/mcp`
 * 端点提供（I40 挂 HTTP 传输），本条只交付**工具本体**——定义（JSON Schema）与执行，不碰传输、不碰鉴权。
 *
 * 三条硬口径：
 *   1. **组织边界来自调用上下文，不来自模型入参**。工具参数里没有 `orgId`：模型编不出组织，也越不了权；
 *      写库/查库的组织一律取 `ctx.orgId`（管家被唤醒时绑定的组织）。
 *   2. **工具侧按 `trigger_event_id` 幂等**。I45 会退避重试同一触发事件，模型在同一唤醒里也可能把
 *      `task.create` 调两遍；两者都不该造出两条任务。幂等键 = `triggerEventId + 工具名 + 参数摘要`，
 *      同键返回**首次结果**（附 `idempotent: true`），并在同键并发时单飞。
 *   3. **不抛错，只回 `isError`**。MCP 工具抛异常会让模型看到一条无结构的调用失败；回结构化错误码
 *      （`bad-arguments` / `task-not-found` / `invalid-transition` / `internal`）模型才有机会自我修正。
 *
 * 幂等表在**进程内存**（B29 不新建表）：单实例够用；多副本时同一 `trigger_event_id` 若落到不同副本会各建一条，
 * 已在回执里登记为待批（要真幂等得落表或走 `wake_log` 兜底）。
 */

import { createHash } from 'node:crypto';
import type { Task, TaskRepository, TaskStatus } from '../../org/task.repository.js';
import { isTaskStatus, TASK_STATUSES } from '../../org/task.repository.js';

/** 工具名（给 `tools/list` 与日志共用，避免字符串散落）。 */
export const TASK_TOOL_NAMES = ['task.create', 'task.update', 'task.get'] as const;
export type TaskToolName = (typeof TASK_TOOL_NAMES)[number];

/** 幂等记录存活时长：一次唤醒的重试不会跨小时。 */
export const TASK_TOOL_IDEMPOTENCY_TTL_MS = 60 * 60 * 1000;
/** 幂等表上限：超过就按插入顺序淘汰最旧（工具调用量级远小于此）。 */
export const TASK_TOOL_IDEMPOTENCY_MAX_ENTRIES = 5_000;

/** 工具调用上下文：由 MCP 端点（I40）按会话/唤醒信息填，模型看不到也改不了。 */
export interface TaskToolContext {
  /** 管家所属组织（写库与查询的唯一组织来源）。 */
  orgId: string;
  /** 本次唤醒的触发事件 id（幂等键的一半）。 */
  triggerEventId: string;
  /** 调用者主体（写进 `created_by`），如 `butler:org-1`。 */
  principalId: string;
  sessionId?: string;
}

/** MCP 工具内容块（只用到 text）。 */
export interface TaskToolTextContent {
  type: 'text';
  text: string;
}

export interface TaskToolResult {
  content: TaskToolTextContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface TaskToolDefinition {
  name: TaskToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type TaskToolErrorCode =
  | 'bad-arguments'
  | 'task-not-found'
  | 'invalid-transition'
  | 'internal';

interface CachedResult {
  at: number;
  result: TaskToolResult;
}

export interface TaskToolsOptions {
  idempotencyTtlMs?: number;
  idempotencyMaxEntries?: number;
  now?: () => number;
}

const DEFS: TaskToolDefinition[] = [
  {
    name: 'task.create',
    description:
      '在当前组织下新建一条任务并指派给某个人或某个 agent。组织由平台注入，不要也不需要填 orgId。' +
      '同一触发事件内重复调用（含重试）不会重复建任务。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'assigneeType', 'assigneeId'],
      properties: {
        title: { type: 'string', minLength: 1, description: '任务标题，一句话说清要交付什么' },
        goal: { type: 'string', description: '目标/背景（可选）' },
        acceptance: { type: 'string', description: '验收标准（可选，建议可判定）' },
        assigneeType: { type: 'string', enum: ['human', 'agent'], description: '承接方类型' },
        assigneeId: { type: 'string', minLength: 1, description: '承接方 id（门户 uid 或 agent id）' },
        dueAt: { type: 'string', description: '到期时刻（ISO 8601，可选）' },
      },
    },
  },
  {
    name: 'task.update',
    description: `推进任务状态（只顺向：created → in_progress → done）。可选目标状态：${TASK_STATUSES.join(' / ')}。` +
      '同一触发事件内重复调用返回首次结果。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['taskId', 'status'],
      properties: {
        taskId: { type: 'string', minLength: 1, description: '任务 id（tsk_ 开头）' },
        status: { type: 'string', enum: [...TASK_STATUSES], description: '目标状态' },
      },
    },
  },
  {
    name: 'task.get',
    description: '按 id 读一条任务详情（只读，无副作用）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['taskId'],
      properties: {
        taskId: { type: 'string', minLength: 1, description: '任务 id（tsk_ 开头）' },
      },
    },
  },
];

function text(value: string): TaskToolTextContent {
  return { type: 'text', text: value };
}

function fail(code: TaskToolErrorCode, message: string, extra: Record<string, unknown> = {}): TaskToolResult {
  return {
    isError: true,
    content: [text(`${code}: ${message}`)],
    structuredContent: { ok: false, code, message, ...extra },
  };
}

function ok(payload: Record<string, unknown>, summary: string): TaskToolResult {
  return { content: [text(summary)], structuredContent: { ok: true, ...payload } };
}

function readString(args: Record<string, unknown>, key: string, options: { required?: boolean; allowEmpty?: boolean } = {}): string | undefined {
  const raw = args[key];
  if (raw === undefined || raw === null) {
    if (options.required) throw new TaskToolArgumentError(`缺少必填参数 ${key}`);
    return undefined;
  }
  if (typeof raw !== 'string') throw new TaskToolArgumentError(`参数 ${key} 必须是字符串`);
  const trimmed = raw.trim();
  if (trimmed === '' && options.allowEmpty !== true) {
    if (options.required) throw new TaskToolArgumentError(`参数 ${key} 不能为空`);
    return undefined;
  }
  return trimmed;
}

class TaskToolArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskToolArgumentError';
  }
}

function summarizeTask(task: Task): string {
  const due = task.dueAt ? `，到期 ${task.dueAt}` : '';
  return `任务 ${task.taskId}「${task.title}」状态 ${task.status}，承接方 ${task.assigneeType}:${task.assigneeId}${due}`;
}

function canonicalArgs(args: Record<string, unknown>): string {
  const keys = Object.keys(args).sort();
  return JSON.stringify(keys.map((k) => [k, args[k] ?? null]));
}

export class TaskTools {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  /** 幂等结果表（进程内）。 */
  private readonly cache = new Map<string, CachedResult>();
  /** 同键并发单飞：避免两次相同调用同时落库各建一条。 */
  private readonly inflight = new Map<string, Promise<TaskToolResult>>();

  constructor(
    private readonly tasks: TaskRepository,
    options: TaskToolsOptions = {},
  ) {
    this.ttlMs = options.idempotencyTtlMs ?? TASK_TOOL_IDEMPOTENCY_TTL_MS;
    this.maxEntries = options.idempotencyMaxEntries ?? TASK_TOOL_IDEMPOTENCY_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
  }

  /** `tools/list`：三条工具的定义（顺序稳定，便于快照比对）。 */
  definitions(): TaskToolDefinition[] {
    return DEFS.map((d) => ({ ...d, inputSchema: { ...d.inputSchema } }));
  }

  /**
   * `tools/call` 入口。`name` 不在三条之内 → `bad-arguments`（不抛错，模型能看见原因）。
   * 幂等只对**写工具**生效（`task.get` 是只读，不占幂等表，避免读缓存掩盖并发改状态）。
   */
  async call(name: string, args: Record<string, unknown> | undefined, ctx: TaskToolContext): Promise<TaskToolResult> {
    if (!TASK_TOOL_NAMES.includes(name as TaskToolName)) {
      return fail('bad-arguments', `未知工具 ${name}；可用：${TASK_TOOL_NAMES.join(' / ')}`);
    }
    if (typeof ctx?.orgId !== 'string' || ctx.orgId === '') {
      return fail('internal', '调用上下文缺少 orgId（组织边界必须由平台注入）');
    }
    const safeArgs = args ?? {};
    const toolName = name as TaskToolName;

    if (toolName === 'task.get') return this.runGet(safeArgs, ctx);

    const key = this.cacheKey(toolName, safeArgs, ctx);
    const hit = this.readCache(key);
    if (hit) return { ...hit, structuredContent: { ...hit.structuredContent, idempotent: true } };
    const pending = this.inflight.get(key);
    if (pending) {
      const result = await pending;
      return { ...result, structuredContent: { ...result.structuredContent, idempotent: true } };
    }

    const task = (async () => {
      try {
        return toolName === 'task.create'
          ? await this.runCreate(safeArgs, ctx)
          : await this.runUpdate(safeArgs, ctx);
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, task);
    const result = await task;
    // 只缓存成功结果：参数错/不存在这类错误让模型改参数重试，别把错误锁一小时
    if (result.isError !== true) this.writeCache(key, result);
    return result;
  }

  private async runCreate(args: Record<string, unknown>, ctx: TaskToolContext): Promise<TaskToolResult> {
    try {
      const title = readString(args, 'title', { required: true }) as string;
      const assigneeId = readString(args, 'assigneeId', { required: true }) as string;
      const assigneeType = readString(args, 'assigneeType', { required: true }) as string;
      if (assigneeType !== 'human' && assigneeType !== 'agent') {
        throw new TaskToolArgumentError(`assigneeType 只能是 human 或 agent，收到 ${assigneeType}`);
      }
      const goal = readString(args, 'goal');
      const acceptance = readString(args, 'acceptance');
      const dueRaw = readString(args, 'dueAt');
      let dueAt: Date | null = null;
      if (dueRaw !== undefined) {
        const parsed = new Date(dueRaw);
        if (Number.isNaN(parsed.getTime())) throw new TaskToolArgumentError(`dueAt 不是合法时刻：${dueRaw}`);
        dueAt = parsed;
      }

      const task = await this.tasks.create({
        orgId: ctx.orgId,
        title,
        ...(goal === undefined ? {} : { goal }),
        ...(acceptance === undefined ? {} : { acceptance }),
        assigneeType,
        assigneeId,
        createdBy: ctx.principalId,
        dueAt,
      });
      return ok({ task }, summarizeTask(task));
    } catch (error) {
      return this.toErrorResult(error);
    }
  }

  private async runUpdate(args: Record<string, unknown>, ctx: TaskToolContext): Promise<TaskToolResult> {
    try {
      const taskId = readString(args, 'taskId', { required: true }) as string;
      const status = readString(args, 'status', { required: true }) as string;
      if (!isTaskStatus(status)) {
        throw new TaskToolArgumentError(`status 非法：${status}；可用：${TASK_STATUSES.join(' / ')}`);
      }
      const current = await this.tasks.get(taskId);
      if (current === null || current.orgId !== ctx.orgId) {
        // 跨组织一律「不存在」：不泄露别的组织有没有这条任务
        return fail('task-not-found', `任务不存在：${taskId}`);
      }
      if (current.status === status) {
        // 幂等友好：已是目标状态就直接回成功，不报非法迁移（模型重试同一目标很常见）
        return ok({ task: current, noop: true }, `${summarizeTask(current)}（已是目标状态，无需变更）`);
      }
      const updated = await this.tasks.transition(taskId, status as TaskStatus);
      return ok({ task: updated }, summarizeTask(updated));
    } catch (error) {
      return this.toErrorResult(error, { taskId: typeof args.taskId === 'string' ? args.taskId : undefined });
    }
  }

  private async runGet(args: Record<string, unknown>, ctx: TaskToolContext): Promise<TaskToolResult> {
    try {
      const taskId = readString(args, 'taskId', { required: true }) as string;
      const task = await this.tasks.get(taskId);
      if (task === null || task.orgId !== ctx.orgId) return fail('task-not-found', `任务不存在：${taskId}`);
      return ok({ task }, summarizeTask(task));
    } catch (error) {
      return this.toErrorResult(error);
    }
  }

  private toErrorResult(error: unknown, extra: Record<string, unknown> = {}): TaskToolResult {
    if (error instanceof TaskToolArgumentError) return fail('bad-arguments', error.message, extra);
    const message = error instanceof Error ? error.message : String(error);
    // 仓储的状态机错误（非法迁移 / 并发已被别处推进）单列一类，模型看得懂就能改主意
    if (/非法状态迁移|状态迁移|transition/i.test(message)) {
      return fail('invalid-transition', message, extra);
    }
    return fail('internal', message, extra);
  }

  private cacheKey(tool: TaskToolName, args: Record<string, unknown>, ctx: TaskToolContext): string {
    const digest = createHash('sha256').update(canonicalArgs(args), 'utf8').digest('hex').slice(0, 16);
    return `${ctx.orgId}|${ctx.triggerEventId}|${tool}|${digest}`;
  }

  private readCache(key: string): TaskToolResult | undefined {
    const hit = this.cache.get(key);
    if (hit === undefined) return undefined;
    if (hit.at + this.ttlMs <= this.now()) {
      this.cache.delete(key);
      return undefined;
    }
    return hit.result;
  }

  private writeCache(key: string, result: TaskToolResult): void {
    this.cache.set(key, { at: this.now(), result });
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next();
      if (oldest.done === true) break;
      this.cache.delete(oldest.value);
    }
  }

  /** 观测：幂等表规模（健康检查/看板用）。 */
  stats(): { entries: number; inflight: number; ttlMs: number } {
    for (const [key, entry] of this.cache) {
      if (entry.at + this.ttlMs <= this.now()) this.cache.delete(key);
    }
    return { entries: this.cache.size, inflight: this.inflight.size, ttlMs: this.ttlMs };
  }

  /** 测试与运维用：清空幂等表（跨副本吊销后需要时）。 */
  resetIdempotency(): void {
    this.cache.clear();
    this.inflight.clear();
  }
}
