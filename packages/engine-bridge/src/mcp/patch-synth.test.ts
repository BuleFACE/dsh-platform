import { describe, expect, it } from 'vitest';
import type { SessionBindRecord } from './bind.js';
import { synthesizePatch } from './patch-synth.js';
import { defaultConnectionId, splitExposedToolName } from './tool-namespace.js';

const RECORD: SessionBindRecord = {
  sessionId: 's-1',
  principal: 'u1',
  plugins: [
    {
      pluginId: 'p-dsh',
      server: 'mcp-hub',
      tokenRef: 'mcp:hub:weknora-key',
      tokenId: 'dt-abc',
      allowedTools: ['read', 'search'],
      lazy: true,
      timeout: 5000,
      boundAt: new Date().toISOString(),
    },
  ],
  patchGeneration: 1,
  boundAt: new Date().toISOString(),
};

describe('patch-synth 可复现 / 审计', () => {
  it('同一记录两次合成 YAML 与 digest 一致；时间戳不进 digest', () => {
    const a = synthesizePatch(RECORD, null, () => 1_700_000_000_000);
    const b = synthesizePatch(RECORD, null, () => 1_700_000_999_999);
    expect(a.yaml).toBe(b.yaml);
    expect(a.manifest.digest).toBe(b.manifest.digest);
  });

  it('空插件记录仅回 base patch；绑定后产物含 mcp-client 与白名单，不含 tokenId 明文', () => {
    const empty: SessionBindRecord = { ...RECORD, plugins: [] };
    const base = '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"';
    const p0 = synthesizePatch(empty, base);
    expect(p0.yaml).not.toContain('dsh-mcp-client');

    const p1 = synthesizePatch(RECORD, base);
    expect(p1.yaml).toContain('dsh-mcp-client');
    expect(p1.yaml).toContain('search');
    expect(p1.yaml).not.toContain('dt-abc');
    expect(p1.manifest.plugins[0]?.tokenRef).toBe('mcp:hub:weknora-key');
  });
});

describe('工具命名空间（issue #453，与 platform-core 同形）', () => {
  it('暴露名 = `<connectionId>__<tool>`，connectionId 由不可变端点推导', () => {
    const { manifest, yaml } = synthesizePatch(RECORD, null);
    const entry = manifest.plugins[0]!;
    const connectionId = defaultConnectionId('mcp-hub');

    expect(entry.connectionId).toBe(connectionId);
    expect(entry.allowedTools).toEqual(['read', 'search']);
    expect(entry.exposedTools).toEqual([`${connectionId}__read`, `${connectionId}__search`]);
    for (const exposed of entry.exposedTools) {
      expect(splitExposedToolName(connectionId, exposed)).toMatch(/^(read|search)$/);
    }
    // 暴露名进 patch 注释；serverName 口径不变（引擎仍按 serverName 起 client）
    expect(yaml).toContain(`${connectionId}__search`);
    expect(yaml).toContain('    serverName: "p-dsh"');
  });

  it('前缀稳定：只改端点以外的标识不改暴露名（同名端点两次合成暴露名一致）', () => {
    const a = synthesizePatch(RECORD, null).manifest.plugins[0]!;
    const b = synthesizePatch({ ...RECORD, sessionId: 's-2' }, null).manifest.plugins[0]!;
    expect(b.connectionId).toBe(a.connectionId);
    expect(b.exposedTools).toEqual(a.exposedTools);
  });

  it('两个连接同名原始工具不混淆：暴露名不同，且同名清单登记在 manifest', () => {
    const two: SessionBindRecord = {
      ...RECORD,
      plugins: [
        RECORD.plugins[0]!,
        {
          pluginId: 'p-other',
          server: 'mcp-other',
          tokenRef: 'mcp:hub:other-key',
          tokenId: 'dt-def',
          allowedTools: ['search'],
          lazy: false,
          timeout: 5000,
          boundAt: new Date().toISOString(),
        },
      ],
    };
    const { manifest } = synthesizePatch(two, null);
    const first = manifest.plugins.find((p) => p.pluginId === 'p-dsh')!;
    const second = manifest.plugins.find((p) => p.pluginId === 'p-other')!;
    expect(first.exposedTools).toContain(`${first.connectionId}__search`);
    expect(second.exposedTools).toContain(`${second.connectionId}__search`);
    expect(first.exposedTools).not.toEqual(second.exposedTools);
    expect(manifest.rawNameCollisions).toEqual([
      { tool: 'search', connectionIds: [first.connectionId, second.connectionId].sort() },
    ]);
  });

  it('非法前缀（含 `/`）拒绝合成，不做静默兜底', () => {
    const bad: SessionBindRecord = {
      ...RECORD,
      plugins: [{ ...RECORD.plugins[0]!, allowedTools: ['notion/search'] }],
    };
    expect(() => synthesizePatch(bad, null)).toThrow(/工具名含非法字符/);
  });
});
