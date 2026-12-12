/**
 * 跨作用域检索合并。
 *
 * 合并口径（与模块 README 一致）：
 * 1. 顺序：user → assistant → project → platform（高优先级在前）；
 * 2. 同层去重：同一作用域内同 key 只取一条（存储底座唯一约束保证，此处再防御一次）；
 * 3. 跨层冲突：同 key 出现在多个层且 value 不一致时，双方（各方层）全部保留，
 *    打 `conflict` 标记并记录来源 scope，不静默覆盖；value 一致记 `unique`；
 * 4. `active` 取最高优先级层的资源，供消费方直接使用；`conflicts` 为全部冲突条目。
 */
import type {
  FourLibResource,
  MergedEntry,
  MergedLayerEntry,
  MergedResult,
  ResourceType,
  ScopeContext,
} from './fourlib.types.js';
import type { FourLibProvider } from './provider.js';
import { contextLayers } from './scope-context.js';

export async function mergeResources(
  provider: FourLibProvider,
  resourceType: ResourceType,
  context: ScopeContext,
): Promise<MergedResult> {
  const layers = contextLayers(context);
  const byKey = new Map<string, MergedLayerEntry[]>();

  for (const layer of layers) {
    const rows = await provider.list({
      resourceType,
      scope: layer.scope,
      scopeId: layer.scopeId,
      // 租户维度（B35-I13）：请求上下文带了组织就显式透传，让读谓词用请求所属组织而不是实例绑定值。
      // 上下文没有组织时**不传**（undefined）交给 provider 实例绑定的部署级组织兜底；
      // 刻意不传显式 null —— 显式 null 是「只看未绑定组织存量行」的管理口径（见 provider.resolveOrgId），
      // 请求级读链路用它会把线上读全打成空集。
      ...(layer.orgId === null ? {} : { orgId: layer.orgId }),
    });
    const seenInLayer = new Set<string>();
    for (const row of rows) {
      // 同层去重：同 key 只取第一条
      if (seenInLayer.has(row.key)) continue;
      seenInLayer.add(row.key);
      const existing = byKey.get(row.key);
      const entry: MergedLayerEntry = { scope: layer.scope, resource: row };
      if (existing) {
        existing.push(entry);
      } else {
        byKey.set(row.key, [entry]);
      }
    }
  }

  const entries: MergedEntry[] = [];
  const conflicts: MergedEntry[] = [];
  for (const [key, layerEntries] of byKey) {
    const values = new Set(layerEntries.map((e) => e.resource.value));
    const status = values.size > 1 ? 'conflict' : 'unique';
    const active: FourLibResource = layerEntries[0]?.resource as FourLibResource;
    const merged: MergedEntry = { key, status, layers: layerEntries, active };
    entries.push(merged);
    if (status === 'conflict') conflicts.push(merged);
  }

  return { resourceType, context, entries, conflicts };
}
