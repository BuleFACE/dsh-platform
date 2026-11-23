/**
 * 基于 fourlib 内存仓库的端口适配器（mock / 本地形态）。
 *
 * knowledge / rule / param 直接复用 FourLibService 的跨层合并与参数解析；
 * memory 的 fourlib 适配器仅作本地 mock，生产装配走 mnemon 端口（见 ./memory/mnemon-memory-port.ts），
 * 记忆写入/召回在正式链路上一律经 dsh-mnemon。
 */
import type { FourLibService } from '../fourlib/fourlib.service.js';
import type { MergedEntry, ResolvedParam, ScopeContext } from '../fourlib/fourlib.types.js';
import type { KnowledgePort, MemoryPort, MemoryRecallHit, MemoryWrite, ParamPort, RulePort } from './ports.js';

export class FourLibKnowledgePort implements KnowledgePort {
  constructor(private readonly fourlib: FourLibService) {}

  async list(ctx: ScopeContext): Promise<MergedEntry[]> {
    const merged = await this.fourlib.merge('knowledge', ctx);
    return merged.entries;
  }
}

export class FourLibRulePort implements RulePort {
  constructor(private readonly fourlib: FourLibService) {}

  async list(ctx: ScopeContext): Promise<MergedEntry[]> {
    const merged = await this.fourlib.merge('rule', ctx);
    return merged.entries;
  }
}

export class FourLibParamPort implements ParamPort {
  constructor(private readonly fourlib: FourLibService) {}

  resolve(ctx: ScopeContext): Promise<Map<string, ResolvedParam>> {
    return this.fourlib.resolveParams(ctx);
  }
}

/** 本地 mock 记忆端口：直写 fourlib 内存仓库；仅供本地/单测，不作为正式记忆通路 */
export class LocalFourLibMemoryPort implements MemoryPort {
  constructor(private readonly fourlib: FourLibService) {}

  async add(ctx: ScopeContext, entry: MemoryWrite): Promise<void> {
    const scopeId = ctx.userId ?? null;
    await this.fourlib.upsert({
      resourceType: 'memory',
      scope: scopeId ? 'user' : 'platform',
      scopeId,
      key: entry.key,
      value: entry.value,
      ...(entry.label !== undefined ? { label: entry.label } : {}),
      ...(entry.payload !== undefined ? { payload: entry.payload } : {}),
    });
  }

  async recall(ctx: ScopeContext, query: string, limit = 10): Promise<MemoryRecallHit[]> {
    const merged = await this.fourlib.merge('memory', ctx);
    const q = query.trim().toLowerCase();
    const hits: MemoryRecallHit[] = merged.entries
      .filter((e) => q === '' || e.key.toLowerCase().includes(q) || e.active.value.toLowerCase().includes(q))
      .map((e) => ({
        key: e.key,
        value: e.active.value,
        scope: e.active.scope,
        scopeId: e.active.scopeId,
        source: 'mnemon' as const,
      }));
    return hits.slice(0, limit);
  }
}
