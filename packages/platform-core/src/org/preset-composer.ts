/**
 * B29-I27 · 预设合成器（v2 §3.4）：`preset(当前版本)` + `org_config(该组织)` → `{systemPrompt, model, mcp[]}`。
 *
 * 三条硬口径（评审 D-1 / BL-1 / BL-2）：
 *   1. **不含 `agentPreset` 字段**。合成结果随 `SessionOpenRequest.systemPrompt/model/metadata` 与 `/bind`
 *      下发（headless + patch 通道）；`agentPreset` 通道是 stub 模型、无 MCP，永远不承载管家。
 *   2. **预设里不写组织**。预设是能力模板（平台通用 → `orgId=null`），组织差异只能来自 `org_config`；
 *      反过来「一份预设服务一个组织」会逼出 N 份复制品。合成时才把组织段拼进 systemPrompt。
 *   3. **只吃 published**。draft 是草稿，把草稿人格上线等于静默换管家；要改就改 draft 再 publish（version+1）。
 *
 * 边界：本文件是**纯函数**——不查库、不读 env、不拼 YAML。`preset` / `org_config` 由调用方先取好
 * （I22 / I20 的仓储），`mcp[]` 到 `SignedFragment` 的转换是 I41（`butler/bind-composer.ts`）。
 *
 * `mcp[]` 的元素形状（= 给 I41 的契约，字段对齐既有 `mcp/patch-synth` 的 `SessionBindRecord.plugins`）：
 *   `{server, tools[], lazy, timeoutMs, tokenRef?}`
 *   - `server`：MCP 端点 URL（**只支持 `streamable-http`**，与 engine-bridge 的既有能力一致）；
 *   - `tools`：允许的工具名白名单，缺省 `[]`＝不授权任何工具（fail-closed，不是「全部允许」）；
 *   - `lazy`：缺省 `true`（首次调用才连）；
 *   - `timeoutMs`：缺省 15000；
 *   - `tokenRef`：凭据**引用句柄**（`mcp:hub:xxx`），明文令牌永不出现在合成结果里。
 */

import { createHash } from 'node:crypto';
import type { OrgConfig } from './org-config.repository.js';
import type { Preset } from './preset.repository.js';

/** `mcp[]` 缺省值。改这里等于改所有预设的行为，慎动。 */
export const PRESET_MCP_DEFAULTS = { lazy: true, timeoutMs: 15_000 } as const;

export type PresetComposeErrorCode =
  | 'not-published'
  | 'org-mismatch'
  | 'bad-manifest'
  | 'model-missing'
  | 'bad-mcp'
  | 'duplicate-mcp-server'
  | 'bad-plugin';

export class PresetComposeError extends Error {
  constructor(
    readonly code: PresetComposeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PresetComposeError';
  }
}

/** 归一后的 MCP 授权项（I41 的输入）。 */
export interface ComposedMcp {
  server: string;
  tools: string[];
  lazy: boolean;
  timeoutMs: number;
  tokenRef?: string;
}

/** 归一后的插件声明（随预设固化进 profile；进程级预设口径，不在会话内热挂）。 */
export interface ComposedPlugin {
  /** 插件在预设内的唯一名称（展示与引用键）。 */
  name: string;
  /** 插件包名（npm 包名或本地包标识）。 */
  package: string;
  /** 插件配置；敏感字段只允许 `${VAR}` 变量引用，禁止明文密钥。 */
  config: Record<string, unknown>;
}

/** 合成结果的三件套 + 插件清单 + 审计元信息（元信息放在 `meta` 下）。 */
export interface ComposedPreset {
  systemPrompt: string;
  model: string;
  mcp: ComposedMcp[];
  /** 裁剪后的插件清单（顺序保持 manifest 声明顺序）；无插件时为空数组。 */
  plugins?: ComposedPlugin[];
  meta: {
    presetId: string;
    presetVersion: number;
    orgId: string;
    /** 内容摘要（sha256 hex，前 32 位）：审计与「同一输入必同输出」的判据。 */
    digest: string;
  };
}

export interface ComposePresetInput {
  preset: Preset;
  org: OrgConfig;
}

export interface ComposePresetOptions {
  /** `manifest.model` 缺失时的部署级兜底（来自 env 的默认模型）。都没有则报 `model-missing`。 */
  defaultModel?: string;
}

const HTTP_URL_RE = /^https?:\/\/[^\s]+$/i;

/**
 * 组织段：只放「组织名 + 职责」。
 * **不放成员（uid/人名/角色）**——那是 I39 的 `org.members` 工具按需查的运行时数据，写进 prompt 等于把花名册
 * 复制进每一次模型调用（也是预设禁写人名的同一理由）。也不放 orgId：模型不需要内部标识。
 */
