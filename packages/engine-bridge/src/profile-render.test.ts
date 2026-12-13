import { describe, expect, it } from 'vitest';
import {
  MCP_CLIENT_PACKAGE,
  PERSONA_PLUGIN_ID,
  PERSONA_PLUGIN_PACKAGE,
  PLATFORM_PLUGIN_PACKAGES,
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
  it('无插件：注册表启用覆盖行 + persona 行，无预设声明行 / 模型选择行', () => {
    const result = renderProfilePatch(makePreset(), ORG, ROUTES);

    expect(result.profileName).toBe('演示管家@echo');
    expect(result.patchYamlText).toBe(
      [
        '# B30-I25 · SDK profile patch（进程级固化；预设 × 模型路由单向渲染，本产物不落盘，落盘归 I10）',
        '# preset: "ps_demo" · org: "org-1" · route: "echo" · model: "echo-model"',
        '# persona: systemPrompt 由 @deepseek-ai/dsh-persona 插件行承载（config.prefix），正文不在此重复',
        '- id: "agent-preset-registry"',
        '  disabled: false',
        '- insert:',
        '    - id: "dsh-persona"',
        '      name: "@deepseek-ai/dsh-persona"',
        '      config:',
        '        prefix: "你是演示管家。"',
        '',
      ].join('\n'),
    );
    expect(result.unrendered).toEqual([]);
    expect(result.patchYamlText).not.toContain('dsh-agent-preset');
    expect(result.patchYamlText).not.toContain('agent-default-model');
    expect(result.patchYamlText).not.toContain('mcp-manager');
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
        '# persona: systemPrompt 由 @deepseek-ai/dsh-persona 插件行承载（config.prefix），正文不在此重复',
        '- id: "agent-preset-registry"',
        '  disabled: false',
        '- insert:',
        '    - id: "dsh-persona"',
        '      name: "@deepseek-ai/dsh-persona"',
        '      config:',
        '        prefix: "你是演示管家。"',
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

describe('renderProfilePatch · B37-I02 人设落成 dsh-persona 插件行', () => {
  /** 取 persona 行的 config（值按 JSON 双引号标量解码回原文；找不到该行返回 undefined）。 */
  function personaConfig(yaml: string): Record<string, string> | undefined {
    const lines = yaml.split('\n');
    const start = lines.findIndex((line) => line.includes(`name: "${PERSONA_PLUGIN_PACKAGE}"`));
    if (start === -1) return undefined;
    const config: Record<string, string> = {};
    for (let i = start + 1; i < lines.length; i += 1) {
      const line = lines[i] as string;
      if (/^ {4}- /.test(line)) break; // 下一条 insert 行
      const matched = /^ {8}([A-Za-z0-9_]+): (".*")$/.exec(line);
      if (matched) config[matched[1] as string] = JSON.parse(matched[2] as string) as string;
    }
    return config;
  }

  it('判据 5：非空 systemPrompt（含多行/组织段）→ 出现 dsh-persona 行，带 id，config.prefix 承载全文，不再只出注释', () => {
    const systemPrompt = '你是演示管家（软件工厂的对话者）。\n\n## 组织上下文\n- 组织：演示组织\n- 职责：平台运维';
    const result = renderProfilePatch(makePreset({ systemPrompt }), ORG, ROUTES);
    const yaml = result.patchYamlText;

    expect(yaml).toContain(`name: "${PERSONA_PLUGIN_PACKAGE}"`);
    expect(yaml).toContain(`- id: "${PERSONA_PLUGIN_ID}"`);
    expect(yaml).toContain('- insert:');
    expect(personaConfig(yaml)?.prefix).toBe(systemPrompt);
    expect(personaConfig(yaml)).not.toHaveProperty('suffix');
    // 反面：不得再只留一行注释
    expect(yaml).not.toContain('systemPrompt 留痕');
    expect(yaml).not.toContain('装配归后续 issue');
    expect(result.unrendered).toEqual([]);
  });

  it('判据 5：单行 systemPrompt 时 config.prefix 逐字承载（引号/井号等 YAML 敏感字符安全）', () => {
    const systemPrompt = '你是"对话者"：见 #tag 与其后 100% 内容';
    const result = renderProfilePatch(makePreset({ systemPrompt }), ORG, ROUTES);

    expect(personaConfig(result.patchYamlText)?.prefix).toBe(systemPrompt);
  });

  it('判据 6：空白 systemPrompt（空串 / 纯空格 / 纯换行）→ 不出 persona 条目，也不出 persona 注释', () => {
    for (const blank of ['', '   ', '\n\n\t']) {
      const result = renderProfilePatch(makePreset({ systemPrompt: blank }), ORG, ROUTES);
      const yaml = result.patchYamlText;

      expect(yaml).not.toContain(PERSONA_PLUGIN_PACKAGE);
      expect(yaml).not.toContain(PERSONA_PLUGIN_ID);
      expect(yaml).not.toContain('# persona:');
      expect(yaml).not.toContain('- insert:');
      expect(result.unrendered).toEqual([]);
    }
  });

  it('判据 7：dsh 自带包档（dsh-persona）被渲染成行；第三方 npm 插件仍进 unrendered', () => {
    const preset = makePreset({
      plugins: [
        { name: 'persona-explicit', package: PERSONA_PLUGIN_PACKAGE, config: { suffix: '（尾部补充）' } },
        { name: 'memory', package: '@dsh/plugin-memory', config: { window: 20 } },
      ],
    });

    const result = renderProfilePatch(preset, ORG, ROUTES);
    const yaml = result.patchYamlText;

    expect(yaml).toContain('- id: "plugin-persona-explicit"');
    expect(yaml).toContain('suffix: "（尾部补充）"');
    expect(result.unrendered).toEqual([
      { name: 'memory', package: '@dsh/plugin-memory', reason: 'regular-npm-plugin', detail: expect.any(String) },
    ]);
    expect(yaml).not.toContain('plugin-memory');
  });
});

describe('renderProfilePatch · B37-I03a 平台自带插件档', () => {
  const FOURLIB = '@dsh/dsh-plugin-fourlib-context';

  it('判据 1：命平台档 → `- id: plugin-…` + `name: <平台包名>` + config 原样透传', () => {
    const preset = makePreset({
      plugins: [
        {
          name: 'fourlib-context',
          package: FOURLIB,
          config: { enabled: true, order: 100, slots: { memory: true } },
        },
      ],
    });

    const result = renderProfilePatch(preset, ORG, ROUTES);
    const yaml = result.patchYamlText;

    expect(yaml).toContain('- insert:');
    expect(yaml).toContain('- id: "plugin-fourlib-context"');
    expect(yaml).toContain(`name: "${FOURLIB}"`);
    // config 原样透传（标量 + 嵌套对象）
    expect(yaml).toContain('enabled: true');
    expect(yaml).toContain('order: 100');
    expect(yaml).toContain('slots:');
    expect(yaml).toContain('memory: true');
    // 命中平台档即不落 unrendered
    expect(result.unrendered).toEqual([]);
    // 既有档位不受影响
    expect(yaml).toContain(`name: "${PERSONA_PLUGIN_PACKAGE}"`);
  });

  it('判据 1·空 config → `config: {}`（与 dsh 自带包档同一形状）', () => {
    const preset = makePreset({ plugins: [{ name: 'fourlib-context', package: FOURLIB, config: {} }] });

    expect(renderProfilePatch(preset, ORG, ROUTES).patchYamlText).toContain('config: {}');
  });

  it('判据 1·给 platformPluginRuntimeDir → `name` 落运行时卷内绝对路径（免 profile 侧投放）', () => {
    const preset = makePreset({
      plugins: [{ name: 'fourlib-context', package: FOURLIB, config: { enabled: true } }],
    });

    const result = renderProfilePatch(preset, ORG, ROUTES, {
      platformPluginRuntimeDir: '/app/runtime/dsh',
    });
    const entry = PLATFORM_PLUGIN_PACKAGES.get(FOURLIB)?.runtimeEntry;

    expect(entry).toBeDefined();
    expect(result.patchYamlText).toContain(
      `name: "/app/runtime/dsh/${entry as string}"`,
    );
  });

  it('判据 2（回归）：未登记第三方 npm 包仍进 unrendered[]，不因新档被放开', () => {
    const preset = makePreset({
      plugins: [
        { name: 'fourlib-context', package: FOURLIB, config: {} },
        { name: 'memory', package: '@dsh/plugin-memory', config: { window: 20 } },
        { name: 'kb', package: '@dsh/plugin-kb', config: { endpoint: 'https://kb.local' } },
      ],
    });

    const result = renderProfilePatch(preset, ORG, ROUTES);
    const yaml = result.patchYamlText;

    expect(result.unrendered).toEqual([
      { name: 'memory', package: '@dsh/plugin-memory', reason: 'regular-npm-plugin', detail: expect.any(String) },
      { name: 'kb', package: '@dsh/plugin-kb', reason: 'regular-npm-plugin', detail: expect.any(String) },
    ]);
    expect(yaml).not.toContain('plugin-memory');
    expect(yaml).not.toContain('plugin-kb');
  });

  it('判据 3（回归）：平台档与 mcp / 本地脚本 / persona 混排，三类既有行形状不回退', () => {
    const preset = makePreset({
      plugins: [
        { name: 'fourlib-context', package: FOURLIB, config: { enabled: true } },
        { name: 'docs-mcp', package: MCP_CLIENT_PACKAGE, config: { url: 'https://mcp.local/docs' } },
        { name: 'echo-abs', package: '/app/runtime/dsh/plugins/llm-echo.mjs', config: {} },
        { name: 'persona-explicit', package: PERSONA_PLUGIN_PACKAGE, config: { suffix: '（尾）' } },
        { name: 'third', package: '@dsh/plugin-third', config: {} },
      ],
    });

    const result = renderProfilePatch(preset, ORG, ROUTES);
    const yaml = result.patchYamlText;

    expect(yaml).toContain('- id: "plugin-fourlib-context"');
    expect(yaml).toContain('- id: "plugin-persona-explicit"');
    expect(yaml).toContain('suffix: "（尾）"');
    expect(yaml).toContain('- id: "mcp-docs-mcp"');
    expect(yaml).toContain('serverName: "docs-mcp"');
    expect(yaml).toContain('name: "/app/runtime/dsh/plugins/llm-echo.mjs"');
    expect(yaml).toContain(`- id: "${PERSONA_PLUGIN_ID}"`);
    expect(result.unrendered).toEqual([
      { name: 'third', package: '@dsh/plugin-third', reason: 'regular-npm-plugin', detail: expect.any(String) },
    ]);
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
