import {
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Inject,
  NotFoundException,
  Optional,
  Param,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import type { AgUiEvent, Principal } from '@dsh/shared';
import type { PlatformConfig } from '../config/config.loader.js';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import { C7Service } from './c7.service.js';
import { C7Authorizer, type C7ViewerAssertion } from './authorizer.js';
import { C7SessionNotFoundError, C7SessionStore } from './session-store.js';
import type { C7AuthResult, C7RunStatus, C7Snapshot, C7ViewerContext } from './c7.types.js';

/**
 * B29-I48 · 对外 trace 端点 `GET /v1/sessions/:sessionId/trace`。
 *
 * 定位：把一条会话的 C7 投影**摊平成给人看的时间线**（状态跃迁 / 思考 / 动作 / 耗时），
 * 供演示页与排障页直接渲染；还带一个可注入的 `TraceEnricher` 端口，让 I49 的
 * `wake_log × C7 事件` 聚合（触发源/思考/动作/耗时）以**纯加法**接进来，不改本文件结构。
 *
 * 三条口径（与第 12 波裁定 3 一致）：
 *   1. **断言载体 = 已验 act token 的 claims，不新增 HTTP 头**。本端点不读任何 `x-*-org` /
 *      `x-*-principal` 之类的自定义头；组织与主体只能来自 `C7_CLAIMS_SOURCE`（装配层放进去的
 *      「已验签 + 已验 scope + 已验 epoch」的 claims）。**没有 claims 就是 legacy 单组织档**，
 *      与 B29 前行为完全一致（这是"无 assertion 走旧路径不回归"的实现点）。
 *   2. **归属仍以绑定为唯一真相源**：断言只表达"调用方认为这是哪个 org / 哪个主体"，能不能看
 *      由 I47 的 `C7Authorizer.authorize(sessionId, token, assertion)` 判定（跨 org 放行、
 *      同 org 不同主体 403、绑定缺失/终态 404）。
 *   3. **纯读**：只 `openSession` + `ensureProjection` + `delta`，不写领域状态、不发 nats、不动审计。
 *
 * 鉴权前置（scope）属挂载层：本端点需要 `session:read`（8 词定稿之一），由 I18-挂载 的
 * `route-table` 在中间件里判；控制器只认内部令牌 + claims，不自己发明第 9 个词。
 */

/** 路由尾段：`v1/sessions/:sessionId/trace`。 */
export const TRACE_PATH_SUFFIX = 'trace';

/** 本端点要求的 scope（装配层据此挂 `session:read` 闸；控制器只做声明）。 */
export const TRACE_REQUIRED_SCOPE = 'session:read';

/** trace 单次最多摊平多少个 C7 投影事件（防一条超长会话把响应撑爆）。 */
export const TRACE_MAX_EVENTS = 5_000;

/* ─────────────────── claims → assertion（不新增 HTTP 头） ─────────────────── */

/**
 * 装配层放进来的「已验 claims」。只取 trace 需要的两段：
 * - `org`：令牌的 `org` claim（跨组织调用方由它表达"我是哪个组织的"）；
 * - `act`：令牌的 `act` claim（真实主体；`sub` 是调用者，`act` 才是"代表谁"）。
 *
 * 形状刻意保持"可缺省"：缺 `org` 就等于不表态（走 legacy 档），缺 `act` 就只断言 org。
 */
export interface C7SubjectClaims {
  readonly org?: string;
  readonly act?: { readonly type: string; readonly id: string };
}

/** claims 来源：同步读（装配层用 AsyncLocalStorage 包一层即可）。 */
export type C7ClaimsSource = () => C7SubjectClaims | undefined;

/** DI token：装配层提供；不提供 = 永远没有断言（legacy 档）。 */
export const C7_CLAIMS_SOURCE = Symbol('C7_CLAIMS_SOURCE');

/**
 * claims → `C7ViewerAssertion`。
 *
 * 只做"搬运 + 形状筛选"，**不做任何判定**：合法性（空串/点号/空白）与一致性（绑定 org、
 * 绑定主体）全在 I47 的 authorizer 里，避免两处规则各说一套。
 * 空 claims（`{}`）→ `undefined`，等价于"没断言"。
 */
export function assertionFromClaims(claims: C7SubjectClaims | undefined): C7ViewerAssertion | undefined {
  if (claims === undefined) return undefined;
  const org = typeof claims.org === 'string' && claims.org.trim() !== '' ? claims.org : undefined;
  const act =
    claims.act !== undefined && typeof claims.act.type === 'string' && typeof claims.act.id === 'string'
      ? { type: claims.act.type, id: claims.act.id }
      : undefined;
  if (org === undefined && act === undefined) return undefined;
  return {
    ...(org === undefined ? {} : { orgId: org }),
    ...(act === undefined ? {} : { principal: act }),
  };
}

/** 默认 claims 源：永远"没有断言"（`C7Module` 不提供 `C7_CLAIMS_SOURCE` 时用它）。 */
export const noC7Claims: C7ClaimsSource = () => undefined;

/* ───────────────────────────── trace 视图 ───────────────────────────── */

/** 一步的类别。刻意只有六档，前端凭它选图标，不引入第 7 种。 */
export type TraceStepKind = 'status' | 'thinking' | 'message' | 'tool' | 'subagent' | 'other';

export interface TraceStep {
  /** 时间线序号（从 0 起，按 C7 投影顺序）。 */
  index: number;
  kind: TraceStepKind;
  /** 一句话标题（**只放可公开的短文本**：事件类型 + 名称，不含 prompt/参数/结果）。 */
  title: string;
  /** `occurredAt` 的毫秒时间戳（投影里没有就省略）。 */
  at?: number;
  /** 成对事件的耗时（START → END/RESULT）；无法配对则省略。 */
  durationMs?: number;
  /** `tool` 档的工具名；`thinking` 档的 step 名；`subagent` 档的子代理名。 */
  name?: string;
  /** `status` 档的运行状态（`RUN_STARTED` → `running` 等）。 */
  status?: C7RunStatus;
}

/** 触发源（由 enricher 填；基线不填）。 */
export interface TraceTrigger {
  /** `org-event` / `schedule` / `user` / `unknown`。 */
  source: string;
  /** 触发事件 id（`org-event` 时是 `event_id`）。 */
  eventId?: string;
  /** 对应的 `wake_log.wake_id`（若有）。 */
  wakeId?: string;
  at?: string;
}

/** 汇总：让人一眼看出"这次跑了多久、调了几次工具"。 */
export interface TraceTotals {
  steps: number;
  toolCalls: number;
  /** 首末事件时间差（毫秒）；不足两个带时间戳的事件时省略。 */
  spanMs?: number;
}

export interface TraceView {
  sessionId: string;
  orgId: string;
  viewer: { type: string; id: string };
  cursor: number;
  canonicalSequence: number;
  runStatus: C7RunStatus;
  steps: TraceStep[];
  totals: TraceTotals;
  /** 被 `limit` 截断。 */
  truncated: boolean;
  trigger?: TraceTrigger;
  /** enricher 挂了（基线照回，只标注降级原因）。 */
  degraded?: string;
}

/**
 * I49 的加法口子：拿基线 steps，回可替换 steps / 触发源。
 *
 * 约定：**enuating 失败不得影响基线**——controller 会 catch 后原样回基线并标 `degraded`。
 */
export interface TraceEnricher {
  enrich(input: {
    sessionId: string;
    orgId: string;
    viewer: Principal;
    steps: readonly TraceStep[];
    wakeId?: string;
  }): Promise<{ steps?: TraceStep[]; trigger?: TraceTrigger }>;
}

/** DI token：I49 的 `butler/trace.service.ts` 实现它。 */
export const C7_TRACE_ENRICHER = Symbol('C7_TRACE_ENRICHER');

/* ───────────────────────────── 投影 → 时间线 ───────────────────────────── */

const STATUS_BY_EVENT: Partial<Record<AgUiEvent['type'], C7RunStatus>> = {
  RUN_STARTED: 'running',
  RUN_FINISHED: 'completed',
  RUN_ERROR: 'failed',
};

function kindOf(type: AgUiEvent['type']): TraceStepKind {
  if (STATUS_BY_EVENT[type] !== undefined) return 'status';
  if (type === 'STEP_STARTED' || type === 'STEP_FINISHED') return 'thinking';
  if (type.startsWith('TEXT_MESSAGE')) return 'message';
  if (type.startsWith('TOOL_CALL')) return 'tool';
  if (type.startsWith('SUBAGENT')) return 'subagent';
  return 'other';
}

function titleOf(event: AgUiEvent): string {
  const kind = kindOf(event.type);
  if (kind === 'status') {
    const status = STATUS_BY_EVENT[event.type];
    const detail = typeof event.message === 'string' && event.message !== '' ? `: ${event.message}` : '';
    return `${status ?? event.type}${detail}`;
  }
  if (kind === 'thinking') return event.stepName ?? event.stepId ?? 'step';
  if (kind === 'message') {
    const id = event.messageId ?? '';
    return id === '' ? 'message' : `message ${id}`;
  }
  if (kind === 'tool') return event.toolName ?? event.toolCallName ?? event.toolCallId ?? 'tool call';
  if (kind === 'subagent') return event.name ?? event.subagentRunId ?? 'subagent';
  return event.type;
}

/** 配对键：tool 用 `toolCallId`，思考用 `stepId`，消息用 `messageId`。 */
function pairKey(event: AgUiEvent): string | undefined {
  const kind = kindOf(event.type);
  if (kind === 'tool') return event.toolCallId;
  if (kind === 'thinking') return event.stepId ?? event.stepName;
  if (kind === 'message') return event.messageId;
  return undefined;
}

function isStart(event: AgUiEvent): boolean {
  return (
    event.type === 'STEP_STARTED' ||
    event.type === 'TEXT_MESSAGE_START' ||
    event.type === 'TOOL_CALL_START' ||
    event.type === 'SUBAGENT_STARTED'
  );
}

function isEnd(event: AgUiEvent): boolean {
  return (
    event.type === 'STEP_FINISHED' ||
    event.type === 'TEXT_MESSAGE_END' ||
    event.type === 'TOOL_CALL_END' ||
    event.type === 'TOOL_CALL_RESULT' ||
    event.type === 'SUBAGENT_FINISHED' ||
    event.type === 'SUBAGENT_ERROR'
  );
}

/**
 * 把一串 C7 投影事件摊平成时间线。
 *
 * 设计取舍：**多帧合并成一步**（`TEXT_MESSAGE_CONTENT` 的每个 delta、`TOOL_CALL_ARGS` 的每段
 * 参数都不单独成步），否则一条正常回复就能产出上百步、看的人什么也读不出来。合并规则：
 * 同 `pairKey` 的 START 开一步、后续同键帧不再开新步；END/RESULT 把耗时补回那一步。
 */
export function buildTraceSteps(events: readonly AgUiEvent[], limit: number): { steps: TraceStep[]; truncated: boolean } {
  const steps: TraceStep[] = [];
  const open = new Map<string, TraceStep>();
  let truncated = false;

  for (const event of events) {
    const kind = kindOf(event.type);
    const key = pairKey(event);
    const at = typeof event.timestamp === 'number' ? event.timestamp : undefined;
    const existing = key === undefined ? undefined : open.get(key);

    if (isStart(event) && existing === undefined && key !== undefined) {
      if (steps.length >= limit) {
        truncated = true;
        continue;
      }
      const step: TraceStep = {
        index: steps.length,
        kind,
        title: titleOf(event),
        ...(at === undefined ? {} : { at }),
        ...(event.toolName === undefined && event.stepName === undefined && event.name === undefined
          ? {}
          : { name: event.toolName ?? event.stepName ?? event.name }),
      };
      steps.push(step);
      open.set(key, step);
      continue;
    }

    if (existing !== undefined && isEnd(event) && key !== undefined) {
      if (existing.at !== undefined && at !== undefined && at >= existing.at) {
        existing.durationMs = at - existing.at;
      }
      open.delete(key);
      continue;
    }

    if (existing !== undefined) continue; // 同一动作的后续帧（delta / args / content）不再成步

    // 未配对的事件（RUN_*、STATE_*、CUSTOM、落单的 END）：单独成一步。
    if (steps.length >= limit) {
      truncated = true;
      continue;
    }
    const step: TraceStep = {
      index: steps.length,
      kind,
      title: titleOf(event),
      ...(at === undefined ? {} : { at }),
    };
    const status = STATUS_BY_EVENT[event.type];
    if (status !== undefined) step.status = status;
    if (event.toolName !== undefined) step.name = event.toolName;
    else if (event.name !== undefined) step.name = event.name;
    steps.push(step);
  }

  return { steps, truncated };
}

function totalsOf(steps: readonly TraceStep[]): TraceTotals {
  const times = steps.map((s) => s.at).filter((v): v is number => v !== undefined);
  const span = times.length >= 2 ? Math.max(...times) - Math.min(...times) : undefined;
  // 只数「开启了一次调用」的动作步：带工具名或带耗时。落单的 RESULT/END 帧不开启调用，不计。
  const toolCalls = steps.filter(
    (s) => s.kind === 'tool' && (s.name !== undefined || s.durationMs !== undefined),
  ).length;
  return {
    steps: steps.length,
    toolCalls,
    ...(span === undefined ? {} : { spanMs: span }),
  };
}

/* ───────────────────────────── 控制器 ───────────────────────────── */

function parseLimit(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, TRACE_MAX_EVENTS);
}

