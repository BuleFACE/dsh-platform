/**
 * 上下文 → 作用域层映射。
 *
 * 可见层固定按优先级 user → assistant → project → platform 展开；
 * 上下文缺失的 actor（如未传 assistantId）跳过对应层；platform 层恒在。
 *
 * 每层都带 orgId（B35-I10）：租户维度不是第五个作用域，而是四个作用域之上的公共前缀，
 * 因此四层携带同一个 orgId —— 组织边界不允许「换层就换租户」，否则 platform 层会成为
 * 跨租户的公共后门。缺省时 orgId 为 null（未绑定组织），与库里的 NULL 行对齐。
 */
import type { Scope, ScopeContext } from './fourlib.types.js';
import { normalizeOrgId } from './fourlib.types.js';

export interface ContextLayer {
  scope: Scope;
  scopeId: string | null;
  /** 该层取数时的租户谓词；null = 未绑定组织，只命中 org_id IS NULL 的行 */
  orgId: string | null;
}

export function contextLayers(context: ScopeContext): ContextLayer[] {
  const orgId = normalizeOrgId(context.orgId);
  const layers: ContextLayer[] = [];
  if (context.userId && context.userId.trim() !== '') {
    layers.push({ scope: 'user', scopeId: context.userId.trim(), orgId });
  }
  if (context.assistantId && context.assistantId.trim() !== '') {
    layers.push({ scope: 'assistant', scopeId: context.assistantId.trim(), orgId });
  }
  if (context.projectId && context.projectId.trim() !== '') {
    layers.push({ scope: 'project', scopeId: context.projectId.trim(), orgId });
  }
  layers.push({ scope: 'platform', scopeId: null, orgId });
  return layers;
}
