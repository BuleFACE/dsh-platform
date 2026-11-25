import { Inject, Injectable, Optional } from '@nestjs/common';
import { EngineError, type EngineAdapter, type EngineEvent, type SessionHandle, type SessionOpenRequest, type TurnRequest } from '@dsh/shared';
import { AuditService } from '../audit/audit.service.js';
import { ENGINE_ADAPTER } from '../engine/engine.module.js';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { FOURLIB_GATEWAY } from '../gateway/gateway.module.js';
import { assembleContextView, type ContextView } from '../gateway/context-view.js';
import { compressView } from '../gateway/compressor.js';
import { renderContextPrompt } from '../gateway/context-prompt.js';
import type { FourLibGateway } from '../gateway/ports.js';
import type { Scope } from '../fourlib/fourlib.types.js';
import { synthesizePatch } from '../mcp/patch-synth.js';
import { MCP_BIND_STORE } from '../mcp/mcp.module.js';
import type { SessionBindRecord, SessionBindStore } from '../mcp/bind.js';
import { principalsMatch } from './principal.js';

/** 会话级预设档案：open 时从请求 metadata 落库（进程内，跟随句柄生命周期）。 */
interface SessionProfile {
  presetId?: string;
  /** 预设工具白名单；"*"=不收敛；[]=收敛为空；显式清单=交集收敛。 */
  tools?: string[];
  /** 预设允许的四库作用域组合；缺省 = 不收敛。 */
  fourlibScope?: Scope[];
}

