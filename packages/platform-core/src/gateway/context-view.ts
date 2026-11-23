/**
 * 上下文视图装配：按 user → assistant → project → platform 合并四库，输出只读视图对象。
 *
 * 视图仅用于送入模型/会话层：标出 conflict 与来源 scope，不落库、不回写任何 Mongo。
 */
import type { MergedEntry, ResolvedParam, Scope, ScopeContext } from '../fourlib/fourlib.types.js';
import type { FourLibGateway, MemoryRecallHit } from './ports.js';

export interface ContextViewConflict {
  key: string;
  layers: Array<{ scope: Scope; scopeId: string | null }>;
}

export interface ContextView {
  context: ScopeContext;
  memory: MemoryRecallHit[];
  knowledge: MergedEntry[];
  rules: MergedEntry[];
  params: ResolvedParam[];
  conflicts: ContextViewConflict[];
}

function collectConflicts(entries: MergedEntry[]): ContextViewConflict[] {
  return entries
    .filter((e) => e.status === 'conflict')
    .map((e) => ({
      key: e.key,
      layers: e.layers.map((l) => ({ scope: l.scope, scopeId: l.resource.scopeId })),
    }));
}

export async function assembleContextView(gateway: FourLibGateway, ctx: ScopeContext): Promise<ContextView> {
  const [memory, knowledge, rules, paramsMap] = await Promise.all([
    gateway.memory.recall(ctx, ''),
    gateway.knowledge.list(ctx),
    gateway.rule.list(ctx),
    gateway.param.resolve(ctx),
  ]);
  const params = [...paramsMap.values()];

  return {
    context: ctx,
    memory,
    knowledge,
    rules,
    params,
    conflicts: [...collectConflicts(knowledge), ...collectConflicts(rules)],
  };
}
