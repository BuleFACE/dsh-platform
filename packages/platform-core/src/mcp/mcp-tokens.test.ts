import { describe, expect, it } from 'vitest';
import {
  DerivedTokenService,
  MainTokenService,
  McpTokenError,
  type DerivedTokenInput,
} from './tokens.js';

function issueDerived(
  derived: DerivedTokenService,
  main: MainTokenService,
  over: Partial<DerivedTokenInput> = {},
) {
  const mt = main.issue('u1');
  return derived.issue({
    mainTokenId: mt.tokenId,
    userId: 'u1',
    pluginId: 'p-dsh',
    sessionId: 's-1',
    server: 'mcp-hub-weknora',
    allowedTools: ['search'],
    ttlMs: 60_000,
    ...over,
  });
}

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
    const main = new MainTokenService();
    const service = new DerivedTokenService(main);
    const issued = issueDerived(service, main);

    const record = service.verify(issued.plaintext);
    expect(record).toMatchObject({
      pluginId: 'p-dsh',
      sessionId: 's-1',
      server: 'mcp-hub-weknora',
      allowedTools: ['search'],
    });
  });

  it('TTL 跟会话：过期后 verify 拒绝', async () => {
    const main = new MainTokenService();
    const service = new DerivedTokenService(main);
    const issued = issueDerived(service, main, { ttlMs: 5 });
    await new Promise((r) => setTimeout(r, 15));
    expect(service.verify(issued.plaintext)).toBe(null);
  });

  it('轮换：旧令牌吊销，新令牌继承 scope 且 rotatedFrom 指向旧令牌；审计导出无明文/hash', () => {
    const main = new MainTokenService();
    const service = new DerivedTokenService(main);
    const old = issueDerived(service, main);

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
    const main = new MainTokenService();
    const service = new DerivedTokenService(main);
    const mt = main.issue('u1');
    const base = { mainTokenId: mt.tokenId, userId: 'u1', pluginId: 'p', sessionId: 's', server: 'sv', allowedTools: ['search'], ttlMs: 1 };
    expect(() => service.issue({ ...base, pluginId: '' })).toThrow(McpTokenError);
    expect(() => service.issue({ ...base, sessionId: '' })).toThrow(McpTokenError);
    expect(() => service.issue({ ...base, server: '' })).toThrow(McpTokenError);
    expect(() => service.issue({ ...base, ttlMs: 0 })).toThrow(McpTokenError);
  });
});

describe('IMP-14 派生令牌签发校验', () => {
  it('空 userId / 空 allowedTools / 含空串工具项 → 拒绝', () => {
    const main = new MainTokenService();
    const service = new DerivedTokenService(main);
    const mt = main.issue('u1');
    const base = { mainTokenId: mt.tokenId, pluginId: 'p', sessionId: 's', server: 'sv', ttlMs: 1 } as const;
    expect(() => service.issue({ ...base, userId: '   ', allowedTools: ['search'] })).toThrow(/userId/);
    expect(() => service.issue({ ...base, userId: 'u1', allowedTools: [] })).toThrow(/allowedTools/);
    expect(() => service.issue({ ...base, userId: 'u1', allowedTools: [''] })).toThrow(/allowedTools/);
  });

  it('mainTokenId 不存在 / 已吊销 / 主体不一致 → 拒绝', () => {
    const main = new MainTokenService();
    const service = new DerivedTokenService(main);
    expect(() =>
      service.issue({
        mainTokenId: 'mt-nope-unknown',
        userId: 'u1',
        pluginId: 'p',
        sessionId: 's',
        server: 'sv',
        allowedTools: ['search'],
        ttlMs: 1,
      }),
    ).toThrow(/mainTokenId/);

    const revoked = main.issue('u1');
    main.revoke(revoked.tokenId);
    expect(() =>
      service.issue({
        mainTokenId: revoked.tokenId,
        userId: 'u1',
        pluginId: 'p',
        sessionId: 's',
        server: 'sv',
        allowedTools: ['search'],
        ttlMs: 1,
      }),
    ).toThrow(/mainTokenId/);

    const active = main.issue('u1');
    expect(() =>
      service.issue({
        mainTokenId: active.tokenId,
        userId: 'u2',
        pluginId: 'p',
        sessionId: 's',
        server: 'sv',
        allowedTools: ['search'],
        ttlMs: 1,
      }),
    ).toThrow(/userId/);
  });
});

describe('IMP-15 主令牌吊销联动派生令牌', () => {
  it('主令牌吊销后，派生令牌 verify 立即返回 null', () => {
    const main = new MainTokenService();
    const service = new DerivedTokenService(main);
    const issued = issueDerived(service, main);
    expect(service.verify(issued.plaintext)).not.toBeNull();

    main.revoke(main.list()[0]!.tokenId);
    expect(service.verify(issued.plaintext)).toBe(null);
  });

  it('主令牌记录缺失后，派生令牌 verify 返回 null', () => {
    const main = new MainTokenService();
    const service = new DerivedTokenService(main);
    const issued = issueDerived(service, main);
    // 直接清空主令牌库存，模拟记录丢失 / 被清除
    main.list().forEach((r) => main.revoke(r.tokenId));
    expect(service.verify(issued.plaintext)).toBe(null);
  });
});
