import { describe, expect, it } from 'vitest';
import type { PlatformConfig, PluginConfig, PresetConfig } from '../config/config.loader.js';
import type { AuditService } from '../audit/audit.service.js';
import { PresetError, PresetRegistryService } from './preset-registry.service.js';
import { PRESET_ALIAS_PREFIX } from './preset.types.js';

const GENERAL: PresetConfig = {
  presetId: 'general',
  name: '通用助手',
  description: '通用问答',
  model: 'dsh-default',
  systemPrompt: '',
  tools: ['*'],
  fourlibScope: ['platform', 'assistant', 'user', 'project'],
  enabled: true,
};

const DRAFT: PresetConfig = {
  presetId: 'draft',
  name: '草稿预设',
  description: '',
  model: 'dsh-code',
  systemPrompt: 'SP-草稿',
  tools: ['memory.write'],
  fourlibScope: ['user'],
  enabled: false,
};

const MEMORY: PluginConfig = {
  pluginId: 'agent-memory',
  name: '记忆与反思',
  version: '0.1.2',
  kind: 'dsh-plugin',
  description: '',
  capabilities: ['memory.write'],
  tools: ['memory.write', 'memory.recall'],
  globallyEnabled: true,
  authorization: 'admin',
  sessionToggle: true,
};

const MCP: PluginConfig = {
  pluginId: 'mcp-hub',
  name: 'MCP 工具枢纽',
  version: '0.2.0',
  kind: 'mcp',
  description: '',
  capabilities: ['tool.call'],
  tools: [],
  globallyEnabled: true,
  authorization: 'admin',
  sessionToggle: true,
};

function makeConfig(overrides: Partial<PlatformConfig['presets']> = {}): PlatformConfig {
  return {
    facade: {
      basePath: '/v1',
      apiKey: 'k',
      toolCallMode: 'passthrough',
      models: [
        { id: 'dsh-default', displayName: '默认' },
        { id: 'dsh-code', displayName: '编码' },
      ],
      warnings: [],
    },
    presets: { enabled: true, list: [GENERAL, DRAFT], ...overrides },
    plugins: { registry: [MEMORY, MCP] },
  } as unknown as PlatformConfig;
}

function makeRegistry(config?: PlatformConfig) {
  const audit = { record: async () => undefined } as unknown as AuditService;
  return new PresetRegistryService(config ?? makeConfig(), audit);
}

describe('PresetRegistryService 用户侧只读视图', () => {
  it('listPublicPresets 仅返回 enabled 预设，并带模型别名 modelId', () => {
    const registry = makeRegistry();
    const views = registry.listPublicPresets();
    expect(views).toHaveLength(1);
    expect(views[0]?.presetId).toBe('general');
    expect(views[0]?.modelId).toBe(`${PRESET_ALIAS_PREFIX}general`);
  });

  it('presets.enabled=false → 清单为空，解析一律 null', () => {
    const registry = makeRegistry(makeConfig({ enabled: false }));
    expect(registry.listPublicPresets()).toEqual([]);
    expect(registry.resolveByBody('general')).toBeNull();
    expect(registry.resolveByAlias(`${PRESET_ALIAS_PREFIX}general`)).toBeNull();
  });

  it('resolveByBody 命中 enabled 预设；未命中 / disabled 返回 null', () => {
    const registry = makeRegistry();
    expect(registry.resolveByBody('general')?.preset.presetId).toBe('general');
    expect(registry.resolveByBody('draft')).toBeNull();
    expect(registry.resolveByBody('unknown')).toBeNull();
    expect(registry.resolveByBody(undefined)).toBeNull();
  });

  it('resolveByAlias 按 dsh-preset-<id> 解析；非别名 / disabled 返回 null', () => {
    const registry = makeRegistry();
    expect(registry.resolveByAlias(`${PRESET_ALIAS_PREFIX}general`)?.source).toBe('model');
    expect(registry.resolveByAlias(`${PRESET_ALIAS_PREFIX}draft`)).toBeNull();
    expect(registry.resolveByAlias('dsh-default')).toBeNull();
  });

  it('listPublicPlugins 叠加运行时 globallyEnabled 覆盖层', () => {
    const registry = makeRegistry();
    const before = registry.listPublicPlugins().find((p) => p.pluginId === 'mcp-hub');
    expect(before?.globallyEnabled).toBe(true);
    registry.setPluginState('mcp-hub', false);
    const after = registry.listPublicPlugins().find((p) => p.pluginId === 'mcp-hub');
    expect(after?.globallyEnabled).toBe(false);
  });
});

