/**
 * B29-I39 · 管家工具 MCP：`schedule.create` / `org.members`。
 *
 * 定位（评审 BL-2）：管家工具面由 platform-core 自带 `/mcp` 端点提供（I40 挂 HTTP 传输）。I38 交付了
 * `task.*` 三条，本条补齐管家「给自己排下次唤醒」与「查本组织有谁」两件事——这是 D-2 自驱闭环的两条腿：
 * 不排程，管家醒一次就死；不知道成员，任务派不出去。
 *
 * 三条硬口径（与 I38 一致，避免工具面各写一套）：
 *   1. **组织边界来自调用上下文**：参数里没有 `orgId`，一律取 `ctx.orgId`；模型编不出组织也越不了权。
 *   2. **写工具按 `trigger_event_id` 幂等**：I45 会退避重试同一触发事件，同一唤醒里模型也可能重复排程；
 *      幂等键 = `orgId | triggerEventId | 工具名 | 参数摘要(sha256 前 16)`，同键返回首次结果并标
 *      `idempotent: true`，同键并发单飞。只缓存成功结果（参数错要能让模型改）。
 *   3. **不抛错，只回 `isError` + 结构化错误码**（`bad-arguments` / `org-not-found` / `internal`）。
 *
 * 两条口径决定（本条自决，均已登记回执）：
 *   - **`org.members` 不带 `displayName`**：`org_config.members` 的元素权威形状就是 `{uid, role}`（I20），
 *     人名是门户的用户目录（外部权威源），platform-core 库里没有。工具只回 uid/role，要人名由调用方
 *     自己拿 uid 去门户查——在这里拼一个可能过期的名字，比没有更坏。
 *   - **日程归属取 `ctx.agentId`，退化到 `ctx.principalId`**：`owner_type='agent'`。管家给自己排程，
 *     唤醒对象必须是它自己；`principalId` 可能是 `butler:<org>` 这类组织级主体，`agentId` 才是可唤醒主体。
 *
 * 幂等表在**进程内存**（B29 不新建表）：与 I38 同一条裁定——B29 单实例够用，多副本时改落表。
 */

import { createHash } from 'node:crypto';
import {
  ORG_MEMBER_ROLES,
  type OrgConfigRepository,
  type OrgMember,
  type OrgMemberRole,
} from '../../org/org-config.repository.js';
import {
  isScheduleOwnerType,
  MIN_REPEAT_SECONDS,
  type Schedule,
  type ScheduleOwnerType,
  type ScheduleRepository,
} from '../../org/schedule.repository.js';

/** 工具名（`tools/list` 与日志共用）。 */
export const ORG_TOOL_NAMES = ['schedule.create', 'org.members'] as const;
export type OrgToolName = (typeof ORG_TOOL_NAMES)[number];

/** 幂等记录存活时长：一次唤醒的重试不跨小时。 */
export const ORG_TOOL_IDEMPOTENCY_TTL_MS = 60 * 60 * 1000;
/** 幂等表上限：超限按插入顺序淘汰最旧。 */
export const ORG_TOOL_IDEMPOTENCY_MAX_ENTRIES = 5_000;
/** `payload` 序列化后的长度上限：排程 payload 是「唤醒提示」不是数据仓库。 */
export const ORG_TOOL_MAX_PAYLOAD_BYTES = 8 * 1024;

/** 工具调用上下文：由 MCP 端点（I40）按会话/唤醒信息填，模型看不到也改不了。 */
export interface OrgToolContext {
  /** 管家所属组织（查询与写库的唯一组织来源）。 */
  orgId: string;
  /** 本次唤醒的触发事件 id（幂等键的一半）。 */
  triggerEventId: string;
  /** 调用者主体，如 `butler:org-1` / `agent:agt_x`。 */
  principalId: string;
  /** 管家 agent id（`agt_` 前缀）；排程归属优先用它。 */
  agentId?: string;
  sessionId?: string;
}

