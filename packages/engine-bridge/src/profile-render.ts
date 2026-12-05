/**
 * B30-I09 · 预设 → profile patch 渲染器（纯函数，不读写盘）。
 *
 * 口径（草案 §4.3 I09、决策 D-8、I01 进程级裁决）：
 *  - **进程级固化**：一个常驻 base 进程服务一个（预设 × 模型路由）组合。
 *    `profileName = <预设名>@<route>`，同预设不同 route 不得同名——模型路由是进程级选择，
 *    换路由即换进程（I01 回执 2.2 第 2 条：provider/model 在 initialize 握手一次性固定）。
 *  - `plugins[]` 分两类渲染：
 *    ① `package === '@deepseek-ai/dsh-mcp-client'` 的条目（D-8）→ 落进既有 `mcp-manager`
 *      行的 `config.servers.<name>` 段；**不**渲染成顶层插件行，**不**走 per-turn 合成 patch。
 *    ② 其余插件 → 渲染为预设声明行 `config.plugins` 下的独立插件行（`- id / name / config`）。
 *  - 模型：预设 `model` 经全局 provider 路由表解析到所属 route，再渲染默认模型选择行。
 *    路由表是 B31-K02 的落地对象，本条先固化渲染口径与输入形状。
 *
 * 边界：本文件不查库、不读 env、不写文件；YAML 只是文本产物，落盘与增量合并归 I10。
 * 本包保持零外部运行时依赖（对照 `types.ts` 文件头口径），类型在本地复刻平台侧形状，
 * 不 import `@dsh/shared`。
 */

/** D-8 特判的 MCP 客户端包名：命中即进 `mcp-manager.config.servers`。 */
export const MCP_CLIENT_PACKAGE = '@deepseek-ai/dsh-mcp-client';

/** 一条随预设固化的插件声明（与平台侧 `ComposedPlugin` 同构；本地复刻形状）。 */
export interface RenderPlugin {
  /** 预设内唯一名称（展示与引用键，同时作为 mcp-manager 的 server 键）。 */
  name: string;
  /** 插件包名（npm 包名或本地包标识）。 */
  package: string;
  /** 插件配置；敏感字段只允许 `${VAR}` 变量引用（平台侧合成期已校验，本条不重复校验）。 */
  config: Record<string, unknown>;
}

/** 全局 provider 路由（B31-K02 落地；本条先定渲染输入形状）。 */
export interface ProviderRoute {
  /** 路由标识：进 `profileName` 的 `@<route>` 段。 */
  route: string;
  /** 引擎侧 provider 标识（落默认模型选择行的 `provider`）。 */
  provider: string;
  /** 该路由下可选模型名清单（引擎侧模型 id）。 */
  models: readonly string[];
}

/** 渲染输入：合成后的预设（平台侧 `composePreset` 产物形状）。 */
export interface RenderPreset {
  /** 预设稳定标识（落 preset 声明行 `config.id`）。 */
  presetId: string;
  /** 预设展示名（进 `profileName` 与声明行 `config.name`）。 */
  name: string;
  /** 人设/指令文本；本条仅写入头部注释留痕，落 persona/instructions 插件行归后续装配 issue。 */
  systemPrompt: string;
  /** 预设选定的模型名（必须落在路由表某条 route 的 `models` 内）。 */
  model: string;
  /** 随预设固化的插件清单（顺序保持声明顺序）。 */
  plugins: readonly RenderPlugin[];
}

/** 组织配置（本条仅取 orgId/name 写头部注释留痕；组织段提示词已在合成期并入 systemPrompt）。 */
export interface RenderOrgConfig {
  orgId: string;
  name: string;
  responsibilities: string;
}

/** 渲染结果。 */
export interface RenderProfilePatchResult {
  /** `<预设名>@<route>`；同预设不同 route 必不同名。 */
  profileName: string;
  /** profile patch YAML 文本（Cordis patch 方言；落盘归 I10）。 */
  patchYamlText: string;
}

export type RenderProfilePatchErrorCode =
  | 'missing-preset-name'
  | 'missing-model'
  | 'model-not-in-route'
  | 'ambiguous-model-route';

export class RenderProfilePatchError extends Error {
  constructor(
    readonly code: RenderProfilePatchErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RenderProfilePatchError';
  }
}

/** profile 名分段里需要归一的字符：路径分隔符与空白一律折成 `-`，避免污染目录名。 */
const SEGMENT_RE = /[/\\\s]+/g;

function sanitizeSegment(value: string): string {
  return value.trim().replace(SEGMENT_RE, '-');
}

/** 字符串走 JSON 引号转义（与既有 `patch-synth.ts` 的 `yamlQuote` 同一口径）。 */
function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

