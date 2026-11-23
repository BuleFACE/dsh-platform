import { describe, expect, it } from 'vitest';
import { McpAuditLog } from './audit.js';
import { DerivedTokenService, MainTokenService } from './tokens.js';

describe('M2.3 审计 principal 与明文不落日志', () => {
  it('记录 principal = {user_id, plugin_id, token_id}；导出不含令牌明文', () => {
    const main = new MainTokenService();
    const derived = new DerivedTokenService();
    const mainIssued = main.issue('u1');
    const dt = derived.issue({
      mainTokenId: mainIssued.tokenId,
      userId: 'u1',
      pluginId: 'p-dsh',
      sessionId: 's-1',
      server: 'mcp-hub-weknora',
      allowedTools: ['search'],
      ttlMs: 60_000,
    });

    const audit = new McpAuditLog();
    audit.record(
      { user_id: 'u1', plugin_id: 'p-dsh', token_id: dt.tokenId },
      'mcp.tool.call',
      { server: 'mcp-hub-weknora', tools: ['search'], result: 'ok' },
    );

    const rows = audit.export();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.principal).toEqual({ user_id: 'u1', plugin_id: 'p-dsh', token_id: dt.tokenId });
    expect(rows[0]?.tools).toEqual(['search']);

    // 明文不落审计
    expect(audit.containsPlaintext(mainIssued.plaintext)).toBe(false);
    expect(audit.containsPlaintext(dt.plaintext)).toBe(false);
    expect(JSON.stringify(rows)).not.toContain(mainIssued.plaintext);
    expect(JSON.stringify(rows)).not.toContain(dt.plaintext);
  });

  it('principal 允许 plugin_id / token_id 为 null（平台级动作）', () => {
    const audit = new McpAuditLog();
    audit.record({ user_id: 'u1', plugin_id: null, token_id: null }, 'mcp.fragment.apply');
    expect(audit.export()[0]?.principal).toEqual({ user_id: 'u1', plugin_id: null, token_id: null });
  });
});
