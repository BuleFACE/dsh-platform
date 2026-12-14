import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  EngineError,
  type ChatMessage,
  type EngineAdapter,
  type EngineEvent,
  type SessionHandle,
  type SessionOpenRequest,
  type TurnRequest,
} from '@dsh/shared';
import { AuditService } from '../audit/audit.service.js';
import { ENGINE_ADAPTER } from '../engine/engine.module.js';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { FOURLIB_GATEWAY } from '../gateway/gateway.module.js';
import { assembleContextView } from '../gateway/context-view.js';
import { compressView } from '../gateway/compressor.js';
import { composeSystemPrompt, renderContextPrompt, renderSpeakerPrompt, type SpeakerContext } from '../gateway/context-prompt.js';
import type { FourLibGateway } from '../gateway/ports.js';
import { normalizeOrgId, type ScopeContext } from '../fourlib/fourlib.types.js';
import { synthesizePatch } from '../mcp/patch-synth.js';
import { MCP_BIND_STORE } from '../mcp/mcp.module.js';
import type { SessionBindStore } from '../mcp/bind.js';
import {
  SESSION_BINDING_REPO,
  isAgentActive,
  type SessionBinding,
  type SessionBindingRepository,
  type SessionRegistryEntry,
  type SessionState,
} from './session-binding.js';
import type { PrincipalType } from '@dsh/shared';

/** 写绑定用的主体快照（B29-I05：三元组 + 执行器 + legacy user_id）。 */
interface BindingPrincipal {
  principalType: PrincipalType;
  principalId: string;
  executorId?: string;
  legacyUserId: string;
}

/** 同一会话写绑定失败的重试上限（turn 兜底路径，失败不阻断对话）。 */
const BINDING_ATTEMPTS_MAX = 3;

/**
 * B37-I04：per-session 串行闸的排队上限（进程内，单副本口径；跨副本仍由下游 agentd 串行链兜底）。
 * 白名单不含 `config.loader.ts`，故上限从**既有**注入 config 的同义段读，读不到再读进程环境。
 */
const DEFAULT_TURN_QUEUE_MAX = 8;
/** 环境键：`DSH__SESSION__TURNQUEUE__MAX`（yaml 侧同义键 `session.turnQueue.max`）。 */
const TURN_QUEUE_MAX_ENV = 'DSH__SESSION__TURNQUEUE__MAX';
/** 队列满时给网关的重投建议：没有历史轮次时长可用时的缺省值 / 下限 / 上限（毫秒）。 */
const DEFAULT_RETRY_AFTER_MS = 2_000;
const MIN_RETRY_AFTER_MS = 500;
const MAX_RETRY_AFTER_MS = 30_000;

/**
 * B32-I15 登记台账端点上抛的确定性错误；控制器按 `status`/`code` 映射仓内既有错误信封
 * （`{ error: { code, message } }`），错误码用确定性常量，不吐引擎私有细节。
 *
 * B37-I04：`retryAfterMs` 只允许 `SESSION_BUSY` 带（网关据此判「忙，可重投」）；
 * `AGENT_NOT_ACTIVE` 等永久失败即使同为 409 也**必须**留空，否则会被当忙重试到死信。
 */
export class SessionRegistryError extends Error {
  constructor(
    readonly status: 404 | 409,
    readonly code: string,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'SessionRegistryError';
  }
}

/** 一轮取闸的结果：是否真的排过队、排了多久。 */
interface TurnTicket {
  queued: boolean;
  queueWaitMs: number;
}

/** 进程内单会话闸：`running` 时其余轮次按 FIFO 排队（容量有界）。 */
interface SessionTurnGate {
  running: boolean;
  queue: Array<() => void>;
  /** 上一轮持闸时长（毫秒）：给「队列满」的 `retryAfterMs` 做估算。 */
  lastTurnMs?: number;
}

/**
 * 平台侧会话服务：对适配器原语做登记、审计与幂等封装。
 * - open/close/stream 对应内部 REST 控制器；
 * - close 幂等：重复关闭不抛错；
 * - 生命周期事件写入审计，便于按 sessionId 串起一次门户请求的完整链路。
 */
@Injectable()
export class SessionService {
  private readonly handles = new Map<string, SessionHandle>();
  /** 已确认落库的会话（B29-I05）：turn 兜底补写只对不在册的会话做一次。 */
  private readonly boundSessions = new Set<string>();
  /** 写绑定失败计数：超过上限即停手，避免每轮刷失败审计。 */
  private readonly bindingAttempts = new Map<string, number>();
  /** B37-I04：per-session 串行闸；空闲即摘表项，不随会话数增长。 */
  private readonly turnGates = new Map<string, SessionTurnGate>();
  /**
   * B37.5-I13：按会话记住的**对话者显示名**（`POST /internal/sessions` 的 `speakerDisplayName`）。
   * 与 `userId` 同级的会话元数据，只活在进程内：显示名是展示元数据，不落 PG（`session_binding` 不加列）。
   * 随 `close` / `deleteSession` / `dropHandle` 摘除，不随会话数增长。
   */
  private readonly speakerNames = new Map<string, string>();

