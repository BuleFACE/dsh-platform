/**
 * M2.3 插件 MCP 声明（mcp.fragment.yml 对应模型）校验。
 *
 * - 声明需验签通过后才生效；
 * - endpoint 只允许平台预置 MCPHub 白名单；
 * - tokenRef 只允许预置命名空间前缀；
 * - allowedTools 必须为非空字符串数组。
 * 白名单/密钥由 Options 注入，代码内不硬编码具体环境值。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export class McpPolicyError extends Error {
  constructor(
    public readonly reason: string,
    public readonly field?: string,
  ) {
    super(`mcp policy: ${field ? `${field} — ` : ''}${reason}`);
    this.name = 'McpPolicyError';
  }
}

export interface McpFragment {
  endpoint: string;
  tokenRef: string;
  allowedTools: string[];
  lazy: boolean;
  timeout: number;
}

export interface SignedFragment {
  pluginId: string;
  fragment: McpFragment;
  signature: string;
}

export interface FragmentPolicy {
  /** endpoint 精确白名单（平台预置 MCPHub 地址） */
  endpointWhitelist: string[];
  /** tokenRef 允许的命名空间前缀，如 `mcp:hub:` */
  tokenRefNamespaceWhitelist: string[];
}

export interface FragmentVerifier {
  sign(pluginId: string, fragment: McpFragment): string;
  verify(pluginId: string, fragment: McpFragment, signature: string): boolean;
}

function canonical(pluginId: string, fragment: McpFragment): string {
  return JSON.stringify({
    pluginId,
    endpoint: fragment.endpoint,
    tokenRef: fragment.tokenRef,
    allowedTools: [...fragment.allowedTools].sort(),
    lazy: fragment.lazy,
    timeout: fragment.timeout,
  });
}

export class HmacFragmentVerifier implements FragmentVerifier {
  constructor(private readonly secret: string) {}

  sign(pluginId: string, fragment: McpFragment): string {
    return createHmac('sha256', this.secret).update(canonical(pluginId, fragment)).digest('hex');
  }

  verify(pluginId: string, fragment: McpFragment, signature: string): boolean {
    const expected = this.sign(pluginId, fragment);
    const expectedBuf = Buffer.from(expected, 'hex');
    const givenBuf = Buffer.from(signature, 'hex');
    return expectedBuf.length === givenBuf.length && timingSafeEqual(expectedBuf, givenBuf);
  }
}

export class McpFragmentService {
  constructor(
    private readonly verifier: FragmentVerifier,
    private readonly policy: FragmentPolicy,
  ) {}

  validate(signed: SignedFragment): McpFragment {
    const { pluginId, fragment, signature } = signed;
    if (!pluginId.trim()) throw new McpPolicyError('pluginId 不能为空', 'pluginId');

    if (!this.verifier.verify(pluginId, fragment, signature)) {
      throw new McpPolicyError('fragment 验签失败，拒绝生效', 'signature');
    }

    if (!this.policy.endpointWhitelist.includes(fragment.endpoint)) {
      throw new McpPolicyError(`endpoint 不在 MCPHub 白名单: ${fragment.endpoint}`, 'endpoint');
    }

    const nsOk = this.policy.tokenRefNamespaceWhitelist.some((ns) => fragment.tokenRef.startsWith(ns));
    if (!nsOk) {
      throw new McpPolicyError(`tokenRef 不在预置命名空间: ${fragment.tokenRef}`, 'tokenRef');
    }

    if (!Array.isArray(fragment.allowedTools) || fragment.allowedTools.length === 0) {
      throw new McpPolicyError('allowedTools 必须为非空数组', 'allowedTools');
    }
    if (fragment.allowedTools.some((t) => typeof t !== 'string' || t.trim() === '')) {
      throw new McpPolicyError('allowedTools 存在非法项', 'allowedTools');
    }

    return { ...fragment, allowedTools: [...fragment.allowedTools] };
  }
}
