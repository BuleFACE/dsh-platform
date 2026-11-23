/**
 * mnemon 记忆端口：网关 MemoryPort 的正式实现。
 * 写入/召回全部委托 DshMnemonClient，端口本身不直连任何后端记忆库。
 *
 * BLK-5：后端（mnemon / mem0）返回的 `scope / scopeId` 标签视为**不可信输入**，
 * 端口层按调用 ctx 做作用域白名单复核；越界条目直接丢弃并经审计 sink 留痕，
 * 不信任后端自报的作用域。
 */
import type { Scope, ScopeContext } from '../../fourlib/fourlib.types.js';
import type { MemoryPort, MemoryRecallHit, MemoryWrite } from '../ports.js';
import type { DshMnemonClient } from './mnemon-client.js';
import { NOOP_GATEWAY_AUDIT_SINK, type GatewayAuditSink } from '../audit-sink.js';

/** 命中条目作用域是否落在调用 ctx 可见范围内；后端 scope 标签不可信，未知作用域一律拒绝。 */
export function isHitInScope(
  hit: { scope: Scope; scopeId: string | null },
  ctx: ScopeContext,
): boolean {
  switch (hit.scope) {
    case 'user':
      return Boolean(ctx.userId && hit.scopeId === ctx.userId);
    case 'assistant':
      return Boolean(ctx.assistantId && hit.scopeId === ctx.assistantId);
    case 'project':
      return Boolean(ctx.projectId && hit.scopeId === ctx.projectId);
    case 'platform':
      return hit.scopeId === null;
    default:
      return false;
  }
}

export class MnemonMemoryPort implements MemoryPort {
  constructor(
    private readonly client: DshMnemonClient,
    private readonly sink: GatewayAuditSink = NOOP_GATEWAY_AUDIT_SINK,
  ) {}

  async add(ctx: ScopeContext, entry: MemoryWrite): Promise<void> {
    await this.client.add(ctx, entry);
  }

  async recall(ctx: ScopeContext, query: string, limit = 10): Promise<MemoryRecallHit[]> {
    const hits = await this.client.recall(ctx, query, limit);
    const allowed: MemoryRecallHit[] = [];
    for (const hit of hits) {
      if (isHitInScope(hit, ctx)) {
        allowed.push({ ...hit, source: 'mnemon' as const });
        continue;
      }
      // 越界命中：丢弃并审计；不把后端自报作用域带入模型上下文。
      await this.sink.record({
        actor: ctx.userId?.trim() || 'anonymous',
        scope: hit.scope,
        action: 'fourlib.memory.recall.rejected',
        resourceType: 'memory',
        resourceId: hit.scopeId ?? undefined,
        status: 'failure',
        payload: {
          key: hit.key,
          hitScope: hit.scope,
          hitScopeId: hit.scopeId,
          ctx,
        },
      });
    }
    return allowed.slice(0, limit);
  }
}
