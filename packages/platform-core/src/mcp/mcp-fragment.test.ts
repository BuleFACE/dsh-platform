import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  HmacFragmentVerifier,
  McpFragmentService,
  McpPolicyError,
  tokenRefInNamespace,
  type McpFragment,
} from './fragment.js';
import { FileNonceStore } from './nonce-store.js';

const SECRET = 'test-secret';
const POLICY = {
  endpointWhitelist: ['http://mcphub.local/weknora', 'http://mcphub.local/knowledge'],
  tokenRefNamespaceWhitelist: ['mcp:hub:'],
};

function makeFragment(over: Partial<McpFragment> = {}): McpFragment {
  return {
    endpoint: 'http://mcphub.local/weknora',
    tokenRef: 'mcp:hub:weknora-key',
    allowedTools: ['search', 'read'],
    lazy: true,
    timeout: 5000,
    nonce: randomBytes(12).toString('hex'),
    expiresAt: Date.now() + 60_000,
    principal: 'u1',
    ...over,
  };
}

function sign(f: McpFragment, pluginId = 'p-dsh'): string {
  return new HmacFragmentVerifier(SECRET).sign(pluginId, f);
}

function signed(f: McpFragment, pluginId = 'p-dsh') {
  return { pluginId, fragment: f, signature: sign(f, pluginId) };
}

function makeService(): McpFragmentService {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'mcp-frag-'));
  const store = new FileNonceStore({ filePath: path.join(stateDir, 'nonces.json') });
  return new McpFragmentService(new HmacFragmentVerifier(SECRET), POLICY, store);
}

describe('M2.3 fragment 验签与白名单', () => {
  it('验签通过 + endpoint/tokenRef 在白名单 → 生效', () => {
    const service = makeService();
    const result = service.validate(signed(makeFragment()));
    expect(result.allowedTools).toEqual(['search', 'read']);
  });

  it('签名被篡改 → 拒绝', () => {
    const service = makeService();
    const bad = signed(makeFragment());
    bad.signature = 'deadbeef';
    expect(() => service.validate(bad)).toThrow(McpPolicyError);
  });

  it('endpoint 不在 MCPHub 白名单 → 拒绝', () => {
    const service = makeService();
    const external = makeFragment({ endpoint: 'http://evil.example.com/mcp' });
    expect(() => service.validate(signed(external))).toThrow(McpPolicyError);
  });

  it('tokenRef 不在预置命名空间 → 拒绝', () => {
    const service = makeService();
    const badRef = makeFragment({ tokenRef: 'env:RAW_SECRET' });
    expect(() => service.validate(signed(badRef))).toThrow(McpPolicyError);
  });

  it('allowedTools 为空或含空串 → 拒绝', () => {
    const service = makeService();
    const empty = makeFragment({ allowedTools: [] });
    expect(() => service.validate(signed(empty))).toThrow(McpPolicyError);
    const blank = makeFragment({ allowedTools: ['  '] });
    expect(() => service.validate(signed(blank))).toThrow(McpPolicyError);
  });
});

describe('BLK-8 nonce / 时效 / 主体绑定', () => {
  it('同一 SignedFragment 二次 validate：首次通过，第二次因 nonce 已用被拒', () => {
    const service = makeService();
    const frag = signed(makeFragment());
    expect(service.validate(frag).principal).toBe('u1');
    expect(() => service.validate(frag)).toThrow(/nonce 已使用/);
  });

  it('过期片段：Date.now() > expiresAt → 拒绝', () => {
    const service = makeService();
    const expired = makeFragment({ expiresAt: Date.now() - 1_000 });
    expect(() => service.validate(signed(expired))).toThrow(/已过期/);
  });

  it('主体不一致：expectedPrincipal 与 fragment.principal 不符 → 拒绝；一致则通过', () => {
    const service = makeService();
    const frag = signed(makeFragment({ principal: 'u1' }));
    expect(() => service.validate(frag, 'u2')).toThrow(/principal 不一致/);
    expect(service.validate(frag, 'u1').principal).toBe('u1');
  });

  it('篡改 nonce / expiresAt / principal 任一项 → 验签失败', () => {
    const verifier = new HmacFragmentVerifier(SECRET);
    const original = makeFragment();
    const originalSig = sign(original);
    for (const mutate of [
      (f: McpFragment) => {
        f.nonce = 'tampered-nonce';
      },
      (f: McpFragment) => {
        f.expiresAt = Date.now() + 1_000;
      },
      (f: McpFragment) => {
        f.principal = 'attacker';
      },
    ]) {
      const tampered = makeFragment();
      mutate(tampered);
      expect(verifier.verify('p-dsh', tampered, originalSig)).toBe(false);
    }
  });

  it('旧格式片段（缺 nonce/expiresAt/principal）必须拒绝，不允许降级', () => {
    const service = makeService();
    const legacy = {
      endpoint: 'http://mcphub.local/weknora',
      tokenRef: 'mcp:hub:weknora-key',
      allowedTools: ['search'],
      lazy: true,
      timeout: 5000,
    };
    const legacySigned = {
      pluginId: 'p-dsh',
      fragment: legacy as unknown as McpFragment,
      signature: sign(legacy as unknown as McpFragment),
    };
    expect(() => service.validate(legacySigned)).toThrow(/nonce|expiresAt|principal/);
  });
});

describe('IMP-16 tokenRef 命名空间段边界', () => {
  it.each([
    ['mcp:hub:weknora-key', 'mcp:hub:', true],
    ['mcp:hub:sub:weknora-key', 'mcp:hub:', true],
    ['mcp:hub:../../env/RAW', 'mcp:hub:', false],
    ['mcp:hub:..', 'mcp:hub:', false],
    ['mcp:hub:.', 'mcp:hub:', false],
    ['env:RAW_SECRET', 'mcp:hub:', false],
    ['mcp:other:key', 'mcp:hub:', false],
    ['mcp:hub:key/../../etc', 'mcp:hub:', false],
    ['anything', '', false],
  ])('tokenRefInNamespace(%s, %s) = %s', (ref, ns, expected) => {
    expect(tokenRefInNamespace(ref, ns)).toBe(expected);
  });

  it('空前缀命名空间不放行任意 tokenRef', () => {
    const service = new McpFragmentService(
      new HmacFragmentVerifier(SECRET),
      { endpointWhitelist: [POLICY.endpointWhitelist[0]!], tokenRefNamespaceWhitelist: [''] },
      new FileNonceStore({ filePath: path.join(mkdtempSync(path.join(tmpdir(), 'mcp-frag-')), 'n.json') }),
    );
    const evil = makeFragment({ tokenRef: 'env:RAW_SECRET' });
    expect(() => service.validate(signed(evil))).toThrow(/tokenRef/);
  });

  it('前缀穿越串 mcp:hub:../../env/RAW → 拒绝', () => {
    const service = makeService();
    const evil = makeFragment({ tokenRef: 'mcp:hub:../../env/RAW' });
    expect(() => service.validate(signed(evil))).toThrow(/tokenRef/);
  });
});
