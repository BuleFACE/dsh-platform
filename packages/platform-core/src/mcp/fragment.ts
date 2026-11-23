/**
 * M2.3 插件 MCP 声明（mcp.fragment.yml 对应模型）校验。
 *
 * - 声明需验签通过后才生效；
 * - endpoint 只允许平台预置 MCPHub 白名单；
 * - tokenRef 只允许预置命名空间（按命名空间段边界校验，拒绝空前缀与 `../` 穿越）；
 * - allowedTools 必须为非空字符串数组；
 * - BLK-8：片段携带 nonce / expiresAt / principal，三者均纳入 HMAC 规范化串；
 *   验签后校验时效、主体绑定与 nonce 一次性消费，旧格式（缺上述字段）片段一律拒绝，不降级。
 * 白名单/密钥由 Options 注入，代码内不硬编码具体环境值。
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
  /** 一次性随机数（签发时生成）；参与 HMAC，验签成功后一次性消费，重放即拒。 */
  nonce: string;
  /** 过期时刻（epoch ms）；仅当 `Date.now() <= expiresAt` 有效；参与 HMAC。 */
  expiresAt: number;
  /** 主体绑定（userId）；参与 HMAC；validate 时与调用方期望主体比对。 */
  principal: string;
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

/** 句柄段白名单：字母/数字/下划线/连字符；不含点号，杜绝 `.` / `..` 段。 */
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

/**
 * tokenRef 命名空间段边界校验（IMP-16）。
 *
 * - 空前缀一律不放行（不允许 `startsWith('')` 恒真）；
 * - 按 `:` 分段解析：拒绝空段、`.`、`..` 段与 `/`、`\` 字符；
 * - 前缀段必须逐段相等，句柄段命中白名单字符集；杜绝 `mcp:hub:../../env/RAW` 式穿越。
 */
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
  /** 时钟注入（测试用）；默认 Date.now。 */
  now?: () => number;
}

export class McpFragmentService {
  constructor(
    private readonly verifier: FragmentVerifier,
    private readonly policy: FragmentPolicy,
    private readonly nonceStore: NonceStore,
    private readonly options: McpFragmentServiceOptions = {},
  ) {}

  /**
   * 校验片段。`expectedPrincipal` 为调用方已认证主体；传入后片段 principal 必须一致。
   * 校验链：pluginId → 模型字段完整性（旧格式拒绝）→ 验签 → 时效 → 主体绑定 →
   * endpoint 白名单 → tokenRef 命名空间边界 → allowedTools → nonce 一次性消费。
   */
  validate(signed: SignedFragment, expectedPrincipal?: string): McpFragment {
    const { pluginId, fragment, signature } = signed;
    if (!pluginId.trim()) throw new McpPolicyError('pluginId 不能为空', 'pluginId');

    // 旧格式 / 缺字段片段必须拒绝，不允许降级为无 nonce/时效/主体的旧链路。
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

    // 全部通过后才一次性消费 nonce；已用过的 nonce 拒绝重放。
    if (!this.nonceStore.consume(fragment.nonce, fragment.expiresAt)) {
      throw new McpPolicyError('nonce 已使用，片段重放被拒绝', 'nonce');
    }

    return { ...fragment, allowedTools: [...fragment.allowedTools] };
  }
}
