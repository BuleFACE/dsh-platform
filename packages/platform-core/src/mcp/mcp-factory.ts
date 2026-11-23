/**
 * 从 PlatformConfig 装配 MCP 片段策略/验签与令牌服务（段 1 收口接线）。
 *
 * 白名单、验签密钥、派生令牌 TTL 全部来自 `config.mcp`；工厂不读 process.env、
 * 不硬编码预置端点或命名空间。secret 为空（仅 local）时验签恒失败，由 loader 守卫把关。
 */
import type { PlatformConfig } from '../config/config.loader.js';
import { HmacFragmentVerifier, McpFragmentService, type FragmentPolicy } from './fragment.js';
import { DerivedTokenService, MainTokenService } from './tokens.js';

/** 按 config.mcp 派生片段策略（数组拷贝，避免外部回写配置）。 */
export function fragmentPolicyFromConfig(mcp: PlatformConfig['mcp']): FragmentPolicy {
  return {
    endpointWhitelist: [...mcp.endpointWhitelist],
    tokenRefNamespaceWhitelist: [...mcp.tokenRefNamespaceWhitelist],
  };
}

/** 按 config.mcp 构造片段校验服务（HMAC 验签 + 白名单策略）。 */
export function createFragmentService(mcp: PlatformConfig['mcp']): McpFragmentService {
  return new McpFragmentService(
    new HmacFragmentVerifier(mcp.fragment.hmacSecret),
    fragmentPolicyFromConfig(mcp),
  );
}

export interface McpTokenServices {
  main: MainTokenService;
  derived: DerivedTokenService;
  /** 派生令牌默认 TTL（毫秒），跟会话；issue 时可按会话覆盖。 */
  ttlMs: number;
}

/** 按 config.mcp 构造主/派生令牌服务；派生 TTL 取 config.derivedTokenTtlMs。 */
export function createMcpTokenServices(mcp: PlatformConfig['mcp']): McpTokenServices {
  return { main: new MainTokenService(), derived: new DerivedTokenService(), ttlMs: mcp.derivedTokenTtlMs };
}
