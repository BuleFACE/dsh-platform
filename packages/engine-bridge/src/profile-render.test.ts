import { describe, expect, it } from 'vitest';
import {
  MCP_CLIENT_PACKAGE,
  RenderProfilePatchError,
  renderProfilePatch,
  type ProviderRoute,
  type RenderOrgConfig,
  type RenderPreset,
} from './profile-render.js';

const ROUTES: ProviderRoute[] = [
  { route: 'echo', provider: 'echo', models: ['echo-model'] },
  { route: 'doubao', provider: 'doubao', models: ['doubao-seed-evolving'] },
];

const ORG: RenderOrgConfig = {
  orgId: 'org-1',
  name: '演示组织',
  responsibilities: '平台运维',
};

function makePreset(overrides: Partial<RenderPreset> = {}): RenderPreset {
  return {
    presetId: 'ps_demo',
    name: '演示管家',
    systemPrompt: '你是演示管家。',
    model: 'echo-model',
    plugins: [],
    ...overrides,
  };
}

describe('renderProfilePatch · B30-I25 产物口径', () => {
  it('无插件：仅注册表启用覆盖行，无预设声明行 / 模型选择行 / insert 块', () => {
    const result = renderProfilePatch(makePreset(), ORG, ROUTES);

    expect(result.profileName).toBe('演示管家@echo');
    expect(result.patchYamlText).toBe(
      [
        '# B30-I25 · SDK profile patch（进程级固化；预设 × 模型路由单向渲染，本产物不落盘，落盘归 I10）',
        '# preset: "ps_demo" · org: "org-1" · route: "echo" · model: "echo-model"',
        '- id: "system-prompt"',
        '  config:',
        '    personaPrefix: "你是演示管家。"',
        '- id: "agent-preset-registry"',
        '  disabled: false',
        '',
      ].join('\n'),
    );
    expect(result.unrendered).toEqual([]);
    expect(result.patchYamlText).not.toContain('dsh-agent-preset');
    expect(result.patchYamlText).not.toContain('agent-default-model');
    expect(result.patchYamlText).not.toContain('mcp-manager');
  });

  it('systemPrompt 为空串 / 全空白：不输出 system-prompt 整段，也不出现 personaPrefix', () => {
    for (const systemPrompt of ['', '   ', '\t\n  ']) {
      const result = renderProfilePatch(makePreset({ systemPrompt }), ORG, ROUTES);
      const yaml = result.patchYamlText;
      expect(yaml).not.toContain('- id: "system-prompt"');
      expect(yaml).not.toContain('personaPrefix');
      expect(yaml).not.toContain('system-prompt');
    }
  });

  it('多行 SOP：换行转义为单行双引号标量内的 \\n，不产生 YAML block scalar 或真换行打断行结构', () => {
    const sop = '你是演示管家。\n职责：\n1. 受理工单\n2. 跟进闭环';
    const result = renderProfilePatch(makePreset({ systemPrompt: sop }), ORG, ROUTES);

    expect(result.patchYamlText).toBe(
      [
        '# B30-I25 · SDK profile patch（进程级固化；预设 × 模型路由单向渲染，本产物不落盘，落盘归 I10）',
        '# preset: "ps_demo" · org: "org-1" · route: "echo" · model: "echo-model"',
        '- id: "system-prompt"',
        '  config:',
        '    personaPrefix: "你是演示管家。\\n职责：\\n1. 受理工单\\n2. 跟进闭环"',
        '- id: "agent-preset-registry"',
        '  disabled: false',
        '',
      ].join('\n'),
    );
  });

  it('常规 npm 插件：不写进行内，进 unrendered[] 并保留原因，产物不含其名/包名', () => {
    const preset = makePreset({
      plugins: [
        { name: 'memory', package: '@dsh/plugin-memory', config: { window: 20, scope: 'session' } },
        {
          name: 'kb',
          package: '@dsh/plugin-kb',
          config: { endpoint: 'https://kb.local', apiKey: '${KB_API_KEY}' },
        },
      ],
    });

    const result = renderProfilePatch(preset, ORG, ROUTES);

    expect(result.unrendered).toEqual([
      { name: 'memory', package: '@dsh/plugin-memory', reason: 'regular-npm-plugin', detail: expect.any(String) },
      { name: 'kb', package: '@dsh/plugin-kb', reason: 'regular-npm-plugin', detail: expect.any(String) },
    ]);
    expect(result.patchYamlText).not.toContain('plugin-memory');
    expect(result.patchYamlText).not.toContain('plugin-kb');
    expect(result.patchYamlText).not.toContain('KB_API_KEY');
  });

  it('含密钥变量引用：本地脚本行内 ${VAR} 占位符原样透传，产物不含明文密钥', () => {
    const preset = makePreset({
      plugins: [
        {
          name: 'echo-provider',
          package: '/app/runtime/dsh/plugins/llm-echo.mjs',
          config: { apiKey: '${KB_API_KEY}', token: '${mcp:hub:docs}' },
        },
      ],
    });

    const result = renderProfilePatch(preset, ORG, ROUTES);
    const yaml = result.patchYamlText;

    expect(yaml).toContain('apiKey: "${KB_API_KEY}"');
    expect(yaml).toContain('token: "${mcp:hub:docs}"');
    expect(yaml).not.toContain('sk-abc123');
    expect(result.unrendered).toEqual([]);
  });

  it('带一个 mcp 条目 + 常规插件：mcp-client 落 - insert: 行；常规插件进 unrendered；不走 manager 形状', () => {
    const preset = makePreset({
      plugins: [
        {
          name: 'docs-mcp',
          package: MCP_CLIENT_PACKAGE,
          config: {
            transport: 'streamable-http',
            url: 'https://mcp.local/docs',
            toolCallTimeoutMs: 10_000,
            failOnStartupError: false,
          },
        },
        { name: 'memory', package: '@dsh/plugin-memory', config: { window: 20 } },
      ],
    });

    const result = renderProfilePatch(preset, ORG, ROUTES);
    const yaml = result.patchYamlText;

    expect(yaml).toContain('- insert:');
    expect(yaml).toContain('- id: "mcp-docs-mcp"');
    expect(yaml).toContain(`name: "${MCP_CLIENT_PACKAGE}"`);
    expect(yaml).toContain('serverName: "docs-mcp"');
    expect(yaml).toContain('transport: "streamable-http"');
    expect(yaml).toContain('url: "https://mcp.local/docs"');
    expect(yaml).toContain('headers: {}');

    expect(yaml).not.toContain('mcp-manager');
    expect(yaml).not.toContain('servers:');
    expect(yaml).not.toContain('toolCallTimeoutMs');
    expect(yaml).not.toContain('failOnStartupError');
    expect(yaml).not.toContain('agent-default-model');

    expect(result.unrendered).toEqual([
      { name: 'memory', package: '@dsh/plugin-memory', reason: 'regular-npm-plugin', detail: expect.any(String) },
    ]);

    expect(yaml).toBe(
      [
        '# B30-I25 · SDK profile patch（进程级固化；预设 × 模型路由单向渲染，本产物不落盘，落盘归 I10）',
        '# preset: "ps_demo" · org: "org-1" · route: "echo" · model: "echo-model"',
        '- id: "system-prompt"',
        '  config:',
        '    personaPrefix: "你是演示管家。"',
        '- id: "agent-preset-registry"',
        '  disabled: false',
        '- insert:',
        '    - id: "mcp-docs-mcp"',
        `      name: "${MCP_CLIENT_PACKAGE}"`,
        '      config:',
        '        serverName: "docs-mcp"',
        '        transport: "streamable-http"',
        '        url: "https://mcp.local/docs"',
        '        headers: {}',
        '',
      ].join('\n'),
    );
  });

  it('stdio 形态 mcp 条目：command/args/env/cwd 进 config，不写 url/headers', () => {
    const preset = makePreset({
      plugins: [
        {
          name: 'local-mem',
          package: MCP_CLIENT_PACKAGE,
          config: {
            transport: 'stdio',
            command: 'npx',
            args: ['-y', '@deepseek-ai/mem-server'],
            env: { MEM_HOME: '/data/mem' },
            cwd: '/opt/mem',
          },
        },
      ],
    });

    const result = renderProfilePatch(preset, ORG, ROUTES);
    const yaml = result.patchYamlText;

    expect(yaml).toContain('- id: "mcp-local-mem"');
    expect(yaml).toContain('serverName: "local-mem"');
    expect(yaml).toContain('transport: "stdio"');
    expect(yaml).toContain('command: "npx"');
    expect(yaml).toContain('args: ["-y", "@deepseek-ai/mem-server"]');
    expect(yaml).toContain('"MEM_HOME": "/data/mem"');
    expect(yaml).toContain('cwd: "/opt/mem"');
    expect(yaml).not.toContain('url:');
    expect(yaml).not.toContain('headers:');
  });

  it('本地脚本：绝对路径直接作为 name；相对路径按基准目录归一成绝对路径', () => {
    const preset = makePreset({
      plugins: [
        { name: 'echo-abs', package: '/app/runtime/dsh/plugins/llm-echo.mjs', config: {} },
        { name: 'echo-rel', package: './llm-echo.mjs', config: { mode: 'echo' } },
      ],
    });

    const result = renderProfilePatch(preset, ORG, ROUTES, { localPluginBaseDir: '/app/runtime/dsh/plugins' });
    const yaml = result.patchYamlText;

    expect(yaml).toContain('name: "/app/runtime/dsh/plugins/llm-echo.mjs"');
    expect(yaml).toContain('name: "/app/runtime/dsh/plugins/llm-echo.mjs"');
    expect(result.unrendered).toEqual([]);
  });

  it('本地脚本相对路径且无基准目录：进 unrendered[]，不写进行内', () => {
    const preset = makePreset({
      plugins: [{ name: 'echo-rel', package: './llm-echo.mjs', config: {} }],
    });

    const result = renderProfilePatch(preset, ORG, ROUTES);

    expect(result.unrendered).toEqual([
      { name: 'echo-rel', package: './llm-echo.mjs', reason: 'local-script-relative-no-base', detail: expect.any(String) },
    ]);
    expect(result.patchYamlText).not.toContain('llm-echo.mjs');
  });
});

