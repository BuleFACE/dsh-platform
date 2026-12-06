import { describe, expect, it } from 'vitest';
import { composePreset, type Preset } from '../org/preset-composer.js';
import type { OrgConfig } from '../org/org-config.repository.js';
import {
  buildButlerAgentManifest,
  BUTLER_AGENT_PLUGINS,
  BUTLER_AGENT_PRESET_NAME_PREFIX,
  BUTLER_AGENT_SYSTEM_PROMPT_TEMPLATE,
} from './butler-agent.preset.js';

const probeOrg: OrgConfig = {
  orgId: 'org-a',
  name: '',
  parentOrgId: null,
  responsibilities: '',
  members: [],
  subscriptions: [],
  schedules: [],
  createdAt: '',
  updatedAt: '',
};

function probePreset(manifest: Record<string, unknown>): Preset {
  return {
    presetId: 'ps_probe00000000000000000000',
    name: `${BUTLER_AGENT_PRESET_NAME_PREFIX}org-a`,
    orgId: 'org-a',
    version: 1,
    manifest,
    status: 'published',
    publishedAt: null,
    createdAt: '',
    updatedAt: '',
  };
}

describe('管家惰性预设内置声明（B30-I45a）', () => {
  it('systemPrompt 模板插值 orgId 且非空，model 取装配侧四级取值结果', () => {
    const manifest = buildButlerAgentManifest('org-a', 'probe-model');
    expect(typeof manifest.systemPrompt).toBe('string');
    expect((manifest.systemPrompt as string)).not.toBe('');
    expect(manifest.systemPrompt).toContain('org-a');
    expect(manifest.systemPrompt).toBe(
      BUTLER_AGENT_SYSTEM_PROMPT_TEMPLATE.replace('${orgId}', 'org-a'),
    );
    expect(manifest.model).toBe('probe-model');
    expect(manifest.mcp).toEqual([]);
  });

  it('B30 插件位挂 local-echo：包路径与 config.mode=echo', () => {
    expect(BUTLER_AGENT_PLUGINS).toHaveLength(1);
    const plugin = BUTLER_AGENT_PLUGINS[0];
    expect(plugin?.name).toBe('local-echo');
    expect(plugin?.package).toBe('/app/runtime/dsh/plugins/llm-echo.mjs');
    expect(plugin?.config).toEqual({ mode: 'echo' });
  });

  it('内置 manifest 能过 composePreset 探针；model 透传到合成结果', () => {
    const manifest = buildButlerAgentManifest('org-a', 'probe-model');
    const composed = composePreset({ preset: probePreset(manifest), org: probeOrg }, {
      defaultModel: 'probe-model',
    });
    expect(composed.model).toBe('probe-model');
    expect(composed.plugins).toHaveLength(1);
    expect(composed.plugins?.[0]).toMatchObject({
      name: 'local-echo',
      package: '/app/runtime/dsh/plugins/llm-echo.mjs',
      config: { mode: 'echo' },
    });
  });
});
