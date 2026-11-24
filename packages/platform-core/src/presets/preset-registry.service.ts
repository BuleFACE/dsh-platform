/**
 * 预设 / 插件注册表服务（契约 §1 / §2.1 / §2.2）。
 *
 * - 只读视图：`/v1/presets`（仅 enabled）、`/v1/plugins`（含运行时 globallyEnabled）；
 * - 管理侧增改：进程内覆盖层（Map），**重启回落 yaml**；持久化需另立方案（一期不新表、不改 loader）；
 * - 解析：`preset_id` 字段优先，其次模型别名 `dsh-preset-<id>`；未命中 / 已禁用不产出预设。
 */
import { Inject, Injectable } from '@nestjs/common';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type {
  PlatformConfig,
  PluginConfig,
  PresetConfig,
  PresetScope,
} from '../config/config.loader.js';
import { AuditService } from '../audit/audit.service.js';
import {
  PRESET_ALIAS_PREFIX,
  type PresetAdminInput,
  type PublicPresetView,
  type ResolvedPreset,
} from './preset.types.js';

const PRESET_ID_RE = /^[a-z0-9-]{2,32}$/;
const ALL_SCOPES: readonly string[] = ['platform', 'assistant', 'user', 'project'];

/** 注册表失败错误：携带 HTTP 状态码与机器可读 code，由控制器归一为响应体（沿用 BindError 范式）。 */
export class PresetError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PresetError';
  }
}

function toView(preset: PresetConfig): PublicPresetView {
  return {
    presetId: preset.presetId,
    name: preset.name,
    description: preset.description,
    model: preset.model,
    modelId: `${PRESET_ALIAS_PREFIX}${preset.presetId}`,
    tools: [...preset.tools],
    fourlibScope: [...preset.fourlibScope],
    enabled: preset.enabled,
  };
}