function resolveRoute(model: string, routes: readonly ProviderRoute[]): ProviderRoute {
  const matches = routes.filter((route) => route.models.includes(model));
  if (matches.length === 0) {
    throw new RenderProfilePatchError(
      'model-not-in-route',
      `预设模型 ${yamlQuote(model)} 不在任何全局 provider 路由的 models 清单内`,
    );
  }
  if (matches.length > 1) {
    throw new RenderProfilePatchError(
      'ambiguous-model-route',
      `预设模型 ${yamlQuote(model)} 同时命中多条路由（${matches
        .map((route) => route.route)
        .join(', ')}），无法唯一确定进程组合`,
    );
  }
  return matches[0] as ProviderRoute;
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
      // 对象/数组之外的原始类型兜底为 JSON 字符串，避免把 [object Object] 写进 YAML。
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

/** 取 mcp 条目的传输字段；演示期 headers 留空（D-8：支持但不渲染值）。 */
function renderMcpServerEntry(config: Record<string, unknown>): string[] {
  const transport = typeof config.transport === 'string' && config.transport !== ''
    ? config.transport
    : 'streamable-http';
  const url = typeof config.url === 'string' ? config.url : '';
  const toolCallTimeoutMs = typeof config.toolCallTimeoutMs === 'number'
    && Number.isInteger(config.toolCallTimeoutMs)
    ? config.toolCallTimeoutMs
    : 15_000;
  const failOnStartupError = config.failOnStartupError === true;
  return [
    '        transport: ' + yamlQuote(transport),
    `        url: ${yamlQuote(url)}`,
    '        headers: {}',
    `        toolCallTimeoutMs: ${String(toolCallTimeoutMs)}`,
    `        failOnStartupError: ${failOnStartupError ? 'true' : 'false'}`,
  ];
}

/**
 * 渲染：合成预设 + 组织配置 + 全局路由表 → `{ profileName, patchYamlText }`。
 *
 * 纯函数：同样的输入必得同样的输出；不读盘、不查库、不碰 env。
 */
export function renderProfilePatch(
  preset: RenderPreset,
  orgConfig: RenderOrgConfig,
  globalProviderRoutes: readonly ProviderRoute[],
): RenderProfilePatchResult {
  const presetName = preset.name.trim();
  if (presetName === '') {
    throw new RenderProfilePatchError('missing-preset-name', '预设 name 不能为空');
  }
  const model = preset.model.trim();
  if (model === '') {
    throw new RenderProfilePatchError('missing-model', `预设 ${yamlQuote(preset.presetId)} 未给模型`);
  }

  const route = resolveRoute(model, globalProviderRoutes);
  const profileName = `${sanitizeSegment(presetName)}@${sanitizeSegment(route.route)}`;

  const regularPlugins = preset.plugins.filter((plugin) => plugin.package !== MCP_CLIENT_PACKAGE);
  const mcpPlugins = preset.plugins.filter((plugin) => plugin.package === MCP_CLIENT_PACKAGE);

  const lines: string[] = [];
  lines.push('# B30-I09 · profile patch（进程级固化；预设 × 模型路由单向渲染，本产物不落盘，落盘归 I10）');
  lines.push(`# preset: ${yamlQuote(preset.presetId)} · org: ${yamlQuote(orgConfig.orgId)} · route: ${yamlQuote(route.route)} · model: ${yamlQuote(model)}`);
  if (preset.systemPrompt.trim() !== '') {
    lines.push('# systemPrompt 留痕：具体 persona/instructions 插件行装配归后续 issue');
  }

  // ① 预设声明行：子插件清单挂在 config.plugins 下（对照 alpha.3 web-app presets/standard.patch.yml）。
  lines.push(`- id: preset-${sanitizeSegment(presetName)}`);
  lines.push("  name: '@deepseek-ai/dsh-agent-preset'");
  lines.push('  config:');
  lines.push(`    id: ${yamlQuote(preset.presetId)}`);
  lines.push(`    name: ${yamlQuote(presetName)}`);
  if (regularPlugins.length === 0) {
    lines.push('    plugins: []');
  } else {
    lines.push('    plugins:');
    for (const plugin of regularPlugins) {
      lines.push(`      - id: ${yamlQuote(plugin.name)}`);
      lines.push(`        name: ${yamlQuote(plugin.package)}`);
      const configEntries = Object.entries(plugin.config);
      if (configEntries.length === 0) {
        lines.push('        config: {}');
      } else {
        lines.push('        config:');
        lines.push(...emitConfigLines(plugin.config, '          '));
      }
    }
  }

  // ② D-8：mcp-client 条目进既有 mcp-manager 行的 config.servers，不另起顶层插件行。
  if (mcpPlugins.length > 0) {
    lines.push('- id: mcp-manager');
    lines.push("  name: '@deepseek-ai/dsh-mcp-manager'");
    lines.push('  config:');
    lines.push('    servers:');
    for (const plugin of mcpPlugins) {
      lines.push(`      ${yamlQuote(plugin.name)}:`);
      lines.push(...renderMcpServerEntry(plugin.config));
    }
  }

  // ③ 默认模型选择行：路由解析结果固化进进程（模型路由进程级，对照 deploy/engine/patch.yml 既有行）。
  lines.push('- id: agent-default-model');
  lines.push("  name: '@deepseek-ai/dsh-agent-default-model'");
  lines.push('  config:');
  lines.push(`    provider: ${yamlQuote(route.provider)}`);
  lines.push(`    model: ${yamlQuote(model)}`);

  return {
    profileName,
    patchYamlText: `${lines.join('\n')}\n`,
  };
}
