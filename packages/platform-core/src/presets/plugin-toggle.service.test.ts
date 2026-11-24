import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PlatformConfig, PluginConfig } from '../config/config.loader.js';
import type { AuditService } from '../audit/audit.service.js';
import { HmacFragmentVerifier, McpFragmentService } from '../mcp/fragment.js';
import { FileNonceStore } from '../mcp/nonce-store.js';
import { DerivedTokenService, MainTokenService } from '../mcp/tokens.js';
import { McpAuditLog } from '../mcp/audit.js';
import { SessionBindStore } from '../mcp/bind.js';
import { BindService, type SessionBindPort } from '../mcp/bind-service.js';
import type { McpTokenServices } from '../mcp/mcp-factory.js';
import { PresetRegistryService } from './preset-registry.service.js';
import { PluginToggleService, type ToggleResult } from './plugin-toggle.service.js';

const SECRET = 'test-secret';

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

interface Harness {
  toggle: PluginToggleService;
  registry: PresetRegistryService;
  bind: BindService;
}

function makeHarness(registryOverrides: PluginConfig[] = [MEMORY, MCP]): Harness {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'plugin-toggle-'));
  const nonce = new FileNonceStore({ filePath: path.join(stateDir, 'nonces.json') });
  const fragment = new McpFragmentService(
    new HmacFragmentVerifier(SECRET),
    { endpointWhitelist: ['agent-memory', 'mcp-hub', 'locked'], tokenRefNamespaceWhitelist: ['mcp:hub:'] },
    nonce,
  );
  const main = new MainTokenService();
  const derived = new DerivedTokenService(main);
  const tokens: McpTokenServices = { main, derived, ttlMs: 60_000 };
  const store = new SessionBindStore();
  const auditLog = new McpAuditLog();
  const port: SessionBindPort = { has: () => true, isBusy: () => false };
  const bind = new BindService(store, fragment, derived, auditLog, port, { platformAllow: ['*'] });

  const config = {
    mcp: { fragment: { hmacSecret: SECRET }, derivedTokenTtlMs: 60_000 },
    facade: { models: [{ id: 'dsh-default' }] },
    presets: { enabled: true, list: [] },
    plugins: { registry: registryOverrides },
  } as unknown as PlatformConfig;

  const audit = { record: async () => undefined } as unknown as AuditService;
  const registry = new PresetRegistryService(config, audit);
  const toggle = new PluginToggleService(config, registry, bind, tokens, audit);
  return { toggle, registry, bind };
}

describe('PluginToggleService 会话内启停（契约 §2.1）', () => {
  it('enabled:true 新增绑定；patchGeneration 从 0 递增到 1，plugins 含该插件', () => {
    const { toggle, bind } = makeHarness();
    const result: ToggleResult = toggle.toggle('s-1', 'u1', [{ pluginId: 'agent-memory', enabled: true }]);
    expect(result.record.plugins.map((p) => p.pluginId)).toEqual(['agent-memory']);
    expect(result.record.patchGeneration).toBe(1);
    expect(bind.getRecord('s-1')?.patchGeneration).toBe(1);
  });

  it('既有绑定保留 + 新增插件：patchGeneration 再次递增，两个插件并存', () => {
    const { toggle } = makeHarness();
    toggle.toggle('s-1', 'u1', [{ pluginId: 'agent-memory', enabled: true }]);
    const second = toggle.toggle('s-1', 'u1', [{ pluginId: 'mcp-hub', enabled: true }]);
    expect(second.record.plugins.map((p) => p.pluginId).sort()).toEqual(['agent-memory', 'mcp-hub']);
    expect(second.record.patchGeneration).toBe(2);
  });

  it('enabled:false 移除绑定；清空全部时 plugins=[]，patchGeneration 仍递增', () => {
    const { toggle } = makeHarness();
    toggle.toggle('s-1', 'u1', [{ pluginId: 'agent-memory', enabled: true }]);
    const removed = toggle.toggle('s-1', 'u1', [{ pluginId: 'agent-memory', enabled: false }]);
    expect(removed.record.plugins).toEqual([]);
    expect(removed.record.patchGeneration).toBe(2);
  });

  it('注册表未知插件 → 400 INVALID_PLUGIN', () => {
    const { toggle } = makeHarness();
    expect(() => toggle.toggle('s-1', 'u1', [{ pluginId: 'nope', enabled: true }])).toThrowError(
      expect.objectContaining({ status: 400, code: 'INVALID_PLUGIN' }),
    );
  });

  it('全局停用的插件不允许会话内启用 → 403 FORBIDDEN_POLICY', () => {
    const { toggle, registry } = makeHarness();
    registry.setPluginState('agent-memory', false);
    expect(() => toggle.toggle('s-1', 'u1', [{ pluginId: 'agent-memory', enabled: true }])).toThrowError(
      expect.objectContaining({ status: 403, code: 'FORBIDDEN_POLICY' }),
    );
  });

  it('sessionToggle=false 的插件 → 403 FORBIDDEN_POLICY', () => {
    const locked: PluginConfig = { ...MEMORY, pluginId: 'locked', sessionToggle: false };
    const { toggle } = makeHarness([locked]);
    expect(() => toggle.toggle('s-1', 'u1', [{ pluginId: 'locked', enabled: true }])).toThrowError(
      expect.objectContaining({ status: 403, code: 'FORBIDDEN_POLICY' }),
    );
  });

  it('请求工具超出插件白名单 → 403 FORBIDDEN_TOOL', () => {
    const { toggle } = makeHarness();
    expect(() =>
      toggle.toggle('s-1', 'u1', [{ pluginId: 'agent-memory', enabled: true, tools: ['admin.shell'] }]),
    ).toThrowError(expect.objectContaining({ status: 403, code: 'FORBIDDEN_TOOL' }));
  });

  it('principal 缺失 → 400 INVALID_PRINCIPAL；plugins 空数组 → 400 INVALID_BODY', () => {
    const { toggle } = makeHarness();
    expect(() => toggle.toggle('s-1', '', [{ pluginId: 'agent-memory', enabled: true }])).toThrowError(
      expect.objectContaining({ status: 400, code: 'INVALID_PRINCIPAL' }),
    );
    expect(() => toggle.toggle('s-1', 'u1', [])).toThrowError(
      expect.objectContaining({ status: 400, code: 'INVALID_BODY' }),
    );
  });
});
