/**
 * B30-I09 / B30-I25 · 预设 → profile patch 渲染器（纯函数，不读写盘）。
 *
 * 口径（草案 §4.3 I09、决策 D-8、I01 进程级裁决、I25 实测口径）：
 *  - **进程级固化**：一个常驻 base 进程服务一个（预设 × 模型路由）组合。
 *    `profileName = <预设名>@<route>`，同预设不同 route 不得同名——模型路由是进程级选择，
 *    换路由即换进程（I01 回执 2.2 第 2 条：provider/model 在 initialize 握手一次性固定）。
 *  - **产物只含顶层 `- insert:` 新插件行**（I25 / B37-I02）：
 *    ① `package === '@deepseek-ai/dsh-mcp-client'` → `- insert:` 下的 dsh-mcp-client 行；
 *    ② 本地脚本插件（路径形态 / `.mjs`/`.js` 后缀）→ `- insert:` 下的本地脚本行，
 *       `name` 一律绝对路径（相对路径按 patch 文件目录解析，实测 ModuleNotFoundError）；
 *    ③ **dsh 自带包**（白名单 `DSH_BUNDLED_PLUGIN_PACKAGES`，当前仅 `@deepseek-ai/dsh-persona`）
 *       → `- insert:` 下的同名插件行（自带包随引擎镜像就位，不需要插件市场安装）；
 *    ④ **平台自带插件**（登记表 `PLATFORM_PLUGIN_PACKAGES`，B37-I03a）：仓库内平台自建包
 *       （如 `@dsh/dsh-plugin-fourlib-context`）→ `- insert:` 下的插件行，`id` 前缀 `plugin-`，
 *       `config` 原样透传。**只认登记表成员**；未登记的外部 npm 包仍进 `unrendered[]`，
 *       本档不放开第三方安装链路；
 *    ⑤ 其余 npm 插件类型**不渲染进行内**，进 `unrendered[]` 由回执列出，不静默丢。
 *  - 预设 `systemPrompt`（人设 / 指令 + 组织段）由 **`@deepseek-ai/dsh-persona` 插件行**承载
 *    （`config.prefix`），不再只是注释留痕（B37-I02 决策 B：persona 只有插件行一条真相源，
 *    `SessionOpenRequest.systemPrompt` 在桥适配器侧不消费）。
 *  - 不再输出 `- id: preset-…` 预设声明行、`- id: agent-default-model` 模型选择行
 *    （SDK 形态模型由 initialize 握手固定；预设注册表在 base 里默认 `disabled: true`，
 *    需要时以同 id 覆盖行置 `disabled: false`）。
 *
 * 边界：本文件不查库、不读 env、不写文件；YAML 只是文本产物，落盘与增量合并归 I10。
 * 本包保持零外部运行时依赖（对照 `types.ts` 文件头口径），类型在本地复刻平台侧形状，
 * 不 import `@dsh/shared`。
 */

import path from 'node:path';

/** D-8 特判的 MCP 客户端包名：命中即作为 `- insert:` 下的 dsh-mcp-client 行。 */
export const MCP_CLIENT_PACKAGE = '@deepseek-ai/dsh-mcp-client';

/**
 * 预设人设插件包名：**dsh 自带包**（dsh 仓 `packages/preset/persona`），随引擎镜像就位，
 * 不在插件市场安装。`systemPrompt` 由该插件行的 `config.prefix` 承载。
 */
export const PERSONA_PLUGIN_PACKAGE = '@deepseek-ai/dsh-persona';

/** 人设插件行的 `id`（固定，便于幂等重渲染覆盖同一行；与 `agent-preset-registry` 同档）。 */
export const PERSONA_PLUGIN_ID = 'dsh-persona';

/**
 * dsh 自带包白名单：命中即可直接落 Cordis 插件行（不需要第三方安装链路）。
 *
 * 只收**随引擎镜像发布**的包；第三方 npm 插件仍走 `unrendered[]`（本 issue 不放开第三方安装）。
 * 追加成员必须先确认该包在引擎镜像内可得，否则产物会在引擎启动期 ModuleNotFoundError。
 */
export const DSH_BUNDLED_PLUGIN_PACKAGES: ReadonlySet<string> = new Set([PERSONA_PLUGIN_PACKAGE]);