  constructor(
    @Inject(ENGINE_ADAPTER) private readonly adapter: EngineAdapter,
    private readonly audit: AuditService,
    @Optional() @Inject(PLATFORM_CONFIG) private readonly config?: PlatformConfig,
    @Optional() @Inject(FOURLIB_GATEWAY) private readonly gateway?: FourLibGateway,
    @Optional() @Inject(MCP_BIND_STORE) private readonly bindStore?: SessionBindStore,
    @Optional() @Inject(SESSION_BINDING_REPO) private readonly bindings?: SessionBindingRepository,
  ) {}

  async open(request: SessionOpenRequest): Promise<SessionHandle> {
    const requestId = typeof request.metadata?.requestId === 'string' ? request.metadata.requestId : undefined;
    const resourceId = request.sessionId ?? 'unknown';
    let handle: SessionHandle;
    try {
      handle = await this.adapter.openSession(request);
    } catch (error) {
      // IMP-2：open 失败同样落 session.open failure 审计（含错误码/消息），再上抛原始错误
      const errorCode = error instanceof EngineError ? error.code : 'UNKNOWN';
      const errorMessage = String(error instanceof Error ? error.message : error);
      await this.audit.record({
        actor: request.userId,
        scope: 'user',
        action: 'session.open',
        resourceType: 'session',
        resourceId,
        sessionId: request.sessionId,
        ...(requestId ? { requestId } : {}),
        status: 'failure',
        payload: { model: request.model, projectId: request.projectId, errorCode, errorMessage },
      });
      throw error;
    }
    this.handles.set(handle.sessionId, handle);
    /**
     * B37.5-I13：记住本会话的对话者显示名（`speakerDisplayName`，与 `userId` 同级从 `/internal/sessions` 进来）。
     * 语义 = **最近一次非空值优先，缺失/空白不覆盖**：
     * - 首次带名 ⇒ 记住，本会话后续每一轮 `withContext` 都取用；
     * - 重开会话（同 `sessionId`）但请求里没带 / 带了空串或纯空白 ⇒ **保留**已记住的值，
     *   否则网关一次退化请求就会把「张朔源」永久降级回 MXID；
     * - 重开时明确带了另一个非空名 ⇒ 覆盖（显示名会变，最近值才是真的）。
     */
    const speakerDisplayName = readSpeakerDisplayName(request);
    if (speakerDisplayName !== undefined) this.speakerNames.set(handle.sessionId, speakerDisplayName);
    await this.audit.record({
      actor: request.userId,
      scope: 'user',
      action: 'session.open',
      resourceType: 'session',
      resourceId: handle.sessionId,
      sessionId: handle.sessionId,
      ...(requestId ? { requestId } : {}),
      status: 'success',
      payload: { model: request.model, projectId: request.projectId },
    });
    // 序4 · DP-4：open 成功后写 PG session_binding（归属真相源，state=active）。
    // B29-I05：写绑定带完整主体三元组（来自句柄——适配器在 open 时校验并原样回带）。
    await this.writeBinding(handle, 'active', 'session.open');
    return handle;
  }

  /**
   * 句柄 → 写绑定用的主体快照（B29-I05）。
   * - 句柄带了三元组（I08 起真桥适配器会回带）→ 按三元组落，`legacyUserId` 仍取调用者 userId
   *   （`user_id` 本批仍 NOT NULL，非 user 主体也只能借这一列记「谁开的」）；
   * - 句柄没带（旧适配器 / mock）→ 退化为 user 主体，与 I02 仓储的旧口径入参等价。
   */
  private principalOf(handle: SessionHandle): BindingPrincipal {
    const executorId = typeof handle.executorId === 'string' && handle.executorId !== '' ? handle.executorId : undefined;
    const hasTriple =
      handle.principalType !== undefined && typeof handle.principalId === 'string' && handle.principalId !== '';
    return hasTriple
      ? {
          principalType: handle.principalType as PrincipalType,
          principalId: handle.principalId as string,
          ...(executorId ? { executorId } : {}),
          legacyUserId: handle.userId,
        }
      : {
          principalType: 'user',
          principalId: handle.userId,
          ...(executorId ? { executorId } : {}),
          legacyUserId: handle.userId,
        };
  }

  /**
   * 序4 · DP-4：写会话归属绑定（best-effort）。
   * - 无 bindings（未配置 DSH__SESSION__PG__URL，休眠）或无可信 orgId（C7 未配 org）→ 跳过，行为同序4 前；
   * - PG 写失败不阻断 open（会话在本进程仍可用），但落 failure 审计；此时该会话无法跨重启重建归属（降级，已审计）。
   * - 返回是否真的落库：只有落库成功才登记进 `boundSessions`，turn 兜底据此判断是否要补写。
   */
  private async writeBinding(
    handle: SessionHandle,
    state: SessionState,
    action: string,
  ): Promise<boolean> {
    const sessionId = handle.sessionId;
    if (!this.bindings) return false;
    const orgId = this.config?.c7?.orgId;
    if (!orgId) return false;
    const principal = this.principalOf(handle);
    try {
      await this.bindings.upsert({ sessionId, orgId, state, ...principal });
      this.boundSessions.add(sessionId);
      this.bindingAttempts.delete(sessionId);
      return true;
    } catch (error) {
      await this.audit.record({
        actor: principal.legacyUserId,
        scope: 'user',
        action,
        resourceType: 'session',
        resourceId: sessionId,
        sessionId,
        status: 'failure',
        payload: {
          stage: 'session-binding',
          principal: `${principal.principalType}:${principal.principalId}`,
          executorId: principal.executorId ?? null,
          errorCode: error instanceof Error ? error.name : 'UNKNOWN',
          errorMessage: String(error instanceof Error ? error.message : error),
        },
      });
      return false;
    }
  }

