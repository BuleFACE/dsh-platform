/**
 * 三级工具交集（移植自 platform-core/src/mcp/tool-intersection.ts）：
 * 平台允许集 ∩ 插件声明集 ∩ 令牌授权集。
 *
 * 交集按**原始工具名**判定；对外暴露名在 `intersectAndNamespace` 里加连接稳定前缀（issue #453）。
 */
import { assertConnectionId, qualifyToolName } from './tool-namespace.js';

export interface ToolIntersection {
  allowed: string[];
  excluded: string[];
}

/** 带命名空间的交集结果：原始名判定，暴露名对外。 */
export interface NamespacedToolIntersection extends ToolIntersection {
  connectionId: string;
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
 * 交集 + 命名空间（与 platform-core 同形）：判定用原始名，输出同时给原始名与暴露名。
 * 前缀非法（`/`、`\`、空白、空段、`..`、超长）抛 `ToolNamespaceError`，由调用方 fail-closed。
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