/** 按预设 fourlibScope 过滤上下文视图：越界作用域条目/层丢弃；platform 恒在白名单内时保留。 */
function filterViewByScope(view: ContextView, allowed: Scope[]): ContextView {
  const allow = new Set(allowed);
  return {
    ...view,
    memory: view.memory.filter((hit) => allow.has(hit.scope)),
    knowledge: view.knowledge
      .map((entry) => ({
        ...entry,
        layers: entry.layers.filter((layer) => allow.has(layer.scope)),
      }))
      .filter((entry) => allow.has(entry.active.scope)),
    rules: view.rules
      .map((entry) => ({
        ...entry,
        layers: entry.layers.filter((layer) => allow.has(layer.scope)),
      }))
      .filter((entry) => allow.has(entry.active.scope)),
    params: view.params.filter((param) => allow.has(param.scope)),
  };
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
  /** 会话级预设档案（进程内；close 时摘除）。 */
  private readonly profiles = new Map<string, SessionProfile>();
  /** conversation_id → { sessionId, principal } 映射（门户会话关联；归属主体校验，close 时摘除）。 */
  private readonly conversationIndex = new Map<string, { sessionId: string; principal: string }>();

  constructor(
    @Inject(ENGINE_ADAPTER) private readonly adapter: EngineAdapter,
    private readonly audit: AuditService,
    @Optional() @Inject(PLATFORM_CONFIG) private readonly config?: PlatformConfig,
    @Optional() @Inject(FOURLIB_GATEWAY) private readonly gateway?: FourLibGateway,
    @Optional() @Inject(MCP_BIND_STORE) private readonly bindStore?: SessionBindStore,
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
    this.indexProfile(handle.sessionId, request);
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
    return handle;
  }

  /** 从 open 请求 metadata 落会话档案（预设标识 / 工具白名单 / 四库作用域）与 conversation 映射。 */
  private indexProfile(sessionId: string, request: SessionOpenRequest): void {
    const metadata = request.metadata ?? {};
    const presetId = typeof metadata.presetId === 'string' && metadata.presetId.trim() ? metadata.presetId.trim() : undefined;
    const fourlibScope = Array.isArray(metadata.fourlibScope) ? (metadata.fourlibScope as Scope[]) : undefined;
    const presetTools = Array.isArray(metadata.presetTools) ? (metadata.presetTools as string[]) : undefined;
    if (presetId || fourlibScope || presetTools) {
      this.profiles.set(sessionId, {
        ...(presetId ? { presetId } : {}),
        ...(fourlibScope ? { fourlibScope } : {}),
        ...(presetTools ? { tools: presetTools } : {}),
      });
    }
    const conversationId =
      typeof metadata.conversation_id === 'string' && metadata.conversation_id.trim()
        ? metadata.conversation_id.trim()
        : typeof request.labels?.conversationId === 'string'
          ? request.labels.conversationId.trim()
          : undefined;
    if (conversationId) this.conversationIndex.set(conversationId, { sessionId, principal: request.userId });
  }

  /**
   * 按 conversation_id 反查会话 id；**仅限归属主体**：跨主体一律视为无映射，返回 undefined。
   * `principal` 兼容裸 `<id>` 或 `user:<id>` 写法（见 `principal.ts`）。
   */
  getSessionByConversation(conversationId: string, principal: string): string | undefined {
    const entry = this.conversationIndex.get(conversationId);
    if (!entry || !principalsMatch(entry.principal, principal)) return undefined;
    return entry.sessionId;
  }

  /** 按主体列出已登记句柄（内部会话台账用；主体归一匹配，拷贝避免外部回写）。 */
  listHandlesByPrincipal(principal: string): SessionHandle[] {
    return this.listHandles().filter((handle) => principalsMatch(handle.userId, principal));
  }

  /** 预设工具白名单收敛绑定记录；[] 收敛为空返回 undefined，"*" 原样返回。 */
  private convergeByPresetTools(record: SessionBindRecord, tools?: string[]): SessionBindRecord | undefined {
    if (!Array.isArray(tools)) return record;
    if (tools.length === 0) return undefined;
    if (tools.includes('*')) return record;
    const allow = new Set(tools);
    const plugins = record.plugins
      .map((p) => ({ ...p, allowedTools: p.allowedTools.filter((t) => allow.has(t)) }))
      .filter((p) => p.allowedTools.length > 0);
    return { ...record, plugins };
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
      this.profiles.delete(sessionId);
      for (const [conversationId, entry] of this.conversationIndex) {
        if (entry.sessionId === sessionId) this.conversationIndex.delete(conversationId);
      }
    }
  }

  /**
   * 每轮检索四库并注入 system prompt。失败不阻断对话（记录 gateway.context failure 审计），
   * 避免远端 401/5xx 把整个会话打死；成功/降级都必须可审计。
   */
  private async withContext(sessionId: string, handle: SessionHandle, turn: TurnRequest): Promise<TurnRequest> {
    if (!this.gateway) return turn;
    const ctx = {
      userId: handle.userId,
      ...(handle.projectId ? { projectId: handle.projectId } : {}),
    };
    try {
      const assembled = await assembleContextView(this.gateway, ctx);
      const profile = this.profiles.get(sessionId);
      const scopedView = profile?.fourlibScope && profile.fourlibScope.length > 0
        ? filterViewByScope(assembled, profile.fourlibScope)
        : assembled;
      const view = compressView(scopedView, this.config?.gateway.context ?? {});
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
        },
      });
      if (!prompt) return turn;
      return { ...turn, messages: [{ role: 'system', content: prompt }, ...turn.messages] };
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
      return turn;
    }
  }

  /**
   * CR-012：按平台侧最新绑定记录合成当轮 patch（`mcp/patch-synth` 产物），挂到 `TurnRequest.patch`
   * 随 turn 请求下传桥；无绑定记录时不附加，桥回退静态 base patch（契约 §4.3）。
   * 合成失败不阻断对话：落 failure 审计，本轮不带平台合成 patch（桥侧按自有记录 / base patch 兜底）。
   */
  private async withBindPatch(sessionId: string, handle: SessionHandle, turn: TurnRequest): Promise<TurnRequest> {
    if (!this.bindStore) return turn;
    const raw = this.bindStore.get(sessionId);
    if (!raw || raw.plugins.length === 0) return turn;
    // 预设工具白名单参与收敛："*" 不收敛；[] 收敛为空（不带 patch）；显式清单 = 绑定工具 ∩ 预设白名单。
    const profile = this.profiles.get(sessionId);
    const record = this.convergeByPresetTools(raw, profile?.tools);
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

  async *stream(sessionId: string, turn: TurnRequest, signal?: AbortSignal): AsyncIterable<EngineEvent> {
    const handle = this.handles.get(sessionId);
    if (!handle) {
      throw new EngineError('SESSION_CLOSED', `会话 ${sessionId} 已关闭`, false);
    }
    const turnWithContext = await this.withContext(sessionId, handle, turn);
    const turnWithPatch = await this.withBindPatch(sessionId, handle, turnWithContext);
    const start = Date.now();
    let status: 'success' | 'failure' = 'success';
    let errorCode: string | undefined;
    let errorMessage: string | undefined;
    try {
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
      await this.audit.record({
        actor: handle.userId,
        scope: 'user',
        action: 'session.turn',
        resourceType: 'session',
        resourceId: sessionId,
        sessionId,
        status,
        latencyMs: Date.now() - start,
        ...(errorCode ? { payload: { errorCode, errorMessage } } : {}),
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
    return existed;
  }
}
