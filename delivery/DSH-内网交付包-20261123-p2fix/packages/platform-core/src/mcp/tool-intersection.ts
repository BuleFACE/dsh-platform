/**
 * 三级工具交集：平台允许集 ∩ 插件声明集 ∩ 令牌授权集。
 * 在网关侧计算，结果用于注册到该会话可调用的工具；未进入交集的工具列入 excluded。
 */

export interface ToolIntersection {
  allowed: string[];
  /** 出现在任一集合但未进入三级交集的工具 */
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
