import type { AuditService } from '../audit/audit.service.js';
import type { AllocateRequest, EngineResolver, ResolvedEngine } from './resolver.js';

/**
 * 调度调用审计包装：在不改变 resolver 协议的前提下，
 * 把 allocate / release 写入审计（成功/失败 + 耗时 + sessionId）。
 * 审计失败由 AuditService 内部降级，不影响分配/释放主流程。
 */
export class AuditingResolver implements EngineResolver {
  readonly kind: string;

  constructor(
    private readonly inner: EngineResolver,
    private readonly audit: AuditService,
  ) {
    this.kind = inner.kind;
  }

  async resolve(request: AllocateRequest): Promise<ResolvedEngine> {
    const start = Date.now();
    try {
      const resolved = await this.inner.resolve(request);
      await this.audit.record({
        actor: 'platform',
        scope: 'platform',
        action: 'scheduler.allocate',
        resourceType: 'engine-instance',
        resourceId: resolved.engineUrl,
        sessionId: request.sessionId,
        status: 'success',
        latencyMs: Date.now() - start,
        payload: { pod: resolved.pod, created: resolved.created, workspaceGeneration: resolved.workspaceGeneration },
      });
      return resolved;
    } catch (error) {
      await this.audit.record({
        actor: 'platform',
        scope: 'platform',
        action: 'scheduler.allocate',
        sessionId: request.sessionId,
        status: 'failure',
        latencyMs: Date.now() - start,
        payload: { error: String(error instanceof Error ? error.message : error) },
      });
      throw error;
    }
  }

  async release(sessionId: string): Promise<void> {
    const start = Date.now();
    try {
      await this.inner.release(sessionId);
      await this.audit.record({
        actor: 'platform',
        scope: 'platform',
        action: 'scheduler.release',
        resourceType: 'engine-instance',
        sessionId,
        status: 'success',
        latencyMs: Date.now() - start,
      });
    } catch (error) {
      await this.audit.record({
        actor: 'platform',
        scope: 'platform',
        action: 'scheduler.release',
        sessionId,
        status: 'failure',
        latencyMs: Date.now() - start,
        payload: { error: String(error instanceof Error ? error.message : error) },
      });
      throw error;
    }
  }

  async markBusy(sessionId: string, busy: boolean, ttlSeconds?: number): Promise<void> {
    const start = Date.now();
    try {
      await this.inner.markBusy(sessionId, busy, ttlSeconds);
      await this.audit.record({
        actor: 'platform',
        scope: 'platform',
        action: 'scheduler.busy',
        resourceType: 'engine-instance',
        sessionId,
        status: 'success',
        latencyMs: Date.now() - start,
        payload: { busy, ...(ttlSeconds ? { ttlSeconds } : {}) },
      });
    } catch (error) {
      await this.audit.record({
        actor: 'platform',
        scope: 'platform',
        action: 'scheduler.busy',
        sessionId,
        status: 'failure',
        latencyMs: Date.now() - start,
        payload: { busy, error: String(error instanceof Error ? error.message : error) },
      });
      throw error;
    }
  }
}
