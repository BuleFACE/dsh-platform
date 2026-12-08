/**
 * B32-I14a · 预设进程级补丁渲染器（预设 → profile 单向渲染；纯函数，不写盘、不读 env）。
 *
 * 契约来源：
 *   - 设计 v2 §3.8 预设渲染：沿用启动前从 Gitea 物化配置的既有链路；平台解析预设后下发进程级补丁，
 *     本批只做增量——预设 `plugins[]` 与 `mcp[]` 引用进入补丁渲染结果。
 *   - 背景定案：stdio SDK 形态没有预设入口，预设必须被渲染成进程级顶层 patch 行；
 *     per-turn 合成（`mcp/patch-synth.ts`）那套不算数。
 *
 * 三条硬口径：
 *   1. **纯函数、可复现**：同一输入两次渲染字节完全一致（含结尾换行），digest 稳定；
 *      不写盘、不读 env，不改 Gitea 物化链路（`mount/internal-preset.controller.ts` 不在本条范围）。
 *   2. **fail-closed 工具交集**：每个 MCP server 的预设白名单 ∩ 该 server tools/list 可用工具；
 *      交集为空即抛 `PRESET_TOOL_INTERSECT_EMPTY`，预设不可用于会话——不静默放行、不退化成「全部允许」。
 *   3. **只吃 published**：合成复用 `composePreset`，非 published 沿用其 `not-published` 语义；
 *      本模块不自造第二种渲染入口，也不自造第二种未发布错误码。
 *
 * 产物形状对齐仓内进程级渲染器（engine-bridge `profile-render.ts`）：`- insert:` 块下的新插件行；
 * 行约定沿用 `mcp/patch-synth.ts`：`yamlQuote`（JSON 引号转义）、ID 正则、按 id 排序。
 * 工具白名单与 tokenRef 只进注释与返回清单，明文令牌永不出现在 patch 文本里。
 */

import { createHash } from 'node:crypto';
import {
  composePreset,
  type ComposePresetInput,
  type ComposePresetOptions,
  type ComposedPlugin,
} from '../org/preset-composer.js';

/** 工具交集为空：预设不可用于会话（确定性错误码，调用方按 code 判定，不靠错误文本匹配）。 */
export const PRESET_TOOL_INTERSECT_EMPTY = 'PRESET_TOOL_INTERSECT_EMPTY' as const;
export type PresetRenderErrorCode = typeof PRESET_TOOL_INTERSECT_EMPTY;

export class PresetRenderError extends Error {
  constructor(
    readonly code: PresetRenderErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PresetRenderError';
  }
}

/** 每个 MCP server 的可用工具清单（来自登记连接 tools/list 探测结果）；键为预设声明的端点 URL。 */
export type AvailableToolsByServer = Readonly<Record<string, readonly string[]>>;

/** 渲染结果里的一条 MCP 行（进程级补丁行）。 */
export interface RenderedMcp {
  /** 稳定行 id（由 server URL 派生；不含时间戳 / 随机 / 序号漂移）。 */
  id: string;
  server: string;
  /** 交集后的工具白名单（已去重排序）。 */
  tools: string[];
  lazy: boolean;
  timeoutMs: number;
  tokenRef?: string;
}

/** 渲染结果里的一条插件行。 */
export interface RenderedPlugin {
  id: string;
  name: string;
  package: string;
  config: Record<string, unknown>;
}

export interface RenderPresetPatchResult {
  /** 进程级补丁 YAML 文本（`- insert:` 块；纯文本产物，不落盘，落盘归装配侧）。 */
  patchYaml: string;
  /** sha256(规范化 JSON) 全量 hex；同一输入两次渲染必相同。 */
  digest: string;
  /** 头部注释留痕用的 digest 前缀（前 12 位，对齐 patch-synth 惯例）。 */
  digestPrefix: string;
  mcp: RenderedMcp[];
  plugins: RenderedPlugin[];
  meta: { presetId: string; presetVersion: number; orgId: string };
}

/** 工具名合法字符集；与 `mcp/patch-synth.ts` 同一字符集（穿越字符在白名单校验层已拒绝，这里再兜一道）。 */
const TOOL_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

/** sha256 前 12 位：同一种子永远同一句柄（可复算比对），不含随机成分。 */
function sha12(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 12);
}

/** MCP 行 id / serverName：server URL 哈希派生；同一 URL 永远同一 id，跨进程重启可复算。 */
function mcpSlug(server: string): string {
  return sha12(server);
}

function assertTool(value: string): void {
  if (!TOOL_RE.test(value)) {
    throw new Error(`预设渲染: 工具名含非法字符: ${value}`);
  }
}

/** 白名单 ∩ 可用工具；去重、排序；可用清单里的非法字符项不进入交集（fail-closed）。 */
function intersectTools(whitelist: readonly string[], available: readonly string[]): string[] {
  const availableSet = new Set(available.filter((t) => TOOL_RE.test(t)));
  return [...new Set(whitelist.filter((t) => availableSet.has(t)))].sort();
}

