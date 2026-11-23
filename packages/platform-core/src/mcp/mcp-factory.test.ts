import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HmacFragmentVerifier, McpPolicyError, type McpFragment } from './fragment.js';
import {
  createFragmentService,
  createMcpTokenServices,
  fragmentPolicyFromConfig,
} from './mcp-factory.js';

const MCP = {
  fragment: { hmacSecret: 'test-secret' },
  endpointWhitelist: ['mcp-hub'],
  tokenRefNamespaceWhitelist: ['mcp:hub:'],
  derivedTokenTtlMs: 1800000,
  warnings: [] as string[],
};

function makeFragment(over: Partial<McpFragment> = {}): McpFragment {
  return {
    endpoint: 'mcp-hub',
    tokenRef: 'mcp:hub:weknora-key',
    allowedTools: ['search', 'read'],
    lazy: true,
    timeout: 5000,
    nonce: 'factory-nonce-1',
    expiresAt: Date.now() + 60_000,
    principal: 'u-1',
    ...over,
  };
}

describe('MCP 工厂：从 config.mcp 装配策略/验签与令牌服务', () => {
  it('策略白名单取自配置，且返回拷贝不回写配置', () => {
    const policy = fragmentPolicyFromConfig(MCP);
    expect(policy.endpointWhitelist).toEqual(['mcp-hub']);
    expect(policy.tokenRefNamespaceWhitelist).toEqual(['mcp:hub:']);
    policy.endpointWhitelist.push('mutated');
    expect(MCP.endpointWhitelist).toEqual(['mcp-hub']);
  });

  it('片段服务：配置密钥验签通过；非白名单 endpoint 拒绝', () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), 'mcp-factory-'));
    const service = createFragmentService(MCP, stateRoot);
    const verifier = new HmacFragmentVerifier(MCP.fragment.hmacSecret);
    const fragment = makeFragment();
    const signed = { pluginId: 'p-dsh', fragment, signature: verifier.sign('p-dsh', fragment) };
    expect(service.validate(signed).allowedTools).toEqual(['search', 'read']);

    const external = makeFragment({ endpoint: 'evil-mcp' });
    const bad = { pluginId: 'p-dsh', fragment: external, signature: verifier.sign('p-dsh', external) };
    expect(() => service.validate(bad)).toThrow(McpPolicyError);
  });

  it('令牌服务：派生 TTL 取自 config.derivedTokenTtlMs；主令牌吊销联动派生失效', () => {
    const { main, derived, ttlMs } = createMcpTokenServices(MCP);
    expect(ttlMs).toBe(1800000);

    const mainIssued = main.issue('u-1');
    const before = Date.now();
    const issued = derived.issue({
      mainTokenId: mainIssued.tokenId,
      userId: 'u-1',
      pluginId: 'p-dsh',
      sessionId: 's-1',
      server: 'mcp-hub',
      allowedTools: ['search'],
      ttlMs,
    });
    const record = derived.verify(issued.plaintext);
    expect(record).not.toBeNull();
    const expiresAt = new Date(record!.expiresAt).getTime();
    expect(expiresAt - before).toBeGreaterThanOrEqual(ttlMs - 1000);

    main.revoke(mainIssued.tokenId);
    expect(derived.verify(issued.plaintext)).toBe(null);
  });
});
