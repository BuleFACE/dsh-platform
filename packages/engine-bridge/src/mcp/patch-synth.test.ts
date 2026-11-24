import { describe, expect, it } from 'vitest';
import type { SessionBindRecord } from './bind.js';
import { synthesizePatch } from './patch-synth.js';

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
