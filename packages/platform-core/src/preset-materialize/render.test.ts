import { describe, expect, it } from 'vitest';
import {
  PRESET_TOOL_INTERSECT_EMPTY,
  PresetRenderError,
  renderPresetPatch,
} from './render.js';
import { PresetComposeError } from '../org/preset-composer.js';
import type { OrgConfig } from '../org/org-config.repository.js';
import type { Preset } from '../org/preset.repository.js';

function preset(over: Partial<Preset> = {}): Preset {
  return {
    presetId: 'prs_01HZ0000000000000000000001',
    name: '管家-标准',
    orgId: null,
    version: 3,
    manifest: {
      systemPrompt: '你是组织管家。只做三件事：拆任务、查成员、改日程。',
      model: 'qwen3-flash-next',
      mcp: [
        {
          server: 'http://platform-core:8080/mcp',
          tools: ['task.create', 'task.get'],
          tokenRef: 'mcp:butler:self',
        },
      ],
      plugins: [
        { name: 'memory', package: '@dsh/plugin-memory', config: { window: 20 } },
      ],
    },
    status: 'published',
    publishedAt: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

function org(over: Partial<OrgConfig> = {}): OrgConfig {
  return {
    orgId: 'org-1',
    name: '信息技术部',
    parentOrgId: null,
    responsibilities: '负责公司 IT 运维与系统集成',
    members: [
      { uid: 'u1', role: 'owner' },
      { uid: 'u2', role: 'member' },
    ],
    subscriptions: ['dsh:knowledge'],
    schedules: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

const SERVER = 'http://platform-core:8080/mcp';
const AVAILABLE: Record<string, string[]> = {
  [SERVER]: ['task.create', 'task.get', 'task.extra'],
};

function render(
  over: Partial<Preset> = {},
  available: Record<string, string[]> = AVAILABLE,
) {
  return renderPresetPatch({ preset: preset(over), org: org() }, available);
}

describe('renderPresetPatch · 进程级补丁行（B32-I14a）', () => {
  it('MCP 与插件引用进入补丁渲染结果：insert 块可见，行形状对齐进程级口径', () => {
    const result = render();
    const yaml = result.patchYaml;

    expect(yaml).toContain('- insert:');
    expect(yaml).toContain(`- id: "${result.mcp[0]!.id}"`);
    expect(yaml).toContain('name: "@deepseek-ai/dsh-mcp-client"');
    expect(yaml).toContain(`serverName: "${result.mcp[0]!.id.slice(4)}"`);
    expect(yaml).toContain(`url: "${SERVER}"`);
    expect(yaml).toContain('transport: "streamable-http"');
    expect(yaml).toContain('headers: {}');
    expect(yaml).toContain(`- id: "${result.plugins[0]!.id}"`);
    expect(yaml).toContain('name: "@dsh/plugin-memory"');
    expect(yaml).toContain('window: 20');

    // 交集结果：非白名单工具 task.extra 不泄漏进允许清单。
    expect(result.mcp[0]!.tools).toEqual(['task.create', 'task.get']);
    expect(result.plugins[0]!).toEqual({
      id: 'plugin-memory',
      name: 'memory',
      package: '@dsh/plugin-memory',
      config: { window: 20 },
    });
  });

  it('id 稳定：两次渲染与重新调用（模拟跨进程重启）id 一致，匹配稳定句柄正则，无时间戳/随机/序号', () => {
    const a = render();
    const b = render();
    // 全新一次调用 = 新进程内重新渲染，id 必须仍可复算。
    const c = renderPresetPatch({ preset: preset(), org: org() }, AVAILABLE);

    expect(a.mcp).toEqual(b.mcp);
    expect(a.plugins).toEqual(b.plugins);
    expect(c.mcp).toEqual(a.mcp);
    expect(c.plugins).toEqual(a.plugins);

    for (const m of a.mcp) {
      expect(m.id).toMatch(/^mcp-[0-9a-f]{12}$/);
    }
    for (const p of a.plugins) {
      expect(p.id).toMatch(/^plugin-[A-Za-z0-9_-]+$/);
    }
  });

  it('幂等：同一输入两次渲染字节完全一致（含结尾换行），digest 相同且前缀可比对', () => {
    const a = render();
    const b = render();

    expect(a.patchYaml).toBe(b.patchYaml);
    expect(Buffer.from(a.patchYaml)).toEqual(Buffer.from(b.patchYaml));
    expect(a.patchYaml.endsWith('\n')).toBe(true);
    expect(a.digest).toBe(b.digest);
    expect(a.digestPrefix).toBe(a.digest.slice(0, 12));
    expect(a.digestPrefix).toMatch(/^[0-9a-f]{12}$/);
    expect(a.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('digest 随内容变化：交集工具收窄 / 模型变化后 digest 不同', () => {
    const base = render();
    const narrower = render(
      {},
      { [SERVER]: ['task.create'] },
    );
    const otherModel = preset({
      manifest: {
        systemPrompt: '换个人格',
        model: 'qwen-local',
        mcp: [{ server: SERVER, tools: ['task.create', 'task.get'] }],
      },
    });

    expect(narrower.digest).not.toBe(base.digest);
    expect(
      renderPresetPatch({ preset: otherModel, org: org() }, AVAILABLE).digest,
    ).not.toBe(base.digest);
  });

  it('工具交集为空 → PRESET_TOOL_INTERSECT_EMPTY：信息带 presetId/server/白名单，不静默放行', () => {
    const cases: Array<{ available: Record<string, string[]>; label: string }> = [
      { available: { [SERVER]: ['other.tool'] }, label: '可用工具与白名单不相交' },
      { available: {}, label: 'server 未出现在可用清单（不可达）' },
    ];

    for (const { available, label } of cases) {
      try {
        render({}, available);
        throw new Error(`应当抛错：${label}`);
      } catch (error) {
        expect(error).toBeInstanceOf(PresetRenderError);
        const rendered = error as PresetRenderError;
        expect(rendered.code).toBe(PRESET_TOOL_INTERSECT_EMPTY);
        expect(rendered.message).toContain(preset().presetId);
        expect(rendered.message).toContain(SERVER);
        expect(rendered.message).toContain('task.create');
      }
    }

    // 白名单为空：fail-closed，交集同样为空，不放行。
    const emptyWhitelist = preset({
      manifest: {
        model: 'm',
        mcp: [{ server: SERVER, tools: [] }],
      },
    });
    try {
      renderPresetPatch({ preset: emptyWhitelist, org: org() }, AVAILABLE);
      throw new Error('应当抛错：空白名单');
    } catch (error) {
      expect((error as PresetRenderError).code).toBe(PRESET_TOOL_INTERSECT_EMPTY);
    }
  });

  it('空 plugins / mcp 边界：纯 prompt 预设渲染成功，无 insert 块、无 mcp-/plugin- 行', () => {
    const bare = preset({ manifest: { systemPrompt: '只做人设', model: 'm' } });
    const result = renderPresetPatch({ preset: bare, org: org() }, {});

    expect(result.mcp).toEqual([]);
    expect(result.plugins).toEqual([]);
    expect(result.patchYaml).not.toContain('- insert:');
    expect(result.patchYaml).not.toContain('mcp-');
    expect(result.patchYaml).not.toContain('plugin-');
    expect(result.patchYaml.endsWith('\n')).toBe(true);
  });

  it('排序稳定：声明顺序倒序时产物按 id 升序，两次渲染字节一致', () => {
    const reversed = preset({
      manifest: {
        model: 'm',
        mcp: [
          { server: 'http://b.local/mcp', tools: ['b.tool'] },
          { server: 'http://a.local/mcp', tools: ['a.tool'] },
        ],
        plugins: [
          { name: 'zeta', package: '@dsh/plugin-zeta', config: {} },
          { name: 'alpha', package: '@dsh/plugin-alpha', config: {} },
        ],
      },
    });
    const available: Record<string, string[]> = {
      'http://b.local/mcp': ['b.tool'],
      'http://a.local/mcp': ['a.tool'],
    };

    const a = renderPresetPatch({ preset: reversed, org: org() }, available);
    const b = renderPresetPatch({ preset: reversed, org: org() }, available);

    expect(a.patchYaml).toBe(b.patchYaml);
    const mcpIds = a.mcp.map((m) => m.id);
    expect(mcpIds).toEqual([...mcpIds].sort());
    const pluginIds = a.plugins.map((p) => p.id);
    expect(pluginIds).toEqual([...pluginIds].sort());
  });

  it('非 published 预设拒绝：沿用 composer 的 not-published 语义，不自造第二入口', () => {
    const draft = preset({ status: 'draft' });
    try {
      renderPresetPatch({ preset: draft, org: org() }, AVAILABLE);
      throw new Error('应当抛错');
    } catch (error) {
      expect(error).toBeInstanceOf(PresetComposeError);
      expect((error as PresetComposeError).code).toBe('not-published');
    }
  });

  it('交集去重排序：白名单重复乱序 ∩ 可用工具 → 升序去重，非白名单工具不泄漏', () => {
    const messy = preset({
      manifest: {
        model: 'm',
        mcp: [{ server: SERVER, tools: ['b.tool', 'a.tool', 'b.tool'] }],
      },
    });
    const available = { [SERVER]: ['a.tool', 'b.tool', 'c.tool'] };
    const result = renderPresetPatch({ preset: messy, org: org() }, available);

    expect(result.mcp[0]!.tools).toEqual(['a.tool', 'b.tool']);
    expect(result.patchYaml).not.toContain('c.tool');
  });

  it('tokenRef 只进注释，补丁文本不出现明文密钥；允许清单留在注释与返回清单', () => {
    const result = render();
    const yaml = result.patchYaml;

    expect(yaml).toContain('# tokenRef: "mcp:butler:self"');
    expect(yaml).toContain('# allowedTools: ["task.create", "task.get"]');
    // tokenRef 是引用句柄，补丁内不得出现明文令牌字段。
    expect(yaml).not.toContain('apiKey:');
    expect(yaml).not.toContain('secret:');
    expect(result.mcp[0]!.tokenRef).toBe('mcp:butler:self');
  });
});
