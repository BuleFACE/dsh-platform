/**
 * MCP 工具暴露名命名空间（issue #453）。
 *
 * 移植自 platform-core/src/mcp/tool-namespace.ts，**两包同形**：同一绑定记录在平台侧与桥侧
 * 必须算出逐字符相同的暴露名，否则 patch 与 bridge 各说一套。
 *
 * 暴露名形态：`<connectionId>__<tool>`。
 *
 * 分隔符选型依据（为何不用 `/`）：
 * - 平台安全策略把 `/`、`\` 当路径穿越字符一律拒绝（`mcp/fragment.ts` `tokenRefInNamespace`
 *   的 `/[\\/]/.test(ref)` 一段），同一模块用 `/` 作命名空间分隔符与该策略自相矛盾，
 *   且 `mcp/README.md` 的 tokenRef 段边界口径同样把 `/` 列为拒绝字符；
 * - 模型侧工具名正则 `^[a-zA-Z0-9_-]{1,64}$`（Anthropic tool 定义）不接受 `/`；
 *   MCP 工具最终要作为模型 tools 出现，`/` 在下游必被拒；
 * - MCP 协议 schema 本身不限制工具名字符（2025-06-18 `Tool.name: string`，无 pattern），
 *   所以 `/` 在协议层合法、但不可用作暴露名分隔符 —— 判据看下游与平台自有策略；
 * - 平台基线既有命名约定本就是双下划线 `mcp__<server>__<tool>`
 *   （`docs/baseline/开放接口-总体设计-v1.1.md` 工具命名与可见性一节、
 *   `docs/baseline/用户插件市场与插件管理-设计-v1.md` serverName 正则 `[A-Za-z0-9_-]{1,32}`）；
 * - `:` 已被 tokenRef 命名空间（`mcp:<handle>`）占用；`.` 已被平台内建工具（`task.create`）占用。
 *
 * 稳定性：`<connectionId>` 只由连接的不可变键推导（端点），**不取可改的 `name`**，
 * 因此改连接显示名不会改变暴露名。
 */
import { createHash } from 'node:crypto';

/** 暴露名分隔符：双下划线（理由见文件头）。 */
export const TOOL_NAMESPACE_SEPARATOR = '__';

/** 模型侧工具名硬上限（Anthropic `^[a-zA-Z0-9_-]{1,64}$`）；超出即拒，不做静默截断。 */
export const MAX_EXPOSED_TOOL_NAME_LENGTH = 64;

/** 连接稳定标识字符集与长度：`mcp_<ULID>`（30 字符）/ `conn_<12hex>`（17 字符）均命中。 */
const CONNECTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/** 原始工具名单段字符集（沿用 `patch-synth` 既有 TOOL_RE 口径，不扩不缩）。 */
const RAW_TOOL_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** 命名空间校验失败：调用方归一为 400 / 403，不把内部细节抛给终端。 */
export class ToolNamespaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolNamespaceError';
  }
}

/**
 * 由不可变端点推导连接稳定标识。
 *
 * 只吃 `server`（片段 endpoint / 绑定记录的 server），不吃连接显示名：
 * 改名不改前缀由此保证。命名风格与既有 `serverHandle` 的 digest 取段一致（12 位 hex）。
 */
export function defaultConnectionId(server: string): string {
  if (typeof server !== 'string' || server.trim() === '') {
    throw new ToolNamespaceError('连接端点为空，无法推导 connectionId');
  }
  const digest = createHash('sha256').update(server, 'utf8').digest('hex').slice(0, 12);
  return `conn_${digest}`;
}

/** 连接标识校验：非空、字符集、长度、不得含分隔符与穿越字符；通过则原样返回。 */
export function assertConnectionId(connectionId: string): string {
  if (typeof connectionId !== 'string' || connectionId.trim() === '') {
    throw new ToolNamespaceError('connectionId 不能为空');
  }
  if (/[\\/\s]/.test(connectionId)) {
    throw new ToolNamespaceError(`connectionId 含非法字符（/ \\ 空白）: ${connectionId}`);
  }
  if (connectionId.includes('..')) {
    throw new ToolNamespaceError(`connectionId 含穿越段: ${connectionId}`);
  }
  if (connectionId.includes(TOOL_NAMESPACE_SEPARATOR)) {
    throw new ToolNamespaceError(`connectionId 不得含分隔符 ${TOOL_NAMESPACE_SEPARATOR}: ${connectionId}`);
  }
  if (!CONNECTION_ID_RE.test(connectionId)) {
    throw new ToolNamespaceError(`connectionId 字符集或长度非法: ${connectionId}`);
  }
  return connectionId;
}