/**
 * 平台自带插件（B37-I03a）：**仓库内平台自建包**的登记表。
 *
 * 与另两档的区别：
 *  - dsh 自带包（`DSH_BUNDLED_PLUGIN_PACKAGES`）随引擎镜像发布，永不需要投递；
 *  - 第三方 npm 包（未登记）仍需插件市场/安装链路，本档一律不放开；
 *  - 本档是「平台自己写、自己发、但要投递进运行时」的包，登记即视为平台承诺投递。
 *
 * `name` 的解析口径（**有实测依据，不是"应该能解析"**）：
 *  1. 包名形态：dsh loader 的 bare specifier 解析基准是 **profile 目录**（`<DSH_HOME>/profiles/<p>/`），
 *     不是运行时闭包根（`/app/runtime/dsh`）。实测：把包实体放进 `/app/runtime/dsh/node_modules/@deepseek-ai/`
 *     后按包名加载仍报 `ModuleNotFoundError: Cannot find package`（`docs/reviews/B32-G1-回执.md:37-52`）；
 *     改投到 `profiles/<p>/node_modules/` 后 `--dump-config` 退出码 0、引擎实载 `apply` 被调用
 *     （同文件 C-1 复跑 §八）。⇒ 包名形态**必须**由部署期把包投进 profile 侧 `node_modules`。
 *  2. 绝对路径形态：patch 行 `name` 为绝对路径时直接按文件 URL 加载，不经包解析
 *     （`dsh-app-boot` 0.2.3-alpha.4 `src/index.ts:773` `isAbsolute(name) ? pathToFileURL(name).href : name`）；
 *     实测口径：闭包 patch 里插件 `name` 用相对路径按 patch 目录解析 → `ModuleNotFoundError`，
 *     绝对路径可挂载（`docs/reviews/B30-I27-回执.md:54`）。
 *     ⇒ 绝对路径形态**免 profile 投放**，但要求包文件已在运行时卷内（入口见 `runtimeEntry`）。
 *
 * 因此本档 `name` 有两种口径，由 `RenderPatchOptions.platformPluginRuntimeDir` 选择：
 *  - 缺省 → 落**包名**（与预设 manifest 同一标识，依赖部署期 profile 侧投放，口径 1）；
 *  - 给值时 → 落**绝对路径** `<dir>/<runtimeEntry>`（免投放，口径 2）。
 *
 * 追加成员必须先落 `runtimeEntry` 与投递方式，否则产物会在引擎启动期 `ModuleNotFoundError`。
 */
export interface PlatformPluginEntry {
  /** 平台自建包的包名（与预设插件清单 `package` 字段同一标识）。 */
  readonly package: string;
  /** 包入口文件在运行时卷内的相对路径（相对 `platformPluginRuntimeDir`）。 */
  readonly runtimeEntry: string;
  /** 登记理由 / 投递方式（写在代码里，便于审计"为什么不走第三方安装"）。 */
  readonly note: string;
}

/** 平台自建插件登记表（包名 → 入口与投递说明）。当前仅四库上下文插件骨架。 */
export const PLATFORM_PLUGIN_PACKAGES: ReadonlyMap<string, PlatformPluginEntry> = new Map([
  [
    '@dsh/dsh-plugin-fourlib-context',
    {
      package: '@dsh/dsh-plugin-fourlib-context',
      runtimeEntry: 'plugins/dsh-plugin-fourlib-context/dist/index.js',
      note: '平台自建四库上下文插件（B37-I03a 骨架），需部署期投递进运行时卷 plugins/ 或 profile node_modules',
    },
  ],
]);

/** 平台自带插件的 `id` 前缀（与 dsh 自带包档一致用 `plugin-`，档位靠登记表区分）。 */
export const PLATFORM_PLUGIN_ID_PREFIX = 'plugin';

/** 预设注册表行 id（base bundle 默认 `disabled: true`；SDK 形态需要时覆盖为 false）。 */
export const PRESET_REGISTRY_PLUGIN_ID = 'agent-preset-registry';

/** 一条随预设固化的插件声明（与平台侧 `ComposedPlugin` 同构；本地复刻形状）。 */
export interface RenderPlugin {
  /** 预设内唯一名称（展示与引用键；mcp-client 条目同时作为其 `serverName`）。 */
  name: string;
  /** 插件包名（npm 包名或本地脚本绝对/相对路径）。 */
  package: string;
  /** 插件配置；敏感字段只允许 `${VAR}` 变量引用（平台侧合成期已校验，本条不重复校验）。 */
  config: Record<string, unknown>;
}