@Controller('v1/sessions')
export class TraceController {
  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    private readonly authorizer: C7Authorizer,
    private readonly store: C7SessionStore,
    private readonly service: C7Service,
    @Optional() @Inject(C7_CLAIMS_SOURCE) private readonly claims?: C7ClaimsSource,
    @Optional() @Inject(C7_TRACE_ENRICHER) private readonly enricher?: TraceEnricher,
  ) {}

  @Get(':sessionId/trace')
  async trace(
    @Headers('x-internal-token') token: string | undefined,
    @Param('sessionId') sessionId: string,
    @Query('limit') limit: string | undefined,
  ): Promise<TraceView> {
    if (!this.service.enabled) {
      throw new NotFoundException({ error: { code: 'C7_DISABLED', message: 'C7 未启用' } });
    }

    // 断言只来自 claims（装配层已验签/scope/epoch），不读任何自定义头。
    const assertion = assertionFromClaims(this.readClaims());
    const result: C7AuthResult = await this.authorizer.authorize(
      sessionId,
      token,
      assertion === undefined ? undefined : assertion,
    );
    if (!result.allowed) {
      const body = { error: { code: result.code, message: result.message } };
      if (result.status === 401) throw new UnauthorizedException(body);
      if (result.status === 403) throw new ForbiddenException(body);
      throw new NotFoundException(body);
    }
    const viewer: C7ViewerContext = result.viewer;

    this.store.openSession(sessionId);
    try {
      this.store.ensureProjection(sessionId, { orgId: viewer.orgId, principal: viewer.principal }, this.policy());
    } catch (error) {
      if (error instanceof C7SessionNotFoundError) {
        throw new NotFoundException({ error: { code: 'SESSION_NOT_FOUND', message: '会话不存在' } });
      }
      throw error;
    }

    const snapshot: C7Snapshot = this.store.snapshot(sessionId);
    const events = this.readEvents(sessionId);
    const cap = parseLimit(limit, TRACE_MAX_EVENTS);
    const { steps, truncated } = buildTraceSteps(events, cap);

    const view: TraceView = {
      sessionId,
      orgId: viewer.orgId,
      viewer: { type: viewer.principal.type, id: viewer.principal.id },
      cursor: snapshot.cursor,
      canonicalSequence: snapshot.canonicalSequence,
      runStatus: snapshot.state.runStatus,
      steps,
      totals: totalsOf(steps),
      truncated,
    };

    if (this.enricher === undefined) return view;

    // enricher 是纯加法：挂了也不影响基线（降级原因写在响应里，便于排障）。
    try {
      const enrichment = await this.enricher.enrich({
        sessionId,
        orgId: viewer.orgId,
        viewer: viewer.principal,
        steps,
      });
      if (Array.isArray(enrichment.steps) && enrichment.steps.length > 0) {
        view.steps = enrichment.steps;
        view.totals = totalsOf(enrichment.steps);
        view.truncated = false;
      }
      if (enrichment.trigger !== undefined) view.trigger = enrichment.trigger;
    } catch (error) {
      view.degraded = error instanceof Error ? `enricher: ${error.message}` : 'enricher: unknown';
    }
    return view;
  }

  /** 一次取全量投影（`delta` 是分页的，这里循环到 `hasMore=false` 为止，再按 `limit` 截）。 */
  private readEvents(sessionId: string): AgUiEvent[] {
    const out: AgUiEvent[] = [];
    let cursor = 0;
    while (out.length < TRACE_MAX_EVENTS) {
      const page = this.store.delta(sessionId, cursor, TRACE_MAX_EVENTS - out.length);
      out.push(...page.events);
      if (!page.hasMore || page.events.length === 0) break;
      cursor = page.cursor;
    }
    return out;
  }

  private readClaims(): C7SubjectClaims | undefined {
    if (this.claims === undefined) return undefined;
    try {
      return this.claims();
    } catch {
      // claims 源自爆按"没有断言"处理：宁可回落 legacy 档，也不拿半截信息去放行。
      return undefined;
    }
  }

  /** 投影策略与 `C7Controller` 完全一致（trace 不额外放宽敏感度）。 */
  private policy() {
    const c7 = this.config.c7;
    return {
      maxSensitivity: 'sensitive' as const,
      includeThinking: false,
      allowMissingOrgId: false,
      requirePrincipal: true,
      allowSystemPrincipal: true,
      allowedToolNames: c7.allowedToolNames,
      defaultAllowedArgumentKeys: c7.allowedArgumentKeys,
      maxArgumentChars: 8 * 1024,
      maxResultChars: 4 * 1024,
      maxTextChars: 32 * 1024,
    };
  }
}
