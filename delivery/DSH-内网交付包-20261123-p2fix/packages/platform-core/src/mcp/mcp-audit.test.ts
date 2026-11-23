import { describe, expect, it } from 'vitest';
import { McpAuditLog } from './audit.js';
import { DerivedTokenService, MainTokenService } from './tokens.js';

describe('M2.3 审计 principal 与明文不落日志', () => {
  it('记录 principal = {user_id, plugin_id, token_id}；导出不含令牌明文', () => {
    const main = new MainTokenService();
    const derived = new DerivedTokenService(main);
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
    audit.recordVerified(
      { userId: 'u1', pluginId: 'p-dsh', tokenId: dt.tokenId },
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
    audit.recordVerified({ userId: 'u1', pluginId: null, tokenId: null }, 'mcp.fragment.apply');
    expect(audit.export()[0]?.principal).toEqual({ user_id: 'u1', plugin_id: null, token_id: null });
  });

  it('BLK-2：recordVerified 只从 verify() 令牌记录派生 principal，extra 透传', () => {
    const audit = new McpAuditLog();
    audit.recordVerified(
      { userId: 'u1', pluginId: 'p-dsh', tokenId: 'tok-7' },
      'mcp.tool.call',
      { server: 'mcp-hub', tools: ['search'], result: 'ok' },
    );
    const row = audit.export()[0];
    expect(row?.principal).toEqual({ user_id: 'u1', plugin_id: 'p-dsh', token_id: 'tok-7' });
    expect(row?.tools).toEqual(['search']);
  });

  it('BLK-2：recordVerified 缺 userId / 空串 → 抛错拒绝落库，plugin/token 缺省归一为 null', () => {
    const audit = new McpAuditLog();
    expect(() => audit.recordVerified({ userId: '' }, 'mcp.tool.call')).toThrow(/userId/);
    expect(() => audit.recordVerified({ userId: '   ' }, 'mcp.tool.call')).toThrow(/userId/);
    // @ts-expect-error 故意缺 userId 字段，校验入口防御直传非法身份
    expect(() => audit.recordVerified({}, 'mcp.tool.call')).toThrow(/userId/);
    expect(audit.export()).toHaveLength(0);

    audit.recordVerified({ userId: 'u1' }, 'mcp.fragment.apply');
    expect(audit.export()[0]?.principal).toEqual({ user_id: 'u1', plugin_id: null, token_id: null });
  });
});
