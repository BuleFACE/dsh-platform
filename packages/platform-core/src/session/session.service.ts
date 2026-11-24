import { Inject, Injectable } from '@nestjs/common';
import { EngineError, type EngineAdapter, type EngineEvent, type SessionHandle, type SessionOpenRequest, type TurnRequest } from '@dsh/shared';
import { AuditService } from '../audit/audit.service.js';
import { ENGINE_ADAPTER } from '../engine/engine.module.js';

/**
 * 平台侧会话服务：对适配器原语做登记、审计与幂等封装。
 * - open/close/stream 对应内部 REST 控制器；
 * - close 幂等：重复关闭不抛错；
 * - 生命周期事件写入审计，便于按 sessionId 串起一次门户请求的完整链路。
 */
@Injectable()
export class SessionService {
  private readonly handles = new Map<string, SessionHandle>();

  constructor(
    @Inject(ENGINE_ADAPTER) private readonly adapter: EngineAdapter,
    private readonly audit: AuditService,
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
    }
  }

  async *stream(sessionId: string, turn: TurnRequest, signal?: AbortSignal): AsyncIterable<EngineEvent> {
    const handle = this.handles.get(sessionId);
    if (!handle) {
      throw new EngineError('SESSION_CLOSED', `会话 ${sessionId} 已关闭`, false);
    }
    const start = Date.now();
    let status: 'success' | 'failure' = 'success';
    let errorCode: string | undefined;
    let errorMessage: string | undefined;
    try {
      for await (const event of this.adapter.streamTurn(handle, turn, signal)) {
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
