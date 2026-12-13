/**
 * per-turn patch 合成器（契约 §7.2 / §7.3）。
 *
 * - 合成组成：base patch ＋ 已授权插件 mcp 片段 ＋ tokenRef 引用；明文令牌不进 patch；
 * - 可复现：插件按 pluginId 排序、工具集排序、键序固定；digest = sha256(规范化 JSON)，
 *   同一绑定记录两次合成得到相同 YAML 与 digest（时间戳只进 manifest，不进 digest）；
 * - 可审计：manifest 记录 sessionId / patchGeneration / 插件 / server / tokenRef / 工具集 / digest；
 * - 命名空间（issue #453）：manifest 与 patch 注释里的工具名一律用暴露名
 *   `<connectionId>__<tool>`（`connectionId` 只由不可变端点推导，改连接显示名不变），
 *   同时保留原始名供线上 `tools/call` 对账；
 * - 本模块只产出补丁文档与清单，不写盘；落盘与 `DSH_PATCH_PATH` 由桥在 spawn 前完成（§7.4）。
 */
import { createHash } from 'node:crypto';
import type { SessionBindRecord } from './bind.js';
import {
  defaultConnectionId,
  findRawNameCollisions,
  normalizeExposedToolName,
  ToolNamespaceError,
} from './tool-namespace.js';

export interface PatchPluginEntry {
  pluginId: string;
  /** 连接稳定标识（暴露名前缀）；改名不改此值。 */
  connectionId: string;
  server: string;
  tokenRef: string;
  /** 三级交集收敛后的**原始**工具名（排序）；线上 tools/call 用这一层。 */
  allowedTools: string[];
  /** 对外暴露名 `<connectionId>__<tool>`（排序），与 allowedTools 一一对应。 */
  exposedTools: string[];
  lazy: boolean;
  timeout: number;
}

export interface PatchManifest {
  sessionId: string;
  patchGeneration: number;
  /** sha256(规范化合成体)，用于审计比对与「下一轮生效」落地核对。 */
  digest: string;
  plugins: PatchPluginEntry[];
  /** 跨连接同名原始工具（信息性）：前缀已区分，不混淆，只登记便于排查。 */
  rawNameCollisions: { tool: string; connectionIds: string[] }[];
  synthesizedAt: string;
}

export interface SynthesizedPatch {
  yaml: string;
  manifest: PatchManifest;
}

/** 插件 id 合法字符集；穿越字符与空格在白名单校验层已拒绝，这里再兜一道。 */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

function assertId(value: string, field: string): void {
  if (!ID_RE.test(value)) {
    throw new Error(`patch synth: ${field} 含非法字符: ${value}`);
  }
}

/** 工具名（原始名或暴露名）归一为暴露名；非法前缀一律拒绝，不做静默兜底。 */
function toExposedTool(connectionId: string, tool: string): { raw: string; exposed: string } {
  try {
    const normalized = normalizeExposedToolName(connectionId, tool);
    return { raw: normalized.raw, exposed: normalized.exposed };
  } catch (err) {
    if (err instanceof ToolNamespaceError) {
      throw new Error(`patch synth: 工具名含非法字符: ${tool}（${err.message}）`);
    }
    throw err;
  }
}

/**
 * 按绑定记录合成当轮覆盖层 YAML。
 *
 * @param record 会话绑定记录；空 plugins 时仅回 base patch（§7.5 旧版兼容口径）。
 * @param basePatchYaml 镜像内置 / 配置覆盖的 base patch 文本；缺省 null = 不带 base 段。
 * @param now 时钟注入（测试用）。
 */
export function synthesizePatch(
  record: SessionBindRecord,
  basePatchYaml: string | null,
  now: () => number = Date.now,
): SynthesizedPatch {
  // 排序后逐个加命名空间：connectionId 只由不可变端点推导（改连接显示名不改暴露名）。
  const plugins: PatchPluginEntry[] = record.plugins
    .map((p) => {
      const connectionId = defaultConnectionId(p.server);
      const tools = [...p.allowedTools].sort().map((tool) => toExposedTool(connectionId, tool));
      return {
        pluginId: p.pluginId,
        connectionId,
        server: p.server,
        tokenRef: p.tokenRef,
        allowedTools: [...new Set(tools.map((t) => t.raw))].sort(),
        exposedTools: [...new Set(tools.map((t) => t.exposed))].sort(),
        lazy: p.lazy,
        timeout: p.timeout,
      };
    })
    .sort((a, b) => a.pluginId.localeCompare(b.pluginId));

  const rawNameCollisions = findRawNameCollisions(
    plugins.map((p) => ({ connectionId: p.connectionId, tools: p.allowedTools })),
  );

  const canonical = {
    sessionId: record.sessionId,
    patchGeneration: record.patchGeneration,
    plugins,
  };
  const digest = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');

  const lines: string[] = [];
  lines.push(
    `# dsh per-turn patch · session=${record.sessionId} generation=${record.patchGeneration} digest=${digest.slice(0, 12)}`,
  );
  lines.push('# 合成器产物：仅含 tokenRef 引用句柄，不含令牌明文（契约 §7.1 注入面）');

  if (basePatchYaml && basePatchYaml.trim() !== '') {
    lines.push('');
    lines.push('# ---- base patch（镜像内置 / 配置覆盖） ----');
    lines.push(basePatchYaml.trimEnd());
  }

  for (const plugin of plugins) {
    assertId(plugin.pluginId, 'pluginId');
    lines.push('');
    lines.push(`- id: mcp-${plugin.pluginId}`);
    lines.push('  name: "@deepseek-ai/dsh-mcp-client"');
    // tokenRef 仅作引用句柄保留在注释与 manifest；明文解析 / header 注入由调度器 Secret 侧完成（§7.6，B 类）。
    lines.push(`  # connectionId: ${yamlQuote(plugin.connectionId)}`);
    lines.push(`  # tokenRef: ${yamlQuote(plugin.tokenRef)}`);
    // 工具白名单在 bind 记录 / manifest / 审计中保留；引擎 mcp-client 原生不按配置裁剪工具，故不进 config。
    // 注释里给对外暴露名（agent / manifest 口径），原始名单独一行，便于与线上 tools/call 对账。
    lines.push(`  # exposedTools: [${plugin.exposedTools.map(yamlQuote).join(', ')}]`);
    lines.push(`  # rawTools: [${plugin.allowedTools.map(yamlQuote).join(', ')}]`);
    lines.push('  config:');
    lines.push('    transport: streamable-http');
    lines.push(`    serverName: ${yamlQuote(plugin.pluginId)}`);
    lines.push(`    url: ${yamlQuote(plugin.server)}`);
    lines.push(`    toolCallTimeoutMs: ${plugin.timeout}`);
    lines.push('    failOnStartupError: false');
  }

  const manifest: PatchManifest = {
    sessionId: record.sessionId,
    patchGeneration: record.patchGeneration,
    digest,
    plugins,
    rawNameCollisions,
    synthesizedAt: new Date(now()).toISOString(),
  };

  return { yaml: `${lines.join('\n')}\n`, manifest };
}