  /**
   * B29-I05：turn 路径的绑定兜底。
   * open 已写过的会话（在册）不重复写库；只有 open 时 PG 不可用 / 缺 orgId 或写失败才补一次，
   * 让「会话已经跑起来了但库里有洞」有机会自愈。失败累计到上限即停（不刷审计）。
   */
  private async ensureBinding(handle: SessionHandle, action: string): Promise<void> {
    if (!this.bindings) return;
    if (this.boundSessions.has(handle.sessionId)) return;
    if ((this.bindingAttempts.get(handle.sessionId) ?? 0) >= BINDING_ATTEMPTS_MAX) return;
    const attempts = (this.bindingAttempts.get(handle.sessionId) ?? 0) + 1;
    this.bindingAttempts.set(handle.sessionId, attempts);
    await this.writeBinding(handle, 'active', action);
  }

  /**
   * 序4 · DP-4：会话生命周期状态迁移（best-effort）。
   * 绑定不存在 / 已终态 / 并发冲突 → 不抛出（close 等路径须保持幂等），落 failure 审计。
   */
  private async transitionBinding(sessionId: string, toState: SessionState): Promise<void> {
    if (!this.bindings) return;
    try {
      await this.bindings.transition(sessionId, toState);
    } catch (error) {
      await this.audit.record({
        actor: 'platform',
        scope: 'platform',
        action: 'session.close',
        resourceType: 'session',
        resourceId: sessionId,
        sessionId,
        status: 'failure',
        payload: {
          stage: 'session-binding-transition',
          toState,
          errorMessage: String(error instanceof Error ? error.message : error),
        },
      });
    }
  }

  async close(sessionId: string, reason = 'client-request'): Promise<void> {
    const handle = this.handles.get(sessionId);
    if (!handle) {
      // 幂等：登记中不存在即视为已关闭
      await this.audit.record({
        actor: 'platform',
        scope: 'platform',
        action: 'session.close',
        resourceType: 'session',
        resourceId: sessionId,
        sessionId,
        status: 'success',
        payload: { reason, alreadyClosed: true },
      });
      return;
    }
    try {
      await this.adapter.closeSession(handle, reason);
      await this.audit.record({
        actor: 'platform',
        scope: 'platform',
        action: 'session.close',
        resourceType: 'session',
        resourceId: sessionId,
        sessionId,
        status: 'success',
        payload: { reason },
      });
      // 序4 · DP-4：close 迁移绑定 → terminated（best-effort，失败不阻断 close 幂等语义）。
      await this.transitionBinding(sessionId, 'terminated');
    } catch (error) {
      await this.audit.record({
        actor: 'platform',
        scope: 'platform',
        action: 'session.close',
        resourceType: 'session',
        resourceId: sessionId,
        sessionId,
        status: 'failure',
        payload: { error: String(error instanceof Error ? error.message : error) },
      });
      throw error;
    } finally {
      this.handles.delete(sessionId);
      // B29-I05：句柄摘除后绑定兜底状态一并清理，避免 Set/Map 随会话数无限增长。
      this.boundSessions.delete(sessionId);
      this.bindingAttempts.delete(sessionId);
      // B37.5-I13：显示名随句柄一起摘除（会话关掉即无对话者，重开时由新请求重新带）。
      this.speakerNames.delete(sessionId);
    }
  }

