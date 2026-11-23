import { describe, expect, it } from 'vitest';
import { HmacFragmentVerifier, McpFragmentService, McpPolicyError, type McpFragment } from './fragment.js';

const POLICY = {
  endpointWhitelist: ['http://mcphub.local/weknora', 'http://mcphub.local/knowledge'],
  tokenRefNamespaceWhitelist: ['mcp:hub:'],
};

const FRAGMENT: McpFragment = {
  endpoint: 'http://mcphub.local/weknora',
  tokenRef: 'mcp:hub:weknora-key',
  allowedTools: ['search', 'read'],
  lazy: true,
  timeout: 5000,
};

function signed(secret: string, fragment: McpFragment, pluginId = 'p-dsh') {
  const verifier = new HmacFragmentVerifier(secret);
  return { pluginId, fragment, signature: verifier.sign(pluginId, fragment) };
}

describe('M2.3 fragment 验签与白名单', () => {
  it('验签通过 + endpoint/tokenRef 在白名单 → 生效', () => {
    const verifier = new HmacFragmentVerifier('test-secret');
    const service = new McpFragmentService(verifier, POLICY);
    const result = service.validate(signed('test-secret', FRAGMENT));
    expect(result.allowedTools).toEqual(['search', 'read']);
  });

  it('签名被篡改 → 拒绝', () => {
    const service = new McpFragmentService(new HmacFragmentVerifier('test-secret'), POLICY);
    const bad = signed('test-secret', FRAGMENT);
    bad.signature = 'deadbeef';
    expect(() => service.validate(bad)).toThrow(McpPolicyError);
  });

  it('endpoint 不在 MCPHub 白名单 → 拒绝', () => {
    const service = new McpFragmentService(new HmacFragmentVerifier('test-secret'), POLICY);
    const external: McpFragment = { ...FRAGMENT, endpoint: 'http://evil.example.com/mcp' };
    expect(() => service.validate(signed('test-secret', external))).toThrow(McpPolicyError);
  });

  it('tokenRef 不在预置命名空间 → 拒绝', () => {
    const service = new McpFragmentService(new HmacFragmentVerifier('test-secret'), POLICY);
    const badRef: McpFragment = { ...FRAGMENT, tokenRef: 'env:RAW_SECRET' };
    expect(() => service.validate(signed('test-secret', badRef))).toThrow(McpPolicyError);
  });

  it('allowedTools 为空或含空串 → 拒绝', () => {
    const service = new McpFragmentService(new HmacFragmentVerifier('test-secret'), POLICY);
    const empty: McpFragment = { ...FRAGMENT, allowedTools: [] };
    expect(() => service.validate(signed('test-secret', empty))).toThrow(McpPolicyError);
    const blank: McpFragment = { ...FRAGMENT, allowedTools: ['  '] };
    expect(() => service.validate(signed('test-secret', blank))).toThrow(McpPolicyError);
  });
});
