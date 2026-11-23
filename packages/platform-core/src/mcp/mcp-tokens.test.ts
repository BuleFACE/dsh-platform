import { describe, expect, it } from 'vitest';
import { DerivedTokenService, MainTokenService, McpTokenError } from './tokens.js';

describe('M2.3 主令牌：库存只存 hash，明文不落记录', () => {
  it('签发后 verify 通过；错误 secret / 吊销后拒绝；导出不含明文与 hash', () => {
    const service = new MainTokenService();
    const issued = service.issue('u1');

    expect(issued.plaintext.startsWith(`${issued.tokenId}.`)).toBe(true);
    expect(service.verify(issued.plaintext)?.userId).toBe('u1');
    expect(service.verify(`${issued.tokenId}.wrong-secret`)).toBe(null);

    const listed = service.list();
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(issued.plaintext);
    expect(listed[0]).not.toHaveProperty('hash');
    expect(listed[0]).not.toHaveProperty('salt');

    service.revoke(issued.tokenId);
    expect(service.verify(issued.plaintext)).toBe(null);
  });

  it('空 userId 签发被拒', () => {
    const service = new MainTokenService();
    expect(() => service.issue('  ')).toThrow(McpTokenError);
  });
});

describe('M2.3 派生令牌：scope 限 server + allowedTools，TTL 跟会话，可轮换/吊销', () => {
  it('签发 → verify 携带 pluginId/sessionId/server/allowedTools', () => {
    const service = new DerivedTokenService();
    const issued = service.issue({
      mainTokenId: 'mt-1',
      userId: 'u1',
      pluginId: 'p-dsh',
      sessionId: 's-1',
      server: 'mcp-hub-weknora',
      allowedTools: ['search', 'read'],
      ttlMs: 60_000,
    });

    const record = service.verify(issued.plaintext);
    expect(record).toMatchObject({
      pluginId: 'p-dsh',
      sessionId: 's-1',
      server: 'mcp-hub-weknora',
      allowedTools: ['search', 'read'],
    });
  });

  it('TTL 跟会话：过期后 verify 拒绝', async () => {
    const service = new DerivedTokenService();
    const issued = service.issue({
      mainTokenId: 'mt-1',
      userId: 'u1',
      pluginId: 'p-dsh',
      sessionId: 's-1',
      server: 'mcp-hub-weknora',
      allowedTools: ['search'],
      ttlMs: 5,
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(service.verify(issued.plaintext)).toBe(null);
  });

  it('轮换：旧令牌吊销，新令牌继承 scope 且 rotatedFrom 指向旧令牌；审计导出无明文/hash', () => {
    const service = new DerivedTokenService();
    const old = service.issue({
      mainTokenId: 'mt-1',
      userId: 'u1',
      pluginId: 'p-dsh',
      sessionId: 's-1',
      server: 'mcp-hub-weknora',
      allowedTools: ['search'],
      ttlMs: 60_000,
    });

    const rotated = service.rotate(old.tokenId, 60_000);
    expect(service.verify(old.plaintext)).toBe(null);
    const newRecord = service.verify(rotated.plaintext);
    expect(newRecord?.rotatedFrom).toBe(old.tokenId);
    expect(newRecord?.server).toBe('mcp-hub-weknora');

    const exportRows = service.auditExport();
    expect(JSON.stringify(exportRows)).not.toContain(old.plaintext);
    expect(JSON.stringify(exportRows)).not.toContain(rotated.plaintext);
    expect(exportRows[0]).not.toHaveProperty('hash');
    expect(exportRows[0]).not.toHaveProperty('salt');

    expect(service.revoke(rotated.tokenId)).toBe(true);
    expect(service.verify(rotated.plaintext)).toBe(null);
  });

  it('缺 pluginId / sessionId / server 或 ttlMs 非法时拒绝签发', () => {
    const service = new DerivedTokenService();
    expect(() =>
      service.issue({ mainTokenId: 'mt-1', userId: 'u1', pluginId: '', sessionId: 's', server: 'sv', allowedTools: [], ttlMs: 1 }),
    ).toThrow(McpTokenError);
    expect(() =>
      service.issue({ mainTokenId: 'mt-1', userId: 'u1', pluginId: 'p', sessionId: '', server: 'sv', allowedTools: [], ttlMs: 1 }),
    ).toThrow(McpTokenError);
    expect(() =>
      service.issue({ mainTokenId: 'mt-1', userId: 'u1', pluginId: 'p', sessionId: 's', server: 'sv', allowedTools: [], ttlMs: 0 }),
    ).toThrow(McpTokenError);
  });
});
