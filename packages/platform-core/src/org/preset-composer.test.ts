import { describe, expect, it } from 'vitest';
import { composePreset, formatOrgSection, PresetComposeError } from './preset-composer.js';
import type { OrgConfig } from './org-config.repository.js';
import type { Preset } from './preset.repository.js';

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
        { server: 'http://platform-core:8080/mcp', tools: ['task.create', 'task.get', 'task.update'], tokenRef: 'mcp:butler:self' },
      ],
      tools: ['task.create'],
      skills: [],
      limits: { maxTurns: 8, timeoutSec: 120, tokenBudget: 20000 },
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

describe('composePreset 合成结果形状（B29-I27）', () => {
  it('顶层严格只有 systemPrompt / model / mcp / plugins（**不含 agentPreset**）', () => {
    const out = composePreset({ preset: preset(), org: org() });
    expect(Object.keys(out).sort()).toEqual(['mcp', 'meta', 'model', 'plugins', 'systemPrompt']);
    expect(out).not.toHaveProperty('agentPreset');
    expect(JSON.stringify(out)).not.toContain('agentPreset');
  });

  it('systemPrompt = 预设 prompt + 组织段；组织名与职责都在，成员不在', () => {
    const out = composePreset({ preset: preset(), org: org() });
    expect(out.systemPrompt.startsWith('你是组织管家。')).toBe(true);
    expect(out.systemPrompt).toContain('## 组织上下文');
    expect(out.systemPrompt).toContain('信息技术部');
    expect(out.systemPrompt).toContain('负责公司 IT 运维与系统集成');
    // 花名册不进 prompt（PII + 预设禁写人名同一理由）
    expect(out.systemPrompt).not.toContain('u1');
    expect(out.systemPrompt).not.toContain('u2');
    expect(out.systemPrompt).not.toContain('owner');
  });

  it('model 取 manifest.model；缺失时用部署级默认；两者皆无则报 model-missing', () => {
    expect(composePreset({ preset: preset(), org: org() }).model).toBe('qwen3-flash-next');

    const noModel = preset({ manifest: { systemPrompt: 'x' } });
    expect(composePreset({ preset: noModel, org: org() }, { defaultModel: 'qwen-local' }).model).toBe('qwen-local');
    expect(() => composePreset({ preset: noModel, org: org() })).toThrow(PresetComposeError);
    try {
      composePreset({ preset: noModel, org: org() });
    } catch (error) {
      expect((error as PresetComposeError).code).toBe('model-missing');
    }
  });

  it('mcp 归一：tools 去重排序、lazy/timeoutMs 补缺省、tokenRef 保留引用句柄', () => {
    const out = composePreset({ preset: preset(), org: org() });
    expect(out.mcp).toEqual([
      {
        server: 'http://platform-core:8080/mcp',
        tools: ['task.create', 'task.get', 'task.update'],
        lazy: true,
        timeoutMs: 15000,
        tokenRef: 'mcp:butler:self',
      },
    ]);

    const dedup = composePreset({
      preset: preset({ manifest: { model: 'm', mcp: [{ server: 'http://a/mcp', tools: ['b', 'a', 'b'], lazy: false, timeout: 3000 }] } }),
      org: org(),
    });
    expect(dedup.mcp[0]).toEqual({ server: 'http://a/mcp', tools: ['a', 'b'], lazy: false, timeoutMs: 3000 });
    expect(dedup.mcp[0]).not.toHaveProperty('tokenRef');
  });

  it('mcp 缺省（未声明）→ 空数组：管家没有工具面，而不是「全部允许」', () => {
    const out = composePreset({ preset: preset({ manifest: { model: 'm' } }), org: org() });
    expect(out.mcp).toEqual([]);
  });

  it('plugins 透传：顺序保持声明顺序，name/package/config 原样归一', () => {
    const out = composePreset({
      preset: preset({
        manifest: {
          model: 'm',
          plugins: [
            { name: 'memory', package: '@dsh/plugin-memory', config: { window: 20 } },
            { name: 'notify', package: '@dsh/plugin-notify', config: { channel: 'mail' } },
          ],
        },
      }),
      org: org(),
    });
    expect(out.plugins).toEqual([
      { name: 'memory', package: '@dsh/plugin-memory', config: { window: 20 } },
      { name: 'notify', package: '@dsh/plugin-notify', config: { channel: 'mail' } },
    ]);
  });

  it('plugins 缺省（未声明）→ 空数组', () => {
    const out = composePreset({ preset: preset({ manifest: { model: 'm' } }), org: org() });
    expect(out.plugins).toEqual([]);
  });

  it('插件配置敏感字段允许 ${VAR} 变量引用，非敏感配置原样保留', () => {
    const out = composePreset({
      preset: preset({
        manifest: {
          model: 'm',
          plugins: [
            { name: 'kb', package: '@dsh/plugin-kb', config: { apiKey: '${KB_API_KEY}', endpoint: 'https://kb.local' } },
          ],
        },
      }),
      org: org(),
    });
    expect(out.plugins?.[0]?.config).toEqual({ apiKey: '${KB_API_KEY}', endpoint: 'https://kb.local' });
  });

  it('meta 带 presetId / presetVersion / orgId / digest，且顶层不含 version 之类散字段', () => {
    const out = composePreset({ preset: preset(), org: org() });
    expect(out.meta).toMatchObject({ presetId: preset().presetId, presetVersion: 3, orgId: 'org-1' });
    expect(out.meta.digest).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('composePreset 守卫（B29-I27）', () => {
  it('draft 预设拒合成（不在生产上跑草稿人格）', () => {
    try {
      composePreset({ preset: preset({ status: 'draft' }), org: org() });
      throw new Error('应当抛错');
    } catch (error) {
      expect((error as PresetComposeError).code).toBe('not-published');
    }
  });

  it('组织专属预设不能跨组织用（平台通用 orgId=null 可以）', () => {
    const scoped = preset({ orgId: 'org-2' });
    try {
      composePreset({ preset: scoped, org: org() });
      throw new Error('应当抛错');
    } catch (error) {
      expect((error as PresetComposeError).code).toBe('org-mismatch');
    }
    expect(composePreset({ preset: preset({ orgId: 'org-1' }), org: org() }).meta.orgId).toBe('org-1');
  });

  it('mcp 非法：非 http(s) URL / 非数组 / 重复 server / tools 含空串 / lazy 非布尔 / timeout 非正整数', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ model: 'm', mcp: [{ server: 'stdio://x' }] }, 'bad-mcp'],
      [{ model: 'm', mcp: 'nope' }, 'bad-manifest'],
      [{ model: 'm', mcp: [{ server: 'http://a/mcp' }, { server: 'http://a/mcp' }] }, 'duplicate-mcp-server'],
      [{ model: 'm', mcp: [{ server: 'http://a/mcp', tools: [''] }] }, 'bad-mcp'],
      [{ model: 'm', mcp: [{ server: 'http://a/mcp', lazy: 'yes' }] }, 'bad-mcp'],
      [{ model: 'm', mcp: [{ server: 'http://a/mcp', timeoutMs: 0 }] }, 'bad-mcp'],
      [{ model: 42 }, 'bad-manifest'],
      [{ model: 'm', systemPrompt: { a: 1 } }, 'bad-manifest'],
      [{ model: 'm', mcp: [{ server: 'http://a/mcp', tokenRef: '' }] }, 'bad-mcp'],
    ];
    for (const [manifest, code] of cases) {
      try {
        composePreset({ preset: preset({ manifest }), org: org() });
        throw new Error(`应当抛错：${JSON.stringify(manifest)}`);
      } catch (error) {
        expect((error as PresetComposeError).code, JSON.stringify(manifest)).toBe(code);
      }
    }
  });

  it('plugins 非法：明文 apiKey/secret/token 被拒；形状非法各归其错', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ model: 'm', plugins: [{ name: 'kb', package: 'p', config: { apiKey: 'sk-abc123' } }] }, 'bad-plugin'],
      [{ model: 'm', plugins: [{ name: 'kb', package: 'p', config: { token: 'plain-token' } }] }, 'bad-plugin'],
      [{ model: 'm', plugins: [{ name: 'kb', package: 'p', config: { nested: { secret: 'plain' } } }] }, 'bad-plugin'],
      [{ model: 'm', plugins: 'nope' }, 'bad-manifest'],
      [{ model: 'm', plugins: [42] }, 'bad-plugin'],
      [{ model: 'm', plugins: [{ package: 'p' }] }, 'bad-plugin'],
      [{ model: 'm', plugins: [{ name: '', package: 'p' }] }, 'bad-plugin'],
      [{ model: 'm', plugins: [{ name: 'x', package: '' }] }, 'bad-plugin'],
      [{ model: 'm', plugins: [{ name: 'x', package: 'p', config: [] }] }, 'bad-plugin'],
      [{ model: 'm', plugins: [{ name: 'x', package: 'p' }, { name: 'x', package: 'q' }] }, 'bad-plugin'],
    ];
    for (const [manifest, code] of cases) {
      try {
        composePreset({ preset: preset({ manifest }), org: org() });
        throw new Error(`应当抛错：${JSON.stringify(manifest)}`);
      } catch (error) {
        expect((error as PresetComposeError).code, JSON.stringify(manifest)).toBe(code);
      }
    }
  });

  it('manifest 不是对象（数组/字符串）→ bad-manifest', () => {    for (const manifest of [null, 'x', []] as unknown as Record<string, unknown>[]) {
      try {
        composePreset({ preset: preset({ manifest }), org: org() });
        throw new Error('应当抛错');
      } catch (error) {
        expect((error as PresetComposeError).code).toBe('bad-manifest');
      }
    }
  });
});

