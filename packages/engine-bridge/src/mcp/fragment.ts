/**
 * 插件 MCP 声明片段校验（移植自 platform-core/src/mcp/fragment.ts）。
 *
 * 校验链：pluginId → 字段完整性（旧格式拒绝）→ HMAC 验签 → 时效 → 主体绑定 →
 * endpoint 白名单 → tokenRef 命名空间边界 → allowedTools → nonce 一次性消费。
 * 白名单/密钥由配置注入，代码内不硬编码环境值。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NonceStore } from './nonce-store.js';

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
  nonce: string;
  expiresAt: number;
  principal: string;
}

export interface SignedFragment {
  pluginId: string;
  fragment: McpFragment;
  signature: string;
}

export interface FragmentPolicy {
  endpointWhitelist: string[];
  tokenRefNamespaceWhitelist: string[];
}

export interface FragmentVerifier {
  sign(pluginId: string, fragment: McpFragment): string;
  verify(pluginId: string, fragment: McpFragment, signature: string): boolean;
}

const HANDLE_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;

function canonical(pluginId: string, fragment: McpFragment): string {
  return JSON.stringify({
    pluginId,
    endpoint: fragment.endpoint,
    tokenRef: fragment.tokenRef,
    allowedTools: [...fragment.allowedTools].sort(),
    lazy: fragment.lazy,
    timeout: fragment.timeout,
    nonce: fragment.nonce,
    expiresAt: fragment.expiresAt,
    principal: fragment.principal,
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

export function tokenRefInNamespace(ref: string, ns: string): boolean {
  if (typeof ref !== 'string' || ref.trim() === '') return false;
  if (/[\\/]/.test(ref)) return false;
  if (ns.trim() === '') return false;

  const refSegments = ref.split(':');
  if (refSegments.some((s) => s === '' || s === '.' || s === '..')) return false;

  const nsSegments = ns.split(':').filter((s) => s !== '');
  if (nsSegments.length === 0 || refSegments.length <= nsSegments.length) return false;

  for (let i = 0; i < nsSegments.length; i += 1) {
    if (refSegments[i] !== nsSegments[i]) return false;
  }
  return refSegments.slice(nsSegments.length).every((s) => HANDLE_SEGMENT_RE.test(s));
}

export interface McpFragmentServiceOptions {
  now?: () => number;
}

export class McpFragmentService {
  constructor(
    private readonly verifier: FragmentVerifier,
    private readonly policy: FragmentPolicy,
    private readonly nonceStore: NonceStore,
    private readonly options: McpFragmentServiceOptions = {},
  ) {}

  validate(signed: SignedFragment, expectedPrincipal?: string): McpFragment {
    const { pluginId, fragment, signature } = signed;
    if (!pluginId.trim()) throw new McpPolicyError('pluginId 不能为空', 'pluginId');

    if (typeof fragment.nonce !== 'string' || fragment.nonce.trim() === '') {
      throw new McpPolicyError('fragment 缺少 nonce（旧格式片段已拒绝，不降级）', 'nonce');
    }
    if (typeof fragment.expiresAt !== 'number' || !Number.isFinite(fragment.expiresAt)) {
      throw new McpPolicyError('fragment 缺少合法 expiresAt', 'expiresAt');
    }
    if (typeof fragment.principal !== 'string' || fragment.principal.trim() === '') {
      throw new McpPolicyError('fragment 缺少 principal', 'principal');
    }

    if (!this.verifier.verify(pluginId, fragment, signature)) {
      throw new McpPolicyError('fragment 验签失败，拒绝生效', 'signature');
    }

    const now = (this.options.now ?? Date.now)();
    if (now > fragment.expiresAt) {
      throw new McpPolicyError(
        `fragment 已过期（expiresAt=${new Date(fragment.expiresAt).toISOString()}，now=${new Date(now).toISOString()}）`,
        'expiresAt',
      );
    }

    if (expectedPrincipal !== undefined && fragment.principal !== expectedPrincipal) {
      throw new McpPolicyError(
        `principal 不一致: fragment=${fragment.principal} expected=${expectedPrincipal}`,
        'principal',
      );
    }

    if (!this.policy.endpointWhitelist.includes(fragment.endpoint)) {
      throw new McpPolicyError(`endpoint 不在 MCPHub 白名单: ${fragment.endpoint}`, 'endpoint');
    }

    const nsOk = this.policy.tokenRefNamespaceWhitelist.some((ns) =>
      tokenRefInNamespace(fragment.tokenRef, ns),
    );
    if (!nsOk) {
      throw new McpPolicyError(`tokenRef 不在预置命名空间或段边界非法: ${fragment.tokenRef}`, 'tokenRef');
    }

    if (!Array.isArray(fragment.allowedTools) || fragment.allowedTools.length === 0) {
      throw new McpPolicyError('allowedTools 必须为非空数组', 'allowedTools');
    }
    if (fragment.allowedTools.some((t) => typeof t !== 'string' || t.trim() === '')) {
      throw new McpPolicyError('allowedTools 存在非法项', 'allowedTools');
    }

    if (!this.nonceStore.consume(fragment.nonce, fragment.expiresAt)) {
      throw new McpPolicyError('nonce 已使用，片段重放被拒绝', 'nonce');
    }

    return { ...fragment, allowedTools: [...fragment.allowedTools] };
  }
}
