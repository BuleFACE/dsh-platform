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

describe('renderProfilePatch · 四例快照', () => {
  it('无插件：仅预设声明行 + 默认模型行，无 mcp-manager / 插件行', () => {
    const result = renderProfilePatch(makePreset(), ORG, ROUTES);

    expect(result.profileName).toBe('演示管家@echo');
    expect(result.patchYamlText).toBe(
      [
        '# B30-I09 · profile patch（进程级固化；预设 × 模型路由单向渲染，本产物不落盘，落盘归 I10）',
        '# preset: "ps_demo" · org: "org-1" · route: "echo" · model: "echo-model"',
        '# systemPrompt 留痕：具体 persona/instructions 插件行装配归后续 issue',
        '- id: preset-演示管家',
        "  name: '@deepseek-ai/dsh-agent-preset'",
        '  config:',
        '    id: "ps_demo"',
        '    name: "演示管家"',
        '    plugins: []',
        '- id: agent-default-model',
        "  name: '@deepseek-ai/dsh-agent-default-model'",
        '  config:',
        '    provider: "echo"',
        '    model: "echo-model"',
        '',
      ].join('\n'),
    );
    expect(result.patchYamlText).not.toContain('mcp-manager');
  });

  it('带插件：常规插件落预设声明行的 config.plugins 子插件行', () => {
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

    expect(result.patchYamlText).toBe(
      [
        '# B30-I09 · profile patch（进程级固化；预设 × 模型路由单向渲染，本产物不落盘，落盘归 I10）',
        '# preset: "ps_demo" · org: "org-1" · route: "echo" · model: "echo-model"',
        '# systemPrompt 留痕：具体 persona/instructions 插件行装配归后续 issue',
        '- id: preset-演示管家',
        "  name: '@deepseek-ai/dsh-agent-preset'",
        '  config:',
        '    id: "ps_demo"',
        '    name: "演示管家"',
        '    plugins:',
        '      - id: "memory"',
        '        name: "@dsh/plugin-memory"',
        '        config:',
        '          window: 20',
        '          scope: "session"',
        '      - id: "kb"',
        '        name: "@dsh/plugin-kb"',
        '        config:',
        '          endpoint: "https://kb.local"',
        '          apiKey: "${KB_API_KEY}"',
        '- id: agent-default-model',
        "  name: '@deepseek-ai/dsh-agent-default-model'",
        '  config:',
        '    provider: "echo"',
        '    model: "echo-model"',
        '',
      ].join('\n'),
    );
  });

  it('含密钥变量引用：${VAR} 占位符原样透传，产物不含明文密钥', () => {
    const preset = makePreset({
      plugins: [
        {
          name: 'kb',
          package: '@dsh/plugin-kb',
          config: { endpoint: 'https://kb.local', apiKey: '${KB_API_KEY}', token: '${mcp:hub:docs}' },
        },
      ],
    });

    const result = renderProfilePatch(preset, ORG, ROUTES);

    expect(result.patchYamlText).toContain('apiKey: "${KB_API_KEY}"');
    expect(result.patchYamlText).toContain('token: "${mcp:hub:docs}"');
    expect(result.patchYamlText).not.toContain('sk-abc123');
    expect(result.patchYamlText).not.toContain('plain-token');
  });

  it('带一个 mcp 条目：作为 - insert: 的 dsh-mcp-client 行，不写 mcp-manager.servers', () => {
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

    // 落在 - insert: 下的 mcp-client 行；id = mcp-<serverName>，serverName 对得上。
    expect(yaml).toContain('- insert:');
    expect(yaml).toContain('- id: "mcp-docs-mcp"');
    expect(yaml).toContain(`name: "${MCP_CLIENT_PACKAGE}"`);
    expect(yaml).toContain('serverName: "docs-mcp"');
    expect(yaml).toContain('transport: "streamable-http"');
    expect(yaml).toContain('url: "https://mcp.local/docs"');
    expect(yaml).toContain('headers: {}');

    // 不走 manager 形状：headless 未挂 mcp-manager，写 servers 段会 entry not found。
    expect(yaml).not.toContain('mcp-manager');
    expect(yaml).not.toContain('servers:');
    // 进程级固化行不带超时/启动失败开关（这些归 per-turn 合成 patch）。
    expect(yaml).not.toContain('toolCallTimeoutMs');
    expect(yaml).not.toContain('failOnStartupError');

    // 常规插件仍在预设子插件行下。
    expect(yaml).toContain('- id: "memory"');
    expect(yaml).toContain('name: "@dsh/plugin-memory"');

    expect(yaml).toBe(
      [
        '# B30-I09 · profile patch（进程级固化；预设 × 模型路由单向渲染，本产物不落盘，落盘归 I10）',
        '# preset: "ps_demo" · org: "org-1" · route: "echo" · model: "echo-model"',
        '# systemPrompt 留痕：具体 persona/instructions 插件行装配归后续 issue',
        '- id: preset-演示管家',
        "  name: '@deepseek-ai/dsh-agent-preset'",
        '  config:',
        '    id: "ps_demo"',
        '    name: "演示管家"',
        '    plugins:',
        '      - id: "memory"',
        '        name: "@dsh/plugin-memory"',
        '        config:',
        '          window: 20',
        '- insert:',
        '    - id: "mcp-docs-mcp"',
        `      name: "${MCP_CLIENT_PACKAGE}"`,
        '      config:',
        '        serverName: "docs-mcp"',
        '        transport: "streamable-http"',
        '        url: "https://mcp.local/docs"',
        '        headers: {}',
        '- id: agent-default-model',
        "  name: '@deepseek-ai/dsh-agent-default-model'",
        '  config:',
        '    provider: "echo"',
        '    model: "echo-model"',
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
