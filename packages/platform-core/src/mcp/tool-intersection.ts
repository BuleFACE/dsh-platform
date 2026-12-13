/**
 * 三级工具交集：平台允许集 ∩ 插件声明集 ∩ 令牌授权集。
 * 在网关侧计算，结果用于注册到该会话可调用的工具；未进入交集的工具列入 excluded。
 *
 * 交集本身按**原始工具名**判定（线上 `tools/call` 用原始名）；对外暴露名在
 * `intersectAndNamespace` 里按连接稳定标识加前缀，两层不混（issue #453）。
 */
import { assertConnectionId, qualifyToolName } from './tool-namespace.js';

export interface ToolIntersection {
  allowed: string[];
  /** 出现在任一集合但未进入三级交集的工具 */
  excluded: string[];
}

/** 带命名空间的交集结果：原始名判定，暴露名对外。 */
export interface NamespacedToolIntersection extends ToolIntersection {
  /** 本次交集所属连接的稳定标识（改名不改值）。 */
  connectionId: string;
  /** 暴露名 `<connectionId>__<tool>`，与 `allowed` 同序一一对应。 */
  exposed: string[];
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

/**
 * 交集 + 命名空间：判定仍用原始名，输出同时给原始名（线上调用）与暴露名（对外）。
 *
 * 前缀非法（含 `/`、`\`、空白、空段、`..`，或超长）在此抛 `ToolNamespaceError`，
 * 由绑定层归一为拒绝绑定 —— fail-closed，不产出半截授权。
 */
export function intersectAndNamespace(
  platformAllow: string[],
  pluginDeclared: string[],
  tokenAuthorized: string[],
  connectionId: string,
): NamespacedToolIntersection {
  const id = assertConnectionId(connectionId);
  const base = intersectTools(platformAllow, pluginDeclared, tokenAuthorized);
  const exposed = base.allowed.map((tool) => qualifyToolName(id, tool));
  return { ...base, connectionId: id, exposed };
}
