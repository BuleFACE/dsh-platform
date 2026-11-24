/**
 * Agent 预设 / 插件注册表对外视图与内部类型（契约 §1 / §2）。
 *
 * 配置基底来自 `PlatformConfig.presets` / `PlatformConfig.plugins`；管理侧增改只落在
 * 进程内覆盖层（重启回落 yaml），不新建数据库表、不改 loader 解析语义。
 */
import type { PluginConfig, PresetConfig, PresetScope } from '../config/config.loader.js';

/** 预设模型别名前缀：`dsh-preset-<presetId>`（作为模型选择器条目 id）。 */
export const PRESET_ALIAS_PREFIX = 'dsh-preset-';

/** 会话内启停请求单条入参。 */
export interface PluginToggleRequest {
  pluginId: string;
  enabled: boolean;
  /** 可选：本轮请求工具子集；缺省取注册表白名单全集（空清单表示不限）。 */
  tools?: string[];
}

/** 用户侧预设视图（GET /v1/presets；不含禁用预设）。 */
export interface PublicPresetView {
  presetId: string;
  name: string;
  description: string;
  model: string;
  /** 模型选择器条目 id：`dsh-preset-<presetId>`。 */
  modelId: string;
  tools: string[];
  fourlibScope: PresetScope[];
  enabled: boolean;
}

/** 用户侧插件视图（GET /v1/plugins；含运行时 globallyEnabled）。 */
export type PublicPluginView = PluginConfig;

/** 预设解析结果：`source=body` 来自 `preset_id` 字段；`source=model` 来自模型别名。 */
export interface ResolvedPreset {
  preset: PresetConfig;
  source: 'body' | 'model';
}

/** 管理侧写入体（PUT 为局部更新，字段全部可选；POST 必填项由服务端校验）。 */
export interface PresetAdminInput {
  presetId?: string;
  name?: string;
  description?: string;
  model?: string;
  systemPrompt?: string;
  tools?: string[];
  fourlibScope?: PresetScope[];
  enabled?: boolean;
}

/** 注册表运行时状态翻转入参。 */
export interface PluginStateInput {
  globallyEnabled: boolean;
}
