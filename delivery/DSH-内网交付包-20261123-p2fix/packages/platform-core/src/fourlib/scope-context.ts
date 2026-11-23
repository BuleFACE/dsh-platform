/**
 * 上下文 → 作用域层映射。
 *
 * 可见层固定按优先级 user → assistant → project → platform 展开；
 * 上下文缺失的 actor（如未传 assistantId）跳过对应层；platform 层恒在。
 */
import type { Scope, ScopeContext } from './fourlib.types.js';

export interface ContextLayer {
  scope: Scope;
  scopeId: string | null;
}

export function contextLayers(context: ScopeContext): ContextLayer[] {
  const layers: ContextLayer[] = [];
  if (context.userId && context.userId.trim() !== '') {
    layers.push({ scope: 'user', scopeId: context.userId.trim() });
  }
  if (context.assistantId && context.assistantId.trim() !== '') {
    layers.push({ scope: 'assistant', scopeId: context.assistantId.trim() });
  }
  if (context.projectId && context.projectId.trim() !== '') {
    layers.push({ scope: 'project', scopeId: context.projectId.trim() });
  }
  layers.push({ scope: 'platform', scopeId: null });
  return layers;
}