describe('composePreset 确定性（digest）', () => {
  it('同一输入两次合成 digest 相同；换版本 / 换组织 / 改 prompt 都变', () => {
    const a = composePreset({ preset: preset(), org: org() });
    const b = composePreset({ preset: preset(), org: org() });
    expect(a.meta.digest).toBe(b.meta.digest);

    const v4 = composePreset({ preset: preset({ version: 4 }), org: org() });
    expect(v4.meta.digest).not.toBe(a.meta.digest);

    const otherOrg = composePreset({ preset: preset(), org: org({ orgId: 'org-2', name: '财务部' }) });
    expect(otherOrg.meta.digest).not.toBe(a.meta.digest);

    const otherPrompt = composePreset({
      preset: preset({ manifest: { ...preset().manifest, systemPrompt: '换个人格' } }),
      org: org(),
    });
    expect(otherPrompt.meta.digest).not.toBe(a.meta.digest);

    const withPlugins = composePreset({
      preset: preset({ manifest: { model: 'm', plugins: [{ name: 'x', package: 'p', config: { a: 1 } }] } }),
      org: org(),
    });
    const withoutPlugins = composePreset({ preset: preset({ manifest: { model: 'm' } }), org: org() });
    expect(withPlugins.meta.digest).not.toBe(withoutPlugins.meta.digest);
  });

  it('组织 responsibilities 为空时组织段只留组织名；两者都空则不出组织段', () => {
    const noDuty = composePreset({ preset: preset(), org: org({ responsibilities: '' }) });
    expect(noDuty.systemPrompt).toContain('- 组织：信息技术部');
    expect(noDuty.systemPrompt).not.toContain('- 职责：');

    expect(formatOrgSection({ name: '   ', responsibilities: '  ' })).toBe('');
    const bare = composePreset({
      preset: preset({ manifest: { model: 'm' } }),
      org: org({ name: '', responsibilities: '' }),
    });
    expect(bare.systemPrompt).toBe('');
  });
});