export interface OrgToolTextContent {
  type: 'text';
  text: string;
}

export interface OrgToolResult {
  content: OrgToolTextContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface OrgToolDefinition {
  name: OrgToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type OrgToolErrorCode = 'bad-arguments' | 'org-not-found' | 'internal';

interface CachedResult {
  at: number;
  result: OrgToolResult;
}

export interface OrgToolsOptions {
  idempotencyTtlMs?: number;
  idempotencyMaxEntries?: number;
  now?: () => number;
}

const DEFS: OrgToolDefinition[] = [
  {
    name: 'schedule.create',
    description:
      '给自己排一次唤醒：到点后平台会发一条组织事件把你唤醒。组织与归属由平台注入，不要也不要填 orgId/owner。' +
      `重复间隔单位秒、最小 ${MIN_REPEAT_SECONDS}；不填就是「只响一次」。同一触发事件内重复调用返回首次结果。`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['fireAt'],
      properties: {
        fireAt: { type: 'string', description: '下次唤醒时刻（ISO 8601，带时区）' },
        title: { type: 'string', description: '这次唤醒要做什么，一句话（可选，便于人和日志看）' },
        repeatEverySeconds: {
          type: 'integer',
          minimum: MIN_REPEAT_SECONDS,
          description: `重复间隔秒数（可选，>= ${MIN_REPEAT_SECONDS}）；不填 = 一次性`,
        },
        payload: {
          type: 'object',
          description: '随唤醒一起带过去的内容（可选，小对象；平台会原样放进事件）',
        },
      },
    },
  },
  {
    name: 'org.members',
    description:
      '列本组织的成员（uid + 角色 owner/admin/member），用于决定任务派给谁。只读。人员姓名请拿 uid 去门户查。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        role: {
          type: 'string',
          enum: [...ORG_MEMBER_ROLES],
          description: '只看某个角色（可选）',
        },
      },
    },
  },
];

function text(value: string): OrgToolTextContent {
  return { type: 'text', text: value };
}

function fail(code: OrgToolErrorCode, message: string, extra: Record<string, unknown> = {}): OrgToolResult {
  return {
    isError: true,
    content: [text(`${code}: ${message}`)],
    structuredContent: { ok: false, code, message, ...extra },
  };
}

function ok(payload: Record<string, unknown>, summary: string): OrgToolResult {
  return { content: [text(summary)], structuredContent: { ok: true, ...payload } };
}

class OrgToolArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrgToolArgumentError';
  }
}

function readString(
  args: Record<string, unknown>,
  key: string,
  options: { required?: boolean; allowEmpty?: boolean } = {},
): string | undefined {
  const raw = args[key];
  if (raw === undefined || raw === null) {
    if (options.required) throw new OrgToolArgumentError(`缺少必填参数 ${key}`);
    return undefined;
  }
  if (typeof raw !== 'string') throw new OrgToolArgumentError(`参数 ${key} 必须是字符串`);
  const trimmed = raw.trim();
  if (trimmed === '' && options.allowEmpty !== true) {
    if (options.required) throw new OrgToolArgumentError(`参数 ${key} 不能为空`);
    return undefined;
  }
  return trimmed;
}

function readPayload(args: Record<string, unknown>): Record<string, unknown> | undefined {
  const raw = args.payload;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OrgToolArgumentError('参数 payload 必须是对象（不要传数组或字符串）');
  }
  const serialized = JSON.stringify(raw);
  if (serialized.length > ORG_TOOL_MAX_PAYLOAD_BYTES) {
    throw new OrgToolArgumentError(
      `参数 payload 过大（${serialized.length} 字节 > ${ORG_TOOL_MAX_PAYLOAD_BYTES}）`,
    );
  }
  return raw as Record<string, unknown>;
}