describe('PresetRegistryService 管理侧 CRUD（内存覆盖层）', () => {
  it('POST 新增成功；同 id 再建 → 409 PRESET_CONFLICT', () => {
    const registry = makeRegistry();
    const created = registry.adminCreate({
      presetId: 'review',
      name: '审校',
      model: 'dsh-code',
      tools: ['*'],
      fourlibScope: ['user'],
    });
    expect(created.presetId).toBe('review');
    expect(registry.listAdminPresets()).toHaveLength(3);
    expect(() =>
      registry.adminCreate({ presetId: 'review', model: 'dsh-default' }),
    ).toThrowError(expect.objectContaining({ status: 409, code: 'PRESET_CONFLICT' }));
  });

  it('POST 非法 presetId / model 未命中模型清单 → 400', () => {
    const registry = makeRegistry();
    expect(() => registry.adminCreate({ presetId: 'Bad_ID', model: 'dsh-default' })).toThrowError(
      expect.objectContaining({ status: 400, code: 'INVALID_PRESET_ID' }),
    );
    expect(() =>
      registry.adminCreate({ presetId: 'newone', model: 'no-such-model' }),
    ).toThrowError(expect.objectContaining({ status: 400, code: 'INVALID_MODEL' }));
  });

  it('PUT 更新存在预设；不存在 → 404 PRESET_NOT_FOUND', () => {
    const registry = makeRegistry();
    const updated = registry.adminUpdate('general', { name: '通用 v2', enabled: false });
    expect(updated.name).toBe('通用 v2');
    expect(updated.enabled).toBe(false);
    expect(() => registry.adminUpdate('missing', { name: 'x' })).toThrowError(
      expect.objectContaining({ status: 404, code: 'PRESET_NOT_FOUND' }),
    );
  });

  it('DELETE 删除存在预设；不存在 → 404；base 预设删除后不再出现在清单', () => {
    const registry = makeRegistry();
    registry.adminDelete('general');
    expect(registry.listAdminPresets().find((p) => p.presetId === 'general')).toBeUndefined();
    expect(() => registry.adminDelete('general')).toThrowError(
      expect.objectContaining({ status: 404, code: 'PRESET_NOT_FOUND' }),
    );
  });

  it('DELETE 覆盖层新增预设后移除覆盖层条目', () => {
    const registry = makeRegistry();
    registry.adminCreate({ presetId: 'temp', model: 'dsh-default' });
    expect(registry.findRaw('temp')).toBeDefined();
    registry.adminDelete('temp');
    expect(registry.findRaw('temp')).toBeUndefined();
  });

  it('setPluginState 未知插件 → 404 PLUGIN_NOT_FOUND', () => {
    const registry = makeRegistry();
    expect(() => registry.setPluginState('nope', false)).toThrowError(
      expect.objectContaining({ status: 404, code: 'PLUGIN_NOT_FOUND' }),
    );
  });

  it('覆盖层为进程内态：重建服务实例后回落 yaml（不持久化）', () => {
    const first = makeRegistry();
    first.adminCreate({ presetId: 'ephemeral', model: 'dsh-default' });
    first.setPluginState('mcp-hub', false);
    const second = makeRegistry();
    expect(second.findRaw('ephemeral')).toBeUndefined();
    expect(second.listPublicPlugins().find((p) => p.pluginId === 'mcp-hub')?.globallyEnabled).toBe(true);
  });

  it('PresetError 携带 status/code/message', () => {
    const err = new PresetError(404, 'PRESET_NOT_FOUND', 'x');
    expect(err.status).toBe(404);
    expect(err.code).toBe('PRESET_NOT_FOUND');
  });
});