  /**
   * 每轮装配 system prompt：**先注入对话者身份（R1-F），再叠加回执上下文（B40-I12），最后四库上下文**。
   *
   * - 对话者身份**不依赖** gateway 开关：没配四库网关（`if (!this.gateway)`）或四库检索失败时，
   *   仍然注入【对话者】段，只是没有四库块——身份是会话最基本信息，不能挂在可选组件后面；
   * - 回执上下文同理**不依赖** gateway（`turn.replyContext` 缺失时该段是空串，由 `composeSystemPrompt`
   *   丢弃，system 段与未加本字段前逐字一致）；
   * - 身份只进 messages 文本，不写进 turn 其它字段，也不进 env / 命令行（H1：引擎进程不得出现 uid / org_id / token）；
   * - 四库检索失败不阻断对话（记录 gateway.context failure 审计），避免远端 401/5xx 把整个会话打死；
   * - 两段合成为单条 system message：对话者在前，四库块顺序与 `renderContextPrompt` 一致（既有行为不变）。
   */
  private async withContext(sessionId: string, handle: SessionHandle, turn: TurnRequest): Promise<TurnRequest> {
    /**
     * B37-I09：先把 `{ text }` / `{ messages }` 两种 turn 形状归一化成 `ChatMessage[]`，再进 `withSpeaker`。
     *
     * 放在 `withSpeaker` **之外**（`withContext` 顶部）是必须的：`withSpeaker` 有两条早退
     * ——`systemPrompt === ''` 直接 `return turn`（无对话者身份且无四库块，最典型的是空 prompt）、
     * `!this.gateway` 直接 `withSpeaker('')`（无四库网关）——只归一化下面那条展开点的话，
     * 这两条路径仍会把 `{ text }`（`messages` 为 undefined）原样交给适配器。
     */
    const normalizedTurn = normalizeTurnShape(turn);
    /**
     * B37.5-I13：显示名优先取本会话记住的 `speakerDisplayName`（来自 `open`），取不到才回落到
     * `speakerOf` 的既有口径（`handle.displayName` → `renderSpeakerPrompt` 的 MXID 降级），
     * 故 `speakerDisplayName` 缺失时 system 段与加本字段前**逐字一致**。
     */
    const speakerPrompt = renderSpeakerPrompt(speakerOf(handle, this.speakerNames.get(handle.sessionId)));
    /**
     * B40-I12：回执段紧接【对话者】之后、四库块之前（`composeSystemPrompt` 过滤空串，
     * 故本段为空时合成结果与加本功能前逐字一致）。
     */
    const replyPrompt = renderReplyContextPrompt(normalizedTurn.replyContext);
    const withSpeaker = (contextPrompt: string): TurnRequest => {
      const systemPrompt = composeSystemPrompt(speakerPrompt, replyPrompt, contextPrompt);
      if (systemPrompt === '') return normalizedTurn;
      // 归一化保证 `normalizedTurn.messages` 恒为数组，此展开不再是崩溃点（原 `turn.messages is not iterable`）。
      return { ...normalizedTurn, messages: [{ role: 'system', content: systemPrompt }, ...normalizedTurn.messages] };
    };
    if (!this.gateway) return withSpeaker('');
    /**
     * 生产口径 ctx 只有调用者与项目，**刻意不带 orgId**（B36-I14 复核结论，勿"修"）：
     * 租户谓词由 provider 装配期绑定（`gateway/gateway.module.ts` 的 `createFourLibProvider`
     * → `new PgFourLibProvider(pool, { orgId })`），`fourlib/provider.ts` 的 `resolveOrgId`
     * 在 `explicit === undefined` 时回退绑定值。ctx 里补 orgId 不会修好任何东西，
     * 只会把「装配期绑定被拿掉」这个真缺口盖住。
     */
    const ctx: ScopeContext = {
      userId: handle.userId,
      ...(handle.projectId ? { projectId: handle.projectId } : {}),
    };
    /**
     * 空结果可观测（B36-I14）：四库被租户谓词过滤成空与「本来没数据」在审计里原本完全同形。
     * - `orgBound`：provider 是否绑定了组织。四库 provider 的绑定源与 `fourLibOrgIdFromConfig`
     *   同源同键（`config.org.orgId` ← `DSH__ORG__ORGID`），故此处用同一来源推断；用可选链是因为
     *   单测里的局部 config 可能只给 gateway 段（缺 org 段不该让审计炸掉）。
     * - `ctxOrgId`：本轮 ctx 自带组织（normalizeOrgId 归一，缺省 null）。
     * - `degraded: 'no-org'`：ctx 无组织 **且** provider 未绑组织 ⇒ 必读 `org_id IS NULL` 空间，
     *   结果为空**不是**「没数据」。只做审计标注，不阻断对话（维持「四库失败不阻断」口径）。
     */
    const ctxOrgId = normalizeOrgId(ctx.orgId);
    const orgBound = normalizeOrgId(this.config?.org?.orgId) !== null;
    const degraded = ctxOrgId === null && !orgBound ? 'no-org' : undefined;
    try {
      const view = compressView(await assembleContextView(this.gateway, ctx), this.config?.gateway.context ?? {});
      const prompt = renderContextPrompt(view);
      await this.audit.record({
        actor: handle.userId,
        scope: 'user',
        action: 'gateway.context',
        resourceType: 'session',
        resourceId: sessionId,
        sessionId,
        status: 'success',
        payload: {
          memory: view.memory.length,
          knowledge: view.knowledge.length,
          rules: view.rules.length,
          params: view.params.length,
          conflicts: view.conflicts.length,
          injected: prompt.length > 0,
          // B36-I14 新增观测量（不改动上面既有字段名与语义；不新增审计 action）
          orgBound,
          ctxOrgId,
          ...(degraded ? { degraded } : {}),
        },
      });
      if (!prompt) return withSpeaker('');
      return withSpeaker(prompt);
    } catch (error) {
      await this.audit.record({
        actor: handle.userId,
        scope: 'user',
        action: 'gateway.context',
        resourceType: 'session',
        resourceId: sessionId,
        sessionId,
        status: 'failure',
        payload: { errorCode: error instanceof Error ? error.name : 'UNKNOWN', errorMessage: String(error instanceof Error ? error.message : error) },
      });
      // 四库失败也保留对话者身份（R1-F）：身份不随可选组件降级
      return withSpeaker('');
    }
  }

