/**
 * 参数（param）按作用域过滤与优先级解析。
 *
 * 口径：
 * - 解析顺序 user → assistant → project → platform；
 * - 高优先 scope 覆盖低优先：同一 key 先遇到的高层取值胜出，低层同名参数不覆盖；
 * - 缺省回退：高层没有该 key 时，回退到下一层，直到 platform；platform 也没有则该 key 缺席；
 * - 解析结果只含当前上下文可见层的参数，不携带其他用户/项目的参数。
 */
import type { ResolvedParam, ScopeContext } from './fourlib.types.js';
import type { FourLibProvider } from './provider.js';
import { contextLayers } from './scope-context.js';

export async function resolveParams(
  provider: FourLibProvider,
  context: ScopeContext,
): Promise<Map<string, ResolvedParam>> {
  const resolved = new Map<string, ResolvedParam>();
  const layers = contextLayers(context);

  for (const layer of layers) {
    // 租户维度（B35-I13）口径同 merge.ts：有请求组织就透传，没有则回落到 provider 实例绑定的
    // 部署级组织；不传显式 null（那会把读链路限定到未绑定组织的存量行）。
    const rows = await provider.list({
      resourceType: 'param',
      scope: layer.scope,
      scopeId: layer.scopeId,
      ...(layer.orgId === null ? {} : { orgId: layer.orgId }),
    });
    for (const row of rows) {
      if (resolved.has(row.key)) continue; // 高优先层已占坑，低层不覆盖
      resolved.set(row.key, {
        key: row.key,
        value: row.value,
        scope: row.scope,
        scopeId: row.scopeId,
      });
    }
  }

  return resolved;
}