/** 全局 provider 路由（B31-K02 落地；本条先定渲染输入形状）。 */
export interface ProviderRoute {
  /** 路由标识：进 `profileName` 的 `@<route>` 段。 */
  route: string;
  /** 引擎侧 provider 标识（预留；SDK 形态模型由 initialize 握手固定，本产物不再写模型选择行）。 */
  provider: string;
  /** 该路由下可选模型名清单（引擎侧模型 id）。 */
  models: readonly string[];
}

/** 渲染输入：合成后的预设（平台侧 `composePreset` 产物形状）。 */
export interface RenderPreset {
  /** 预设稳定标识（头部注释留痕；I25 产物不再写预设声明行）。 */
  presetId: string;
  /** 预设展示名（进 `profileName` 与头部注释）。 */
  name: string;
  /**
   * 人设/指令文本（预设 manifest 的 systemPrompt + 合成期并入的组织段）。
   * B37-I02：**渲染成 `@deepseek-ai/dsh-persona` 插件行的 `config.prefix`**（非空才出一行）；
   * 空白文本不造插件行。该值同时是生产链路上人设的唯一真相源（桥 open body 不传 systemPrompt）。
   */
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

/** 映射不进进程级 patch 的插件条目（回执/日志列出，不静默丢）。 */
export interface RenderUnrendered {
  /** 预设内插件名。 */
  name: string;
  /** 原始包名 / 路径。 */
  package: string;
  /** 未映射原因类别。 */
  reason: 'regular-npm-plugin' | 'local-script-relative-no-base';
  /** 可读说明。 */
  detail: string;
}

/** 渲染选项（纯函数入参，不读 env）。 */
export interface RenderPatchOptions {
  /** 本地脚本相对路径的解析基准目录；缺省时相对路径原样保留并进 `unrendered[]` 标注。 */
  localPluginBaseDir?: string;
  /**
   * 平台自带插件所在的运行时卷根目录（如 `/app/runtime/dsh`）；给值时平台档 `name` 落绝对路径
   * `<dir>/<runtimeEntry>`（免 profile 侧投放），缺省落包名（依赖部署期 profile 侧投放）。
   * 口径与依据见 `PLATFORM_PLUGIN_PACKAGES` 注释。
   */
  platformPluginRuntimeDir?: string;
}

/** 渲染结果。 */
export interface RenderProfilePatchResult {
  /** `<预设名>@<route>`；同预设不同 route 必不同名。 */
  profileName: string;
  /** profile patch YAML 文本（Cordis patch 方言；落盘归 I10）。 */
  patchYamlText: string;
  /** 未映射进产物的插件清单（顺序保持声明顺序）。 */
  unrendered: readonly RenderUnrendered[];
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

/** 把一段对象序列化为 YAML 内联映射文本（`{k: "v", ...}`）；空对象输出 `{}`。 */
function inlineObject(value: Record<string, unknown>): string {
  const entries = Object.entries(value);
  if (entries.length === 0) return '{}';
  return `{ ${entries.map(([k, v]) => `${yamlQuote(k)}: ${dumpScalar(v)}`).join(', ')} }`;
}

/**
 * 渲染一条 dsh-mcp-client 行的 `config` 段（缩进 `indent`）。
 * - streamable-http：`serverName / transport / url / headers`；
 * - stdio：`serverName / transport / command / args / env / cwd`。
 * 不写 `toolCallTimeoutMs / failOnStartupError`（per-turn 合成 patch 才带这些，进程级固化行按闭包文档形状）。
 */
function emitMcpClientConfig(
  config: Record<string, unknown>,
  serverName: string,
  indent: string,
): string[] {
  const transport = typeof config.transport === 'string' && config.transport !== ''
    ? config.transport
    : 'streamable-http';
  const out: string[] = [
    `${indent}serverName: ${yamlQuote(serverName)}`,
    `${indent}transport: ${yamlQuote(transport)}`,
  ];
  if (transport === 'stdio') {
    const command = typeof config.command === 'string' && config.command !== '' ? config.command : '';
    const args = Array.isArray(config.args) ? config.args.map(String) : [];
    const env = config.env !== null && typeof config.env === 'object' && !Array.isArray(config.env)
      ? (config.env as Record<string, unknown>)
      : {};
    out.push(`${indent}command: ${yamlQuote(command)}`);
    out.push(`${indent}args: [${args.map(yamlQuote).join(', ')}]`);
    out.push(`${indent}env: ${inlineObject(env)}`);
    if (typeof config.cwd === 'string' && config.cwd !== '') {
      out.push(`${indent}cwd: ${yamlQuote(config.cwd)}`);
    }
  } else {
    const url = typeof config.url === 'string' ? config.url : '';
    out.push(`${indent}url: ${yamlQuote(url)}`);
    out.push(`${indent}headers: {}`);
  }
  return out;
}

/** 是否本地脚本插件：绝对/相对路径形态，或脚本后缀。 */
function isLocalScriptPackage(pkg: string): boolean {
  if (pkg.startsWith('/') || pkg.startsWith('./') || pkg.startsWith('../') || pkg.startsWith('.\\')) return true;
  return /\.(mjs|cjs|js|esm)$/i.test(pkg);
}

/** 本地脚本 `name` 归一为绝对路径；无基准目录的相对路径原样返回并由调用方标注。 */
function resolveLocalScriptName(pkg: string, baseDir: string | undefined): { name: string; relativeNoBase: boolean } {
  if (path.isAbsolute(pkg)) return { name: pkg, relativeNoBase: false };
  if (baseDir !== undefined && baseDir.trim() !== '') {
    return { name: path.resolve(baseDir, pkg), relativeNoBase: false };
  }
  return { name: pkg, relativeNoBase: true };
}

/**
 * 渲染：合成预设 + 组织配置 + 全局路由表 → `{ profileName, patchYamlText, unrendered }`。
 *
 * 纯函数：同样的输入必得同样的输出；不读盘、不查库、不碰 env。
 */
export function renderProfilePatch(
  preset: RenderPreset,
  orgConfig: RenderOrgConfig,
  globalProviderRoutes: readonly ProviderRoute[],
  options: RenderPatchOptions = {},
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

  const unrendered: RenderUnrendered[] = [];
  const mcpPlugins: RenderPlugin[] = [];
  const localPlugins: RenderPlugin[] = [];
  const bundledPlugins: RenderPlugin[] = [];
  const platformPlugins: RenderPlugin[] = [];

  for (const plugin of preset.plugins) {
    if (plugin.package === MCP_CLIENT_PACKAGE) {
      mcpPlugins.push(plugin);
      continue;
    }
    if (isLocalScriptPackage(plugin.package)) {
      localPlugins.push(plugin);
      continue;
    }
    // dsh 自带包（白名单）直接落行：随引擎镜像就位，不需要第三方安装链路。
    if (DSH_BUNDLED_PLUGIN_PACKAGES.has(plugin.package)) {
      bundledPlugins.push(plugin);
      continue;
    }
    // 平台自带插件（登记表）：仓库内平台自建包，登记即视为平台承诺投递（口径见登记表注释）。
    // 未登记的外部 npm 包不命中此档，继续走 unrendered[]。
    if (PLATFORM_PLUGIN_PACKAGES.has(plugin.package)) {
      platformPlugins.push(plugin);
      continue;
    }
    unrendered.push({
      name: plugin.name,
      package: plugin.package,
      reason: 'regular-npm-plugin',
      detail: '非 mcp-client / 本地脚本 / dsh 自带包 / 平台自带插件的第三方 npm 插件，SDK 进程级 patch 暂不映射；归平台插件市场或后续装配 issue',
    });
  }

  const personaText = preset.systemPrompt.trim();

  const lines: string[] = [];
  lines.push('# B30-I25 · SDK profile patch（进程级固化；预设 × 模型路由单向渲染，本产物不落盘，落盘归 I10）');
  lines.push(`# preset: ${yamlQuote(preset.presetId)} · org: ${yamlQuote(orgConfig.orgId)} · route: ${yamlQuote(route.route)} · model: ${yamlQuote(model)}`);
  if (personaText !== '') {
    lines.push(`# persona: systemPrompt 由 ${PERSONA_PLUGIN_PACKAGE} 插件行承载（config.prefix），正文不在此重复`);
  }

  // 预设注册表：base bundle 默认 `disabled: true`，SDK 形态需要会话按 id 挂载预设，覆盖为 false。
  lines.push(`- id: ${yamlQuote(PRESET_REGISTRY_PLUGIN_ID)}`);
  lines.push('  disabled: false');

  // `- insert:` 新插件行：persona 行 + dsh 自带包行 + 平台自带插件行 + mcp-client 行 + 本地脚本行
  // （id 唯一、可幂等重渲染覆盖；档位顺序固定，便于快照比对）。
  const insertRows: string[] = [];

  // 人设行（B37-I02 决策 B）：`systemPrompt` 落成 dsh 自带包 persona 插件行（不再只出注释）。
  // 承载位置选 `config.prefix`：persona 前缀段先于 harness 默认 identity 段（"You are an AI agent…"）
  // 生效，语义正好对应「你是谁/职责」的角色定义；`config.suffix` 刻意不写——同一份文本双写会
  // 两次进 system prompt，白涨 token 且两段措辞互相稀释。文本走 `yamlQuote`（JSON 双引号转义），
  // 多行/引号/`#` 一律安全；空或纯空白不出条目（不凭空造插件）。
  if (personaText !== '') {
    insertRows.push(`    - id: ${yamlQuote(PERSONA_PLUGIN_ID)}`);
    insertRows.push(`      name: ${yamlQuote(PERSONA_PLUGIN_PACKAGE)}`);
    insertRows.push('      config:');
    insertRows.push(...emitConfigLines({ prefix: personaText }, '        '));
  }

  // dsh 自带包（白名单）插件行：预设显式声明的配置原样透传。
  // 约定：预设**不应**在 `plugins` 里再声明 dsh-persona（人设真相源是 systemPrompt）；
  // 若两者同时出现，这里照实渲染（少渲染＝静默丢配置），由预设侧收敛成一条。
  for (const plugin of bundledPlugins) {
    const id = `plugin-${sanitizeSegment(plugin.name)}`;
    insertRows.push(`    - id: ${yamlQuote(id)}`);
    insertRows.push(`      name: ${yamlQuote(plugin.package)}`);
    const configEntries = Object.entries(plugin.config);
    if (configEntries.length === 0) {
      insertRows.push('      config: {}');
    } else {
      insertRows.push('      config:');
      insertRows.push(...emitConfigLines(plugin.config, '        '));
    }
  }

  // 平台自带插件（登记表）行：`id` 前缀 `plugin-`，`config` 原样透传。
  // `name` 两口径（依据见 `PLATFORM_PLUGIN_PACKAGES` 注释）：给 `platformPluginRuntimeDir` 时落绝对路径
  // （直接文件 URL 加载，免 profile 侧投放）；缺省落包名（需部署期把包投进 profile `node_modules`）。
  const platformRuntimeDir = options.platformPluginRuntimeDir?.trim();
  for (const plugin of platformPlugins) {
    const entry = PLATFORM_PLUGIN_PACKAGES.get(plugin.package);
    const id = `${PLATFORM_PLUGIN_ID_PREFIX}-${sanitizeSegment(plugin.name)}`;
    const name = platformRuntimeDir !== undefined && platformRuntimeDir !== '' && entry !== undefined
      ? path.resolve(platformRuntimeDir, entry.runtimeEntry)
      : plugin.package;
    insertRows.push(`    - id: ${yamlQuote(id)}`);
    insertRows.push(`      name: ${yamlQuote(name)}`);
    const platformConfigEntries = Object.entries(plugin.config);
    if (platformConfigEntries.length === 0) {
      insertRows.push('      config: {}');
    } else {
      insertRows.push('      config:');
      insertRows.push(...emitConfigLines(plugin.config, '        '));
    }
  }

  const mcpSorted = [...mcpPlugins].sort((a, b) => a.name.localeCompare(b.name));
  for (const plugin of mcpSorted) {
    const serverName = plugin.name.trim();
    const id = `mcp-${sanitizeSegment(serverName)}`;
    insertRows.push(`    - id: ${yamlQuote(id)}`);
    insertRows.push(`      name: ${yamlQuote(MCP_CLIENT_PACKAGE)}`);
    insertRows.push('      config:');
    insertRows.push(...emitMcpClientConfig(plugin.config, serverName, '        '));
  }

  for (const plugin of localPlugins) {
    const { name, relativeNoBase } = resolveLocalScriptName(plugin.package, options.localPluginBaseDir);
    if (relativeNoBase) {
      unrendered.push({
        name: plugin.name,
        package: plugin.package,
        reason: 'local-script-relative-no-base',
        detail: '本地脚本为相对路径且未给解析基准目录；无法归一成绝对路径，未写入产物',
      });
      continue;
    }
    const id = `local-${sanitizeSegment(plugin.name)}`;
    insertRows.push(`    - id: ${yamlQuote(id)}`);
    insertRows.push(`      name: ${yamlQuote(name)}`);
    const configEntries = Object.entries(plugin.config);
    if (configEntries.length === 0) {
      insertRows.push('      config: {}');
    } else {
      insertRows.push('      config:');
      insertRows.push(...emitConfigLines(plugin.config, '        '));
    }
  }

  if (insertRows.length > 0) {
    lines.push('- insert:');
    lines.push(...insertRows);
  }

  return {
    profileName,
    patchYamlText: `${lines.join('\n')}\n`,
    unrendered,
  };
}