export function formatOrgSection(org: Pick<OrgConfig, 'name' | 'responsibilities'>): string {
  const name = typeof org.name === 'string' ? org.name.trim() : '';
  const duties = typeof org.responsibilities === 'string' ? org.responsibilities.trim() : '';
  const lines = ['## 组织上下文'];
  if (name) lines.push(`- 组织：${name}`);
  if (duties) lines.push(`- 职责：${duties}`);
  return lines.length === 1 ? '' : lines.join('\n');
}

function readManifest(preset: Preset): Record<string, unknown> {
  const manifest = preset.manifest;
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new PresetComposeError('bad-manifest', `预设 ${preset.presetId} 的 manifest 不是对象`);
  }
  return manifest as Record<string, unknown>;
}

function readSystemPrompt(manifest: Record<string, unknown>, presetId: string): string {
  const raw = manifest.systemPrompt;
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new PresetComposeError('bad-manifest', `预设 ${presetId} 的 manifest.systemPrompt 不是字符串`);
  }
  return raw.trim();
}

function normalizeMcp(raw: unknown, presetId: string): ComposedMcp[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new PresetComposeError('bad-manifest', `预设 ${presetId} 的 manifest.mcp 不是数组`);
  }
  const seen = new Set<string>();
  return raw.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new PresetComposeError('bad-mcp', `预设 ${presetId} 的 mcp[${index}] 不是对象`);
    }
    const item = entry as Record<string, unknown>;
    const server = typeof item.server === 'string' ? item.server.trim() : '';
    if (!HTTP_URL_RE.test(server)) {
      throw new PresetComposeError(
        'bad-mcp',
        `预设 ${presetId} 的 mcp[${index}].server 非法（只支持 http(s) URL）：${String(item.server)}`,
      );
    }
    if (seen.has(server)) {
      throw new PresetComposeError('duplicate-mcp-server', `预设 ${presetId} 的 mcp 重复声明 server：${server}`);
    }
    seen.add(server);

    const rawTools = item.tools ?? [];
    if (!Array.isArray(rawTools) || rawTools.some((t) => typeof t !== 'string' || t.trim() === '')) {
      throw new PresetComposeError('bad-mcp', `预设 ${presetId} 的 mcp[${index}].tools 必须是非空字符串数组`);
    }
    const tools = [...new Set((rawTools as string[]).map((t) => t.trim()))].sort();

    const lazy = item.lazy === undefined ? PRESET_MCP_DEFAULTS.lazy : item.lazy;
    if (typeof lazy !== 'boolean') {
      throw new PresetComposeError('bad-mcp', `预设 ${presetId} 的 mcp[${index}].lazy 不是布尔`);
    }

    const timeoutMs = item.timeoutMs ?? item.timeout ?? PRESET_MCP_DEFAULTS.timeoutMs;
    if (!Number.isInteger(timeoutMs) || (timeoutMs as number) <= 0) {
      throw new PresetComposeError('bad-mcp', `预设 ${presetId} 的 mcp[${index}].timeoutMs 非法`);
    }

    const tokenRef = item.tokenRef;
    if (tokenRef !== undefined && (typeof tokenRef !== 'string' || tokenRef.trim() === '')) {
      throw new PresetComposeError('bad-mcp', `预设 ${presetId} 的 mcp[${index}].tokenRef 必须是非空字符串`);
    }

    return {
      server,
      tools,
      lazy,
      timeoutMs: timeoutMs as number,
      ...(tokenRef === undefined ? {} : { tokenRef: tokenRef.trim() }),
    };
  });
}

/**
 * I16 写期校验入口：只跑 `plugins[]` 形状与密钥扫描（规则与合成期同一来源，不在控制器另写一份）。
 * 供 `PUT /v1/presets/:id` 落库前拦截；不查库、不取组织上下文。
 * 抛 `PresetComposeError`：`bad-manifest`（plugins 非数组）/ `bad-plugin`（元素形状 / 重名 / 明文密钥）。
 */
export function validatePresetPlugins(manifest: Record<string, unknown>, presetId: string): void {
  normalizePlugins(manifest.plugins, presetId);
}

const PLUGIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** 敏感配置键名（大小写不敏感）：命中即强制走变量引用，不得给明文。 */
const SECRET_CONFIG_KEY_RE = /api[-_]?key|secret|token|password|passwd|credential/i;
/** 变量引用占位符：`${VAR}`（VAR 为非空标识；亦兼容既有 `${credential:REF}` 写法）。 */
const SECRET_PLACEHOLDER_RE = /^\$\{[^{}]+\}$/;