  /**
   * CR-012：按平台侧最新绑定记录合成当轮 patch（`mcp/patch-synth` 产物），挂到 `TurnRequest.patch`
   * 随 turn 请求下传桥；无绑定记录时不附加，桥回退静态 base patch（契约 §4.3）。
   * 合成失败不阻断对话：落 failure 审计，本轮不带平台合成 patch（桥侧按自有记录 / base patch 兜底）。
   */
  private async withBindPatch(sessionId: string, handle: SessionHandle, turn: TurnRequest): Promise<TurnRequest> {
    if (!this.bindStore) return turn;
    const record = this.bindStore.get(sessionId);
    if (!record || record.plugins.length === 0) return turn;
    try {
      const { yaml, manifest } = synthesizePatch(record, null);
      await this.audit.record({
        actor: handle.userId,
        scope: 'user',
        action: 'mcp.patch-synth',
        resourceType: 'session',
        resourceId: sessionId,
        sessionId,
        status: 'success',
        payload: {
          patchGeneration: manifest.patchGeneration,
          plugins: manifest.plugins.length,
          digest: manifest.digest,
        },
      });
      return { ...turn, patch: yaml };
    } catch (error) {
      await this.audit.record({
        actor: handle.userId,
        scope: 'user',
        action: 'mcp.patch-synth',
        resourceType: 'session',
        resourceId: sessionId,
        sessionId,
        status: 'failure',
        payload: { error: String(error instanceof Error ? error.message : error) },
      });
      return turn;
    }
  }

  /**
   * B37-I04：排队上限。读既有注入 config 的 `session.turnQueue.max`，其次进程环境
   * `DSH__SESSION__TURNQUEUE__MAX`；非法值（非整数 / 负数 / 空）一律回落默认 8。
   */
  private turnQueueMax(): number {
    const fromConfig = (this.config as { session?: { turnQueue?: { max?: unknown } } } | undefined)?.session
      ?.turnQueue?.max;
    const raw = fromConfig ?? process.env[TURN_QUEUE_MAX_ENV];
    const parsed =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim() !== ''
          ? Number(raw)
          : Number.NaN;
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_TURN_QUEUE_MAX;
  }

  private gateOf(sessionId: string): SessionTurnGate {
    const existing = this.turnGates.get(sessionId);
    if (existing !== undefined) return existing;
    const gate: SessionTurnGate = { running: false, queue: [] };
    this.turnGates.set(sessionId, gate);
    return gate;
  }