/** 原始工具名单段校验：拒绝空串、穿越字符、分隔符与超长；不做任何归一。 */
export function assertRawToolName(tool: string): string {
  if (typeof tool !== 'string' || tool.trim() === '') {
    throw new ToolNamespaceError('工具名不能为空');
  }
  if (/[\\/\s]/.test(tool)) {
    throw new ToolNamespaceError(`工具名含非法字符（/ \\ 空白）: ${tool}`);
  }
  if (tool.includes('..')) {
    throw new ToolNamespaceError(`工具名含穿越段: ${tool}`);
  }
  if (tool.includes(TOOL_NAMESPACE_SEPARATOR)) {
    // 分隔符保留给命名空间：原始名含它会让暴露名无法唯一反解。
    throw new ToolNamespaceError(`工具名不得含命名空间分隔符 ${TOOL_NAMESPACE_SEPARATOR}: ${tool}`);
  }
  if (!RAW_TOOL_RE.test(tool)) {
    throw new ToolNamespaceError(`工具名含非法字符: ${tool}`);
  }
  return tool;
}

/** 原始名 → 暴露名。 */
export function qualifyToolName(connectionId: string, tool: string): string {
  const id = assertConnectionId(connectionId);
  const raw = assertRawToolName(tool);
  const exposed = `${id}${TOOL_NAMESPACE_SEPARATOR}${raw}`;
  if (exposed.length > MAX_EXPOSED_TOOL_NAME_LENGTH) {
    throw new ToolNamespaceError(
      `暴露名超长（>${MAX_EXPOSED_TOOL_NAME_LENGTH}）: ${exposed}（${exposed.length} 字符）`,
    );
  }
  return exposed;
}

/** 暴露名反解：前缀必须命中本连接的稳定标识，余段按原始名规则复核。 */
export function splitExposedToolName(connectionId: string, exposed: string): string {
  const id = assertConnectionId(connectionId);
  const prefix = `${id}${TOOL_NAMESPACE_SEPARATOR}`;
  if (typeof exposed !== 'string' || !exposed.startsWith(prefix)) {
    throw new ToolNamespaceError(`暴露名不属于连接 ${id}: ${String(exposed)}`);
  }
  return assertRawToolName(exposed.slice(prefix.length));
}

/**
 * 容忍两种输入的归一：已是本连接暴露名 → 反解；否则整体视为原始名 → 加前缀。
 *
 * 由此 bind 记录里的历史原始名、`requestedTools` 里的原始名或暴露名三条路径
 * 都收敛到同一暴露名，不需要在记录里存第二份字段。
 */
export function normalizeExposedToolName(
  connectionId: string,
  value: string,
): { connectionId: string; raw: string; exposed: string } {
  const id = assertConnectionId(connectionId);
  const prefix = `${id}${TOOL_NAMESPACE_SEPARATOR}`;
  const raw =
    typeof value === 'string' && value.startsWith(prefix)
      ? splitExposedToolName(id, value)
      : assertRawToolName(value);
  return { connectionId: id, raw, exposed: qualifyToolName(id, raw) };
}

/** 同会话内暴露名重复检测：返回重复的暴露名（插入序稳定，便于断言）。 */
export function findDuplicateExposedTools(
  groups: { connectionId: string; tools: string[] }[],
): string[] {
  const seen = new Map<string, number>();
  const dup: string[] = [];
  for (const group of groups) {
    for (const tool of group.tools) {
      const exposed = qualifyToolName(group.connectionId, tool);
      const hit = (seen.get(exposed) ?? 0) + 1;
      seen.set(exposed, hit);
      if (hit === 2) dup.push(exposed);
    }
  }
  return dup;
}

/**
 * 跨连接同名原始工具清单（信息性，不拒绝）。
 *
 * 带前缀后同名原始工具不再混淆；这份清单只进审计 / manifest，供排查「两个连接都叫 search」。
 */
export function findRawNameCollisions(
  groups: { connectionId: string; tools: string[] }[],
): { tool: string; connectionIds: string[] }[] {
  const byTool = new Map<string, Set<string>>();
  for (const group of groups) {
    for (const tool of group.tools) {
      const set = byTool.get(tool) ?? new Set<string>();
      set.add(group.connectionId);
      byTool.set(tool, set);
    }
  }
  const collisions: { tool: string; connectionIds: string[] }[] = [];
  for (const [tool, ids] of byTool) {
    if (ids.size > 1) collisions.push({ tool, connectionIds: [...ids].sort() });
  }
  return collisions.sort((a, b) => a.tool.localeCompare(b.tool));
}