function readRepeat(args: Record<string, unknown>): number | null {
  const raw = args.repeatEverySeconds;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw new OrgToolArgumentError('参数 repeatEverySeconds 必须是整数（秒）');
  }
  if (raw < MIN_REPEAT_SECONDS) {
    throw new OrgToolArgumentError(
      `参数 repeatEverySeconds 不能小于 ${MIN_REPEAT_SECONDS}（收到 ${raw}）；ticker 15s 一轮，更密的排程会变成忙循环`,
    );
  }
  return raw;
}

function readRole(args: Record<string, unknown>): OrgMemberRole | undefined {
  const role = readString(args, 'role');
  if (role === undefined) return undefined;
  if (!(ORG_MEMBER_ROLES as readonly string[]).includes(role)) {
    throw new OrgToolArgumentError(`参数 role 非法：${role}；可用：${ORG_MEMBER_ROLES.join(' / ')}`);
  }
  return role as OrgMemberRole;
}

function summarizeSchedule(schedule: Schedule): string {
  const repeat =
    schedule.repeatEverySeconds === null ? '一次性' : `每 ${schedule.repeatEverySeconds} 秒重复`;
  return `已排程 ${schedule.scheduleId}「${schedule.title || '(无标题)'}」：${schedule.fireAt} 触发（${repeat}），状态 ${schedule.status}`;
}

function canonicalArgs(args: Record<string, unknown>): string {
  const keys = Object.keys(args).sort();
  return JSON.stringify(keys.map((k) => [k, args[k] ?? null]));
}

export class OrgTools {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, CachedResult>();
  private readonly inflight = new Map<string, Promise<OrgToolResult>>();

  constructor(
    private readonly schedules: ScheduleRepository,
    private readonly orgs: OrgConfigRepository,
    options: OrgToolsOptions = {},
  ) {
    this.ttlMs = options.idempotencyTtlMs ?? ORG_TOOL_IDEMPOTENCY_TTL_MS;
    this.maxEntries = options.idempotencyMaxEntries ?? ORG_TOOL_IDEMPOTENCY_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
  }

  /** `tools/list`：两条工具的定义（顺序稳定，便于快照比对）。 */
  definitions(): OrgToolDefinition[] {
    return DEFS.map((d) => ({ ...d, inputSchema: { ...d.inputSchema } }));
  }