  /**
   * 队列满时的退避建议：优先用上一轮持闸时长（同会话轮次时长是最接近的估计），
   * 没有历史则用 2s 缺省；统一夹在 [500ms, 30s] 内，保证**永远是正数**。
   */
  private retryAfterMsOf(gate: SessionTurnGate): number {
    const last = gate.lastTurnMs;
    const base = last !== undefined && last > 0 ? last : DEFAULT_RETRY_AFTER_MS;
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(base)));
  }

  /**
   * 取闸（B37-I04）：
   * - 空闲 → 立刻拿到（`queued: false`）；
   * - 已有轮次在跑 → 进 FIFO 队列等（`queued: true`，票据带 `queueWaitMs`）；
   * - 队列已满（≥ 上限）→ 立刻 `409 SESSION_BUSY` + `retryAfterMs`，**不排队**。
   *
   * 取闸与放闸都是同步块（无 `await`），故同一会话任一时刻只有一个轮次持闸。
   */
  private acquireTurn(sessionId: string): Promise<TurnTicket> {
    const gate = this.gateOf(sessionId);
    if (!gate.running) {
      gate.running = true;
      return Promise.resolve({ queued: false, queueWaitMs: 0 });
    }
    const max = this.turnQueueMax();
    if (gate.queue.length >= max) {
      return Promise.reject(
        new SessionRegistryError(
          409,
          'SESSION_BUSY',
          `会话 ${sessionId} 正在处理上一轮，排队已满（上限 ${max} 轮），请稍后重试`,
          this.retryAfterMsOf(gate),
        ),
      );
    }
    const enqueuedAt = Date.now();
    return new Promise<TurnTicket>((resolve) => {
      gate.queue.push(() => resolve({ queued: true, queueWaitMs: Date.now() - enqueuedAt }));
    });
  }

  /**
   * 放闸（B37-I04）：队列有等待者 → 直接把闸交给队首（保持 FIFO，持闸轮次始终 ≤ 1）；
   * 无等待者 → 闸置空并摘掉表项，避免 Map 随会话数增长。
   * 调用点固定在 `stream()` 的 `finally`：成功 / 抛错 / 中断三条路径都释放。
   */
  private releaseTurn(sessionId: string, heldMs: number): void {
    const gate = this.turnGates.get(sessionId);
    if (gate === undefined) return;
    gate.lastTurnMs = heldMs;
    const next = gate.queue.shift();
    if (next !== undefined) {
      next();
      return;
    }
    gate.running = false;
    this.turnGates.delete(sessionId);
  }

  async *stream(sessionId: string, turn: TurnRequest, signal?: AbortSignal): AsyncIterable<EngineEvent> {
    const handle = this.handles.get(sessionId);
    if (!handle) {
      throw new EngineError('SESSION_CLOSED', `会话 ${sessionId} 已关闭`, false);
    }
    /**
     * B37-I04：同会话串行闸加在 `stream()` **入口**（adapter / `ensureBinding` 逻辑不改）：
     * - 并发的第二轮在这里排队，`adapter.streamTurn` 任一时刻调用数 ≤ 1；
     * - 队列满立刻 409 `SESSION_BUSY` + `retryAfterMs`，不无限堆积；
     * - 放闸在 `finally`，成功 / 抛错 / 客户端中断都释放，不留卡死闸。
     * 进程内即可：网关与平台都按单副本部署，跨副本由 agentd 的串行链兜底。
     */
    const ticket = await this.acquireTurn(sessionId);
    const heldAt = Date.now();
    let status: 'success' | 'failure' = 'success';
    let errorCode: string | undefined;
    let errorMessage: string | undefined;
    // 与改造前一致：`latencyMs` 只计真正下发的那一段，不含绑定补写 / 上下文装配 / 排队等待。
    let start = Date.now();
    try {
      // B29-I05：turn 路径兜底补写绑定（在册会话零开销，不阻断对话）。
      await this.ensureBinding(handle, 'session.turn');
      const turnWithContext = await this.withContext(sessionId, handle, turn);
      const turnWithPatch = await this.withBindPatch(sessionId, handle, turnWithContext);
      start = Date.now();
      for await (const event of this.adapter.streamTurn(handle, turnWithPatch, signal)) {
        // 流内 error 事件同样归 failure：避免被后续空收尾记成 success
        if (event.type === 'error') {
          status = 'failure';
          errorCode = event.code;
          errorMessage = event.message;
        }
        yield event;
      }
    } catch (error) {
      status = 'failure';
      // 客户端断连归 CLIENT_ABORTED，仍记 failure，不记 success
      errorCode = error instanceof EngineError ? error.code : 'UNKNOWN';
      errorMessage = String(error instanceof Error ? error.message : error);
      throw error;
    } finally {
      // 先放闸再落审计：排队中的下一轮不必等这条审计写完。
      this.releaseTurn(sessionId, Date.now() - heldAt);
      await this.audit.record({
        actor: handle.userId,
        scope: 'user',
        action: 'session.turn',
        resourceType: 'session',
        resourceId: sessionId,
        sessionId,
        status,
        latencyMs: Date.now() - start,
        payload: {
          // B37-I04 观测量：这一轮是否排过队、排了多久（未排队时省略 queueWaitMs）
          queued: ticket.queued,
          ...(ticket.queued ? { queueWaitMs: ticket.queueWaitMs } : {}),
          ...(errorCode ? { errorCode, errorMessage } : {}),
        },
      });
    }
  }

  /** 供 facade 复用已登记句柄（保持 OpenAI 兼容链路行为不变） */
  getHandle(sessionId: string): SessionHandle | undefined {
    return this.handles.get(sessionId);
  }

  /** 管理端只读台账：当前已登记句柄快照（拷贝，避免外部回写句柄字段） */
  listHandles(): SessionHandle[] {
    return [...this.handles.values()].map((handle) => ({ ...handle }));
  }

  /**
   * 管理端强制回收：摘除本地登记句柄（不触发适配器关闭链路）。
   * 返回是否原本存在登记；调度器槽位回收由管理服务侧另行调用。
   */
  dropHandle(sessionId: string): boolean {
    const existed = this.handles.delete(sessionId);
    // B37.5-I13：强制回收同样摘掉会话元数据，避免显示名表项随回收流程留残留。
    this.speakerNames.delete(sessionId);
    return existed;
  }

  // ───────────────────────────── B32-I15 登记台账 ─────────────────────────────

  /**
   * 登记台账分页列表（`GET /v1/sessions`）。只回归属台账字段，**不返回正文 / 消息体 / patch**。
   * 配了 PG 仓储走库内分页 + 状态过滤；未配（休眠）兜底进程内句柄快照。
   */
  async listSessions(options: {
    state?: SessionState;
    limit: number;
    offset: number;
  }): Promise<{ items: SessionRegistryEntry[]; total: number }> {
    if (this.bindings) {
      const { rows, total } = await this.bindings.listRegistry(options);
      return { items: rows.map(toRegistryEntry), total };
    }
    const items = [...this.handles.values()].map((handle) => this.handleToEntry(handle));
    return { items, total: items.length };
  }

  /** 登记台账详情（`GET /v1/sessions/:id`）；不存在返回 null（控制器回 404）。 */
  async getSession(sessionId: string): Promise<SessionRegistryEntry | null> {
    if (this.bindings) {
      const binding = await this.bindings.get(sessionId);
      return binding === null ? null : toRegistryEntry(binding);
    }
    const handle = this.handles.get(sessionId);
    return handle === undefined ? null : this.handleToEntry(handle);
  }

  /**
   * 登记台账删除（`DELETE /v1/sessions/:id`）：关闭在途句柄并把绑定迁移到 terminated。
   * 句柄与绑定都不存在 → 404 `SESSION_NOT_FOUND`；绑定迁移失败 best-effort，不阻断删除。
   */
  async deleteSession(sessionId: string): Promise<void> {
    const handle = this.handles.get(sessionId);
    const binding = this.bindings ? await this.bindings.get(sessionId) : null;
    if (!handle && binding === null) {
      throw new SessionRegistryError(404, 'SESSION_NOT_FOUND', `会话不存在: ${sessionId}`);
    }
    if (handle) {
      try {
        await this.adapter.closeSession(handle, 'registry-delete');
        await this.audit.record({
          actor: 'platform',
          scope: 'platform',
          action: 'session.delete',
          resourceType: 'session',
          resourceId: sessionId,
          sessionId,
          status: 'success',
          payload: { reason: 'registry-delete' },
        });
      } catch (error) {
        await this.audit.record({
          actor: 'platform',
          scope: 'platform',
          action: 'session.delete',
          resourceType: 'session',
          resourceId: sessionId,
          sessionId,
          status: 'failure',
          payload: { error: String(error instanceof Error ? error.message : error) },
        });
        throw error;
      } finally {
        this.handles.delete(sessionId);
        this.boundSessions.delete(sessionId);
        this.bindingAttempts.delete(sessionId);
        // B37.5-I13：与句柄 / 绑定兜底状态同步摘除，不留进程内残留。
        this.speakerNames.delete(sessionId);
      }
    }
    if (binding) {
      await this.transitionBinding(sessionId, 'terminated');
    }
  }

  /**
   * 续接（`POST /v1/sessions/:id/resume`）：
   * 1. 必须是在册会话（绑定或进程内句柄），否则 404 `SESSION_NOT_FOUND`；
   * 2. agent 主体先过智能体闸：`suspended`（停用）/ `retired`（退役）→ 409 `AGENT_NOT_ACTIVE`；
   * 3. 以 `resume: true` 向适配器重开会话句柄，绑定回到 active，落 `session.resume` 审计。
   */
  async resumeSession(sessionId: string): Promise<SessionHandle> {
    const binding = this.bindings ? await this.bindings.get(sessionId) : null;
    if (binding === null) {
      const handle = this.handles.get(sessionId);
      if (handle === undefined) {
        throw new SessionRegistryError(404, 'SESSION_NOT_FOUND', `会话不存在: ${sessionId}`);
      }
      return handle;
    }

    if (binding.principalType === 'agent' && this.bindings) {
      const agentStatus = await this.bindings.readAgentStatus(binding.principalId);
      if (!isAgentActive(agentStatus)) {
        await this.audit.record({
          actor: 'platform',
          scope: 'platform',
          action: 'session.resume',
          resourceType: 'session',
          resourceId: sessionId,
          sessionId,
          status: 'failure',
          payload: {
            stage: 'agent-gate',
            agentId: binding.principalId,
            agentStatus: agentStatus ?? 'missing',
            code: 'AGENT_NOT_ACTIVE',
          },
        });
        throw new SessionRegistryError(
          409,
          'AGENT_NOT_ACTIVE',
          `智能体 ${binding.principalId} 状态为 ${agentStatus ?? '未知'}，不能续接`,
        );
      }
    }

    const handle = await this.adapter.openSession({
      userId: binding.userId,
      principalType: binding.principalType,
      principalId: binding.principalId,
      executorId: binding.executorId,
      sessionId: binding.sessionId,
      resume: true,
    });
    this.handles.set(handle.sessionId, handle);
    await this.audit.record({
      actor: binding.userId,
      scope: 'user',
      action: 'session.resume',
      resourceType: 'session',
      resourceId: handle.sessionId,
      sessionId: handle.sessionId,
      status: 'success',
      payload: { resume: true, state: binding.state },
    });
    await this.writeBinding(handle, 'active', 'session.resume');
    return handle;
  }

  /** 进程内句柄 → 登记台账视图（休眠兜底；字段缺省按台账口径补）。 */
  private handleToEntry(handle: SessionHandle): SessionRegistryEntry {
    return {
      sessionId: handle.sessionId,
      orgId: this.config?.c7?.orgId ?? '',
      principalType: handle.principalType ?? 'user',
      principalId: handle.principalId ?? handle.userId,
      executorId: handle.executorId ?? 'local',
      homeId: 'legacy',
      state: 'active',
      lastSeq: 0,
      presetVersion: null,
      sourceVersion: 1,
      createdAt: handle.createdAt,
      updatedAt: handle.createdAt,
    };
  }
}