describe('renderProfilePatch · 进程组合口径', () => {
  it('同预设两个 route 的 profileName 不同名（一进程一组合）', () => {
    const echo = renderProfilePatch(makePreset(), ORG, ROUTES);
    const doubao = renderProfilePatch(
      makePreset({ model: 'doubao-seed-evolving' }),
      ORG,
      ROUTES,
    );

    expect(echo.profileName).toBe('演示管家@echo');
    expect(doubao.profileName).toBe('演示管家@doubao');
    expect(echo.profileName).not.toBe(doubao.profileName);
  });

  it('模型不在任何路由清单内：fail-loud 抛 model-not-in-route', () => {
    const preset = makePreset({ model: 'unknown-model' });

    expect(() => renderProfilePatch(preset, ORG, ROUTES)).toThrow(RenderProfilePatchError);
    expect(() => renderProfilePatch(preset, ORG, ROUTES)).toThrow(/model-not-in-route|不在任何全局 provider 路由/);
  });

  it('模型同时命中多条路由：fail-loud 抛 ambiguous-model-route', () => {
    const shared: ProviderRoute[] = [
      { route: 'r1', provider: 'p1', models: ['shared-model'] },
      { route: 'r2', provider: 'p2', models: ['shared-model'] },
    ];
    const preset = makePreset({ model: 'shared-model' });

    expect(() => renderProfilePatch(preset, ORG, shared)).toThrow(RenderProfilePatchError);
    expect(() => renderProfilePatch(preset, ORG, shared)).toThrow(/ambiguous-model-route|同时命中多条路由/);
  });
});
