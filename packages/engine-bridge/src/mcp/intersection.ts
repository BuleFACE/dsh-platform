/**
 * 三级工具交集（移植自 platform-core/src/mcp/tool-intersection.ts）：
 * 平台允许集 ∩ 插件声明集 ∩ 令牌授权集。
 */

export interface ToolIntersection {
  allowed: string[];
  excluded: string[];
}

function toSet(items: string[]): Set<string> {
  return new Set(items.filter((t) => typeof t === 'string' && t.trim() !== ''));
}

export function intersectTools(
  platformAllow: string[],
  pluginDeclared: string[],
  tokenAuthorized: string[],
): ToolIntersection {
  const platform = toSet(platformAllow);
  const plugin = toSet(pluginDeclared);
  const token = toSet(tokenAuthorized);

  const allowed = [...platform].filter((t) => plugin.has(t) && token.has(t)).sort();
  const union = new Set([...platform, ...plugin, ...token]);
  const allowedSet = new Set(allowed);
  const excluded = [...union].filter((t) => !allowedSet.has(t)).sort();

  return { allowed, excluded };
}