function dumpScalar(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  switch (typeof value) {
    case 'string':
      return yamlQuote(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return Number.isFinite(value) ? String(value) : 'null';
    default:
      return yamlQuote(JSON.stringify(value));
  }
}

/** 把一段插件配置序列化为 YAML 行；`indent` 为配置键所在行的前置缩进。 */
function emitConfigLines(config: Record<string, unknown>, indent: string): string[] {
  const lines: string[] = [];
  for (const [key, raw] of Object.entries(config)) {
    if (raw !== null && typeof raw === 'object') {
      if (Array.isArray(raw)) {
        lines.push(`${indent}${key}:`);
        for (const item of raw) {
          if (item !== null && typeof item === 'object') {
            const child = item as Record<string, unknown>;
            const [firstKey, firstValue] = Object.entries(child)[0] ?? [];
            lines.push(`${indent}  - ${String(firstKey)}: ${dumpScalar(firstValue)}`);
            for (const [childKey, childValue] of Object.entries(child).slice(1)) {
              lines.push(`${indent}    ${childKey}: ${dumpScalar(childValue)}`);
            }
          } else {
            lines.push(`${indent}  - ${dumpScalar(item)}`);
          }
        }
      } else {
        lines.push(`${indent}${key}:`);
        lines.push(...emitConfigLines(raw as Record<string, unknown>, `${indent}  `));
      }
    } else {
      lines.push(`${indent}${key}: ${dumpScalar(raw)}`);
    }
  }
  return lines;
}

/**
 * 渲染：合成预设 + 每个 MCP server 的可用工具清单 → 进程级补丁。
 *
 * 纯函数：同样的输入必得同样的输出（含 `patchYaml` 字节与 `digest`）；不读盘、不查库、不碰 env。
 */
export function renderPresetPatch(
  input: ComposePresetInput,
  availableTools: AvailableToolsByServer,
  options: ComposePresetOptions = {},
): RenderPresetPatchResult {
  // 合成：非 published / 组织不匹配 / 模型缺失等在这里抛 PresetComposeError，本模块不复制第二套判定。
  const composed = composePreset(input, options);

  const renderedMcp: RenderedMcp[] = [];
  for (const entry of composed.mcp) {
    const available = availableTools[entry.server] ?? [];
    for (const tool of entry.tools) assertTool(tool);
    const tools = intersectTools(entry.tools, available);
    if (tools.length === 0) {
      throw new PresetRenderError(
        PRESET_TOOL_INTERSECT_EMPTY,
        `预设 ${composed.meta.presetId} 的 MCP server ${entry.server} 工具交集为空 ` +
          `（白名单: [${entry.tools.map(yamlQuote).join(', ')}]；可用工具: [${available.map(yamlQuote).join(', ')}]），不可用于会话`,
      );
    }
    renderedMcp.push({
      id: `mcp-${mcpSlug(entry.server)}`,
      server: entry.server,
      tools,
      lazy: entry.lazy,
      timeoutMs: entry.timeoutMs,
      ...(entry.tokenRef === undefined ? {} : { tokenRef: entry.tokenRef }),
    });
  }
  // 排序稳定：按 id 升序，不依赖输入声明顺序。
  renderedMcp.sort((a, b) => a.id.localeCompare(b.id));

  const renderedPlugins: RenderedPlugin[] = (composed.plugins ?? []).map((p: ComposedPlugin) => ({
    id: `plugin-${p.name}`,
    name: p.name,
    package: p.package,
    config: { ...p.config },
  }));
  renderedPlugins.sort((a, b) => a.id.localeCompare(b.id));

  const canonical = {
    presetId: composed.meta.presetId,
    presetVersion: composed.meta.presetVersion,
    orgId: composed.meta.orgId,
    model: composed.model,
    mcp: renderedMcp.map((m) => [m.server, m.tools, m.lazy, m.timeoutMs, m.tokenRef ?? '']),
    plugins: renderedPlugins.map((p) => [p.name, p.package, p.config]),
  };
  const digest = createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
  const digestPrefix = digest.slice(0, 12);

  const lines: string[] = [];
  lines.push('# B32-I14a · 预设进程级补丁（预设 → profile 单向渲染；纯函数产物，不落盘，落盘归装配侧）');
  lines.push(
    `# preset: ${yamlQuote(composed.meta.presetId)} · version: ${composed.meta.presetVersion} · ` +
      `org: ${yamlQuote(composed.meta.orgId)} · digest: ${digestPrefix}`,
  );

  const insertRows: string[] = [];
  for (const m of renderedMcp) {
    const slug = mcpSlug(m.server);
    insertRows.push(`    - id: ${yamlQuote(m.id)}`);
    insertRows.push(`      name: ${yamlQuote('@deepseek-ai/dsh-mcp-client')}`);
    if (m.tokenRef !== undefined) {
      insertRows.push(`      # tokenRef: ${yamlQuote(m.tokenRef)}`);
    }
    insertRows.push(`      # allowedTools: [${m.tools.map(yamlQuote).join(', ')}]`);
    insertRows.push('      config:');
    insertRows.push(`        serverName: ${yamlQuote(slug)}`);
    insertRows.push(`        transport: ${yamlQuote('streamable-http')}`);
    insertRows.push(`        url: ${yamlQuote(m.server)}`);
    insertRows.push('        headers: {}');
  }

  for (const p of renderedPlugins) {
    insertRows.push(`    - id: ${yamlQuote(p.id)}`);
    insertRows.push(`      name: ${yamlQuote(p.package)}`);
    const cfgEntries = Object.entries(p.config);
    if (cfgEntries.length === 0) {
      insertRows.push('      config: {}');
    } else {
      insertRows.push('      config:');
      insertRows.push(...emitConfigLines(p.config, '        '));
    }
  }

  if (insertRows.length > 0) {
    lines.push('- insert:');
    lines.push(...insertRows);
  }

  return {
    patchYaml: `${lines.join('\n')}\n`,
    digest,
    digestPrefix,
    mcp: renderedMcp,
    plugins: renderedPlugins,
    meta: {
      presetId: composed.meta.presetId,
      presetVersion: composed.meta.presetVersion,
      orgId: composed.meta.orgId,
    },
  };
}