@Injectable()
export class PresetRegistryService {
  /** 进程内预设覆盖层：键 presetId；含 base 预设被覆盖后的全量快照与新增预设。 */
  private readonly presetOverlay = new Map<string, PresetConfig>();
  /** base 预设被管理侧删除的标识（覆盖层不保留 base 副本）。 */
  private readonly deletedPresets = new Set<string>();
  /** 插件全局启停覆盖层：键 pluginId，值运行时 globallyEnabled。 */
  private readonly pluginStateOverlay = new Map<string, boolean>();

  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    private readonly audit: AuditService,
  ) {}

  // ---------- 只读查询 ----------

  /** 全量生效预设（含 disabled）；管理端与解析层共用。 */
  private effectivePresets(): PresetConfig[] {
    const base = (this.config.presets?.list ?? []).filter((p) => !this.deletedPresets.has(p.presetId));
    return [...base, ...this.presetOverlay.values()];
  }

  /** 按 id 取生效预设（含 disabled）；不存在 / 已删除返回 undefined。 */
  findRaw(presetId: string): PresetConfig | undefined {
    if (!presetId) return undefined;
    return this.effectivePresets().find((p) => p.presetId === presetId);
  }

  /** 用户侧清单：总开关关闭或预设 disabled 均不下发。 */
  listPublicPresets(): PublicPresetView[] {
    if (this.config.presets?.enabled === false) return [];
    return this.effectivePresets()
      .filter((p) => p.enabled)
      .map(toView);
  }

  /** 管理侧全量清单（含 disabled / 覆盖层状态）。 */
  listAdminPresets(): PresetConfig[] {
    return this.effectivePresets().map((p) => ({ ...p, tools: [...p.tools], fourlibScope: [...p.fourlibScope] }));
  }

  /** 按请求体 `preset_id` 解析；未配置总开关 / 未命中 / 已禁用返回 null。 */
  resolveByBody(presetId: string | undefined): ResolvedPreset | null {
    if (this.config.presets?.enabled === false) return null;
    if (typeof presetId !== 'string' || presetId.trim() === '') return null;
    const preset = this.findRaw(presetId.trim());
    if (!preset || !preset.enabled) return null;
    return { preset, source: 'body' };
  }

  /** 按模型别名 `dsh-preset-<id>` 解析；非别名 / 未命中 / 已禁用返回 null。 */
  resolveByAlias(model: string | undefined): ResolvedPreset | null {
    if (this.config.presets?.enabled === false) return null;
    if (typeof model !== 'string' || !model.startsWith(PRESET_ALIAS_PREFIX)) return null;
    const presetId = model.slice(PRESET_ALIAS_PREFIX.length);
    const preset = this.findRaw(presetId);
    if (!preset || !preset.enabled) return null;
    return { preset, source: 'model' };
  }

  /** 用户侧插件注册表（叠加运行时 globallyEnabled 覆盖层）。 */
  listPublicPlugins(): PluginConfig[] {
    return (this.config.plugins?.registry ?? []).map((plugin) => ({
      ...plugin,
      capabilities: [...plugin.capabilities],
      tools: [...plugin.tools],
      globallyEnabled: this.pluginStateOverlay.get(plugin.pluginId) ?? plugin.globallyEnabled,
    }));
  }

  /** 按 id 取注册表插件（不含覆盖层翻转；启停状态用 listPublicPlugins 读取）。 */
  getPlugin(pluginId: string): PluginConfig | undefined {
    return this.config.plugins.registry.find((p) => p.pluginId === pluginId);
  }

  // ---------- 管理侧写操作（进程内覆盖层） ----------

  /** 新增预设；id 冲突 409。 */
  adminCreate(input: PresetAdminInput): PresetConfig {
    const presetId = String(input.presetId ?? '').trim();
    if (!PRESET_ID_RE.test(presetId)) {
      throw new PresetError(400, 'INVALID_PRESET_ID', `presetId 非法：${presetId}（须命中 [a-z0-9-]{2,32}）`);
    }
    if (this.findRaw(presetId)) {
      throw new PresetError(409, 'PRESET_CONFLICT', `预设已存在：${presetId}`);
    }
    const preset = this.buildPreset(presetId, input, true);
    this.presetOverlay.set(presetId, preset);
    void this.audit.record({
      actor: 'platform-admin',
      scope: 'platform',
      action: 'admin.preset.create',
      resourceType: 'preset',
      resourceId: presetId,
      status: 'success',
      payload: { presetId, model: preset.model, overlay: 'memory-restart-revert' },
    });
    return { ...preset };
  }

  /** 局部更新；不存在 404。 */
  adminUpdate(presetId: string, patch: PresetAdminInput): PresetConfig {
    const existing = this.findRaw(presetId);
    if (!existing) throw new PresetError(404, 'PRESET_NOT_FOUND', `预设不存在：${presetId}`);
    const merged: PresetConfig = {
      ...existing,
      name: patch.name ?? existing.name,
      description: patch.description ?? existing.description,
      model: patch.model ?? existing.model,
      systemPrompt: patch.systemPrompt ?? existing.systemPrompt,
      tools: patch.tools ?? existing.tools,
      fourlibScope: patch.fourlibScope ?? existing.fourlibScope,
      enabled: patch.enabled ?? existing.enabled,
    };
    const validated = this.buildPreset(presetId, merged, false);
    this.presetOverlay.set(presetId, validated);
    void this.audit.record({
      actor: 'platform-admin',
      scope: 'platform',
      action: 'admin.preset.update',
      resourceType: 'preset',
      resourceId: presetId,
      status: 'success',
      payload: { presetId, model: validated.model, overlay: 'memory-restart-revert' },
    });
    return { ...validated };
  }

  /** 删除；不存在 404。 */
  adminDelete(presetId: string): void {
    const existing = this.findRaw(presetId);
    if (!existing) throw new PresetError(404, 'PRESET_NOT_FOUND', `预设不存在：${presetId}`);
    this.presetOverlay.delete(presetId);
    if (this.config.presets.list.some((p) => p.presetId === presetId)) {
      this.deletedPresets.add(presetId);
    }
    void this.audit.record({
      actor: 'platform-admin',
      scope: 'platform',
      action: 'admin.preset.delete',
      resourceType: 'preset',
      resourceId: presetId,
      status: 'success',
      payload: { presetId, overlay: 'memory-restart-revert' },
    });
  }

  /** 翻转插件全局启停；注册表未知 404。返回叠加覆盖层后的插件视图。 */
  setPluginState(pluginId: string, globallyEnabled: boolean): PluginConfig {
    const plugin = this.getPlugin(pluginId);
    if (!plugin) throw new PresetError(404, 'PLUGIN_NOT_FOUND', `插件不存在：${pluginId}`);
    this.pluginStateOverlay.set(pluginId, Boolean(globallyEnabled));
    void this.audit.record({
      actor: 'platform-admin',
      scope: 'platform',
      action: 'admin.plugin.state',
      resourceType: 'plugin',
      resourceId: pluginId,
      status: 'success',
      payload: { pluginId, globallyEnabled: Boolean(globallyEnabled), overlay: 'memory-restart-revert' },
    });
    return { ...plugin, globallyEnabled: Boolean(globallyEnabled) };
  }

  // ---------- 内部校验 ----------

  private buildPreset(presetId: string, input: PresetAdminInput, requireModel: boolean): PresetConfig {
    const model = String(input.model ?? '').trim();
    if (requireModel && !model) {
      throw new PresetError(400, 'INVALID_MODEL', 'model 不能为空');
    }
    if (model && !this.config.facade.models.some((m) => m.id === model)) {
      throw new PresetError(400, 'INVALID_MODEL', `model=${model} 未命中 facade.models`);
    }
    const tools = Array.isArray(input.tools) ? input.tools : [];
    if (tools.some((t) => typeof t !== 'string' || t.trim() === '')) {
      throw new PresetError(400, 'INVALID_TOOLS', 'tools 存在非法项（须为非空字符串）');
    }
    const fourlibScope = Array.isArray(input.fourlibScope) ? input.fourlibScope : [];
    for (const scope of fourlibScope) {
      if (!ALL_SCOPES.includes(scope)) {
        throw new PresetError(400, 'INVALID_SCOPE', `fourlibScope 非法作用域：${String(scope)}`);
      }
    }
    return {
      presetId,
      name: String(input.name ?? presetId),
      description: String(input.description ?? ''),
      model: model || this.config.facade.models[0]?.id || '',
      systemPrompt: String(input.systemPrompt ?? ''),
      tools: tools.map((t) => t.trim()),
      fourlibScope: fourlibScope as PresetScope[],
      enabled: input.enabled ?? true,
    };
  }
}