/** 绑定记录 → 登记台账视图（纯投影，不回显正文 / 消息体）。 */
function toRegistryEntry(binding: SessionBinding): SessionRegistryEntry {
  return {
    sessionId: binding.sessionId,
    orgId: binding.orgId,
    principalType: binding.principalType,
    principalId: binding.principalId,
    executorId: binding.executorId,
    homeId: binding.homeId,
    state: binding.state,
    lastSeq: binding.lastSeq,
    presetVersion: binding.presetVersion,
    sourceVersion: binding.sourceVersion,
    createdAt: binding.createdAt,
    updatedAt: binding.updatedAt,
  };
}

/**
 * 句柄 → 对话者身份（R1-F）。
 *
 * - 网关把消息发送者 `senderMxid` 当 `userId` 传进会话（dsh-matrix-gateway app.ts:219,228），
 *   桥适配器再原样回带成 `SessionHandle.userId`，所以这里的 `userId` 即对话者 MXID；
 * - 显示名取用优先级（B37.5-I13）：
 *   1. `speakerDisplayName`（本会话从 `POST /internal/sessions` 记住的值，人读名，如「张朔源」）；
 *   2. 没有 ⇒ 既有口径：句柄上若额外回带了 `displayName` 就用，再没有则返回缺省，
 *      由 `renderSpeakerPrompt` 降级为 MXID —— 这一段**逐字不变**，保证缺字段时 system 段不变；
 * - 空串 / 纯空白一律按「没有」处理（不在 `displayName` 里塞空值，避免渲染出「显示名: 」空行），
 *   且不会阻断对话。
 */