  /**
   * `tools/call` 入口。未知工具 → `bad-arguments`（不抛错）。
   * 幂等只对写工具（`schedule.create`）生效；`org.members` 是只读，不占幂等表
   * ——缓存读会掩盖「刚有人被加进组织」的事实。
   */
  async call(name: string, args: Record<string, unknown> | undefined, ctx: OrgToolContext): Promise<OrgToolResult> {
    if (!ORG_TOOL_NAMES.includes(name as OrgToolName)) {
      return fail('bad-arguments', `未知工具 ${name}；可用：${ORG_TOOL_NAMES.join(' / ')}`);
    }
    if (typeof ctx?.orgId !== 'string' || ctx.orgId === '') {
      return fail('internal', '调用上下文缺少 orgId（组织边界必须由平台注入）');
    }
    const safeArgs = args ?? {};
    const toolName = name as OrgToolName;

    if (toolName === 'org.members') return this.runMembers(safeArgs, ctx);

    const key = this.cacheKey(toolName, safeArgs, ctx);
    const hit = this.readCache(key);
    if (hit) return { ...hit, structuredContent: { ...hit.structuredContent, idempotent: true } };
    const pending = this.inflight.get(key);
    if (pending) {
      const result = await pending;
      return { ...result, structuredContent: { ...result.structuredContent, idempotent: true } };
    }

    const running = (async () => {
      try {
        return await this.runScheduleCreate(safeArgs, ctx);
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, running);
    const result = await running;
    if (result.isError !== true) this.writeCache(key, result);
    return result;
  }

  private async runScheduleCreate(args: Record<string, unknown>, ctx: OrgToolContext): Promise<OrgToolResult> {
    try {
      const fireRaw = readString(args, 'fireAt', { required: true }) as string;
      const fireAt = new Date(fireRaw);
      if (Number.isNaN(fireAt.getTime())) {
        throw new OrgToolArgumentError(`参数 fireAt 不是合法时刻（要 ISO 8601 带时区）：${fireRaw}`);
      }
      const title = readString(args, 'title');
      const repeatEverySeconds = readRepeat(args);
      const payload = readPayload(args);

      // 归属：优先 agentId（可唤醒主体），退化到 principalId；两者都空则拒——绝不落无主排程
      const ownerId = (ctx.agentId ?? '').trim() !== '' ? (ctx.agentId as string) : ctx.principalId;
      if (typeof ownerId !== 'string' || ownerId.trim() === '') {
        return fail('internal', '调用上下文缺少 agentId/principalId（排程必须有归属主体）');
      }
      const ownerType: ScheduleOwnerType = 'agent';
      if (!isScheduleOwnerType(ownerType)) return fail('internal', `ownerType 非法：${ownerType}`);

      const schedule = await this.schedules.create({
        orgId: ctx.orgId,
        ownerType,
        ownerId: ownerId.trim(),
        ...(title === undefined ? {} : { title }),
        ...(payload === undefined ? {} : { payload }),
        fireAt,
        repeatEverySeconds,
      });
      return ok(
        {
          schedule,
          // 明确告诉模型「这是一次性还是重复、下次什么时候」，免得它自己再算一遍
          nextFireAt: schedule.fireAt,
          repeatEverySeconds: schedule.repeatEverySeconds,
        },
        summarizeSchedule(schedule),
      );
    } catch (error) {
      return this.toErrorResult(error);
    }
  }

  private async runMembers(args: Record<string, unknown>, ctx: OrgToolContext): Promise<OrgToolResult> {
    try {
      const role = readRole(args);
      const config = await this.orgs.get(ctx.orgId);
      if (config === null) {
        // 组织不存在与「无权看」对模型是同一件事：只说这个组织没配置，不泄露别的组织
        return fail('org-not-found', `组织未配置：${ctx.orgId}`);
      }
      const members: OrgMember[] =
        role === undefined ? config.members : config.members.filter((m) => m.role === role);
      const summary =
        members.length === 0
          ? `组织「${config.name}」${role === undefined ? '没有成员' : `没有 ${role} 角色的成员`}`
          : `组织「${config.name}」${role === undefined ? '' : `（${role}）`}共 ${members.length} 人：${members
              .map((m) => `${m.uid}(${m.role})`)
              .join('、')}`;
      return ok(
        {
          orgId: config.orgId,
          name: config.name,
          parentOrgId: config.parentOrgId,
          members,
          count: members.length,
        },
        summary,
      );
    } catch (error) {
      return this.toErrorResult(error);
    }
  }

  private toErrorResult(error: unknown): OrgToolResult {
    if (error instanceof OrgToolArgumentError) return fail('bad-arguments', error.message);
    const message = error instanceof Error ? error.message : String(error);
    if (/org_config：org 不存在|组织未配置/.test(message)) return fail('org-not-found', message);
    return fail('internal', message);
  }

  private cacheKey(tool: OrgToolName, args: Record<string, unknown>, ctx: OrgToolContext): string {
    const digest = createHash('sha256').update(canonicalArgs(args), 'utf8').digest('hex').slice(0, 16);
    return `${ctx.orgId}|${ctx.triggerEventId}|${tool}|${digest}`;
  }

  private readCache(key: string): OrgToolResult | undefined {
    const hit = this.cache.get(key);
    if (hit === undefined) return undefined;
    if (hit.at + this.ttlMs <= this.now()) {
      this.cache.delete(key);
      return undefined;
    }
    return hit.result;
  }

  private writeCache(key: string, result: OrgToolResult): void {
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

  /** 测试与运维用：清空幂等表。 */
  resetIdempotency(): void {
    this.cache.clear();
    this.inflight.clear();
  }
}