function normalizePlugins(raw: unknown, presetId: string): ComposedPlugin[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new PresetComposeError('bad-manifest', `预设 ${presetId} 的 manifest.plugins 不是数组`);
  }
  const seen = new Set<string>();
  return raw.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new PresetComposeError('bad-plugin', `预设 ${presetId} 的 plugins[${index}] 不是对象`);
    }
    const item = entry as Record<string, unknown>;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!PLUGIN_NAME_RE.test(name)) {
      throw new PresetComposeError(
        'bad-plugin',
        `预设 ${presetId} 的 plugins[${index}].name 非法（字母/数字开头，可含 - _）：${String(item.name)}`,
      );
    }
    if (seen.has(name)) {
      throw new PresetComposeError('bad-plugin', `预设 ${presetId} 的 plugins 重复声明 name：${name}`);
    }
    seen.add(name);
    const pkg = typeof item.package === 'string' ? item.package.trim() : '';
    if (pkg === '') {
      throw new PresetComposeError('bad-plugin', `预设 ${presetId} 的 plugins[${index}].package 必须是非空字符串`);
    }
    const rawConfig = item.config === undefined || item.config === null ? {} : item.config;
    if (rawConfig === null || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
      throw new PresetComposeError('bad-plugin', `预设 ${presetId} 的 plugins[${index}].config 必须是对象`);
    }
    assertNoPlaintextSecrets(rawConfig as Record<string, unknown>, `${presetId} plugins[${index}].config`);
    return { name, package: pkg, config: { ...(rawConfig as Record<string, unknown>) } };
  });
}

/** 递归扫描插件配置：敏感键的值必须是变量引用占位符，明文密钥一律拒绝。 */
function assertNoPlaintextSecrets(config: Record<string, unknown>, location: string): void {
  for (const [key, value] of Object.entries(config)) {
    const child = `${location}.${key}`;
    if (SECRET_CONFIG_KEY_RE.test(key)) {
      if (typeof value !== 'string' || !SECRET_PLACEHOLDER_RE.test(value)) {
        throw new PresetComposeError(
          'bad-plugin',
          `插件配置 ${child} 为敏感字段，只允许 ${'${VAR}'} 变量引用，禁止明文密钥`,
        );
      }
    }
    if (value !== null && typeof value === 'object') {
      if (Array.isArray(value)) {
        value.forEach((item, i) => {
          if (item !== null && typeof item === 'object') {
            assertNoPlaintextSecrets(item as Record<string, unknown>, `${child}[${i}]`);
          }
        });
      } else {
        assertNoPlaintextSecrets(value as Record<string, unknown>, child);
      }
    }
  }
}

function digestOf(payload: {
  presetId: string;
  presetVersion: number;
  orgId: string;
  systemPrompt: string;
  model: string;
  mcp: ComposedMcp[];
  plugins: ComposedPlugin[];
}): string {
  const canonical = JSON.stringify([
    payload.presetId,
    payload.presetVersion,
    payload.orgId,
    payload.systemPrompt,
    payload.model,
    payload.mcp.map((m) => [m.server, m.tools, m.lazy, m.timeoutMs, m.tokenRef ?? '']),
    payload.plugins.map((p) => [p.name, p.package, p.config]),
  ]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 32);
}

/**
 * 合成：`preset(当前版本)` + `org_config` → `{systemPrompt, model, mcp[]}`。
 * 纯函数——同样的输入必得同样的输出（含 `meta.digest`），便于回执/审计比对。
 */
export function composePreset(
  input: ComposePresetInput,
  options: ComposePresetOptions = {},
): ComposedPreset {
  const { preset, org } = input;
  if (preset.status !== 'published') {
    throw new PresetComposeError(
      'not-published',
      `预设 ${preset.presetId} 状态为 ${preset.status}，只有 published 能合成上线`,
    );
  }
  if (preset.orgId !== null && preset.orgId !== org.orgId) {
    throw new PresetComposeError(
      'org-mismatch',
      `预设 ${preset.presetId} 属于组织 ${preset.orgId}，不能用于组织 ${org.orgId}`,
    );
  }

  const manifest = readManifest(preset);
  const basePrompt = readSystemPrompt(manifest, preset.presetId);
  const orgSection = formatOrgSection(org);
  const systemPrompt = [basePrompt, orgSection].filter((part) => part !== '').join('\n\n');

  const manifestModel = typeof manifest.model === 'string' ? manifest.model.trim() : '';
  if (manifest.model !== undefined && manifest.model !== null && typeof manifest.model !== 'string') {
    throw new PresetComposeError('bad-manifest', `预设 ${preset.presetId} 的 manifest.model 不是字符串`);
  }
  const model = manifestModel !== '' ? manifestModel : (options.defaultModel ?? '').trim();
  if (model === '') {
    throw new PresetComposeError(
      'model-missing',
      `预设 ${preset.presetId} 未给 manifest.model，且没有部署级默认模型`,
    );
  }

  const mcp = normalizeMcp(manifest.mcp, preset.presetId);
  const plugins = normalizePlugins(manifest.plugins, preset.presetId);

  return {
    systemPrompt,
    model,
    mcp,
    plugins,
    meta: {
      presetId: preset.presetId,
      presetVersion: preset.version,
      orgId: org.orgId,
      digest: digestOf({
        presetId: preset.presetId,
        presetVersion: preset.version,
        orgId: org.orgId,
        systemPrompt,
        model,
        mcp,
        plugins,
      }),
    },
  };
}