function speakerOf(handle: SessionHandle, speakerDisplayName?: string): SpeakerContext {
  const remembered = typeof speakerDisplayName === 'string' ? speakerDisplayName.trim() : '';
  if (remembered !== '') return { mxid: handle.userId, displayName: remembered };
  const maybeName = (handle as SessionHandle & { displayName?: unknown }).displayName;
  const displayName = typeof maybeName === 'string' ? maybeName : undefined;
  return { mxid: handle.userId, ...(displayName === undefined ? {} : { displayName }) };
}

/**
 * B37.5-I13：从 open 请求体读 `speakerDisplayName`（接口约定见 issue #482 §3，字段名不再改）。
 *
 * 不在 `packages/shared` 的 `SessionOpenRequest` 上加字段：控制器是 `@Body()` 直通、全仓无 ValidationPipe，
 * 新字段本来就能进来，运行时按结构读即可（与 `speakerOf` 读 `handle.displayName` 同一写法），
 * 这样本单不动共享 DTO、不牵动网关仓的编译单元。
 *
 * 判据：非字符串 / 缺失 / 去空白后为空 ⇒ `undefined`（= 按缺失处理，行为不变）。
 */
function readSpeakerDisplayName(request: SessionOpenRequest): string | undefined {
  const raw = (request as SessionOpenRequest & { speakerDisplayName?: unknown }).speakerDisplayName;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * B37-I09：turn 形状归一化——**兼容层，不是迁契约**。
 *
 * 起因：网关侧 `packages/gateway/src/platform.ts` 的 `turn()` 体仍是 `{ text }`（迁契约归
 * `B40-G07` 之后另开），而平台侧 `TurnRequest.messages` 是必填；两仓不在同一编译单元，
 * `tsc` 看不见，落到运行时就是 `withSpeaker` 里 `...turn.messages` 展开 `undefined`
 * 抛 `TypeError: turn.messages is not iterable`，整轮对话被打死。
 *
 * 归一化口径（issue #477 §2，逐条对齐）：
 * - `messages` 是数组 → **原样用**（同一个数组，既不复制也不二次包装，既有行为逐字不变）；
 * - `messages` 缺失 / 非数组，且 `text` 是非空字符串 → `[{ role: 'user', content: text }]`；
 * - 都没有（或 `text` 为空串）→ `[]`，**不抛**（后续 speaker / system 注入照常进行）；
 * - 两者同时给 → **以 `messages` 为准**，`text` 不参与组装（不合并、不重复投喂）。
 *
 * `text` 字段本身**保留不删**：桥侧 `composeInput`（`engine/dsh-bridge.adapter.ts`）只在
 * messages 凑不出任何段落时才回退 `turn.text`，messages 有内容时不会二次投喂；反过来删字段
 * 会让 `{ messages: [], text }` 这类退化入参把用户输入整条吞掉。
 */
function normalizeTurnShape(turn: TurnRequest): TurnRequest {
  const maybe = turn as TurnRequest & { messages?: unknown; text?: unknown };
  if (Array.isArray(maybe.messages)) return turn;
  const messages: ChatMessage[] =
    typeof maybe.text === 'string' && maybe.text !== '' ? [{ role: 'user', content: maybe.text }] : [];
  return { ...turn, messages };
}

/**
 * B40-I12：渲染【回执上下文】段——让管家知道「这条回复是对谁的哪批通知」。
 *
 * 起因：B 在会话里回一句「同意」，管家只看得到【对话者=B】，不知道通知是谁发的，
 * 于是 A/B 之间断链的最后一跳（把结论回执转给 A）走不通。
 *
 * 口径（issue #480 §2）：
 * - 纯文本段，**不预埋 JSON 结构**（会话上下文改 JSON 属 #475，届时由其并入信封）；
 * - 本段与【对话者】同一份 system message 内，由 `composeSystemPrompt` 拼接，**不另开 message**；
 * - `replyContext` 缺失 / `fromMxid` 非字符串或去空白后为空 ⇒ 返回空串（`composeSystemPrompt`
 *   丢弃空段，system prompt 与加本功能前逐字一致）；
 * - `batchId` 同样要求非空字符串：缺它就会渲染出「批次 undefined」，宁可不注入；
 * - `sentAt` 缺失 ⇒ 整个「于 <时间>」短语省略（不出现 `undefined` / 空括号）。
 */
function renderReplyContextPrompt(replyContext: TurnRequest['replyContext']): string {
  const fromMxid = typeof replyContext?.fromMxid === 'string' ? replyContext.fromMxid.trim() : '';
  const batchId = typeof replyContext?.batchId === 'string' ? replyContext.batchId.trim() : '';
  if (fromMxid === '' || batchId === '') return '';
  const sentAt = typeof replyContext?.sentAt === 'string' ? replyContext.sentAt.trim() : '';
  const sentAtPhrase = sentAt === '' ? '' : `于 ${sentAt} `;
  return [
    `【回执上下文】本条是对 ${fromMxid} ${sentAtPhrase}发出的通知（批次 ${batchId}）的回复。`,
    `若对方表示同意/确认/签单，应把结论回执发给 ${fromMxid}。`,
  ].join('\n');
}
