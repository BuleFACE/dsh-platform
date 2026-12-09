/**
 * B33-I08 · 命令面 principal 解析（**唯一鉴权点**）。
 *
 * 组织要求（启动提示词 §二②）：
 * - 现状是静态 Bearer 令牌 → 固定形态 principal（`{ id, kind, scopes }`）；
 * - 将来换成 JWT 验签时只换本文件内部实现，handler 一行不改；
 * - **token 比对 / `authorization` 头处理只出现在本文件**；handler 里出现一次 token 比对即不合格。
 *
 * 主体不采信请求体里的 user 字段：id 由服务端从已校验的密钥派生（SHA-256 短标识，不落明文 key）。
 */

import { createHash, timingSafeEqual } from 'node:crypto';

/** 命令面主体（审计随信封 `caller` 透出；scopes 只做粗粒度拒绝，细粒度鉴权归 platform-core）。 */
export interface CommandPrincipal {
  id: string;
  kind: 'service';
  scopes: readonly string[];
}

export type PrincipalAuthResult =
  | { ok: true; principal: CommandPrincipal }
  | { ok: false; status: 401; code: 'UNAUTHORIZED'; message: string };

/** 命令面写 scope（8 词定稿之一；与既有 facade 写会话产物口径一致）。 */
export const COMMAND_WRITE_SCOPE = 'session:write';

/**
 * 解析 `Authorization: Bearer <key>`：scheme 大小写不敏感、必须恰好两段、token 不二次 trim。
 * 与既有 facade / events 解析同一口径。
 */
function parseBearer(authorization: string | undefined): string | undefined {
  if (!authorization) return undefined;
  const parts = authorization.trim().split(/\s+/);
  if (parts.length !== 2) return undefined;
  const [scheme, token] = parts;
  if (scheme?.toLowerCase() !== 'bearer') return undefined;
  return token;
}

/** 常量时间比较；任一侧为空一律 false（空密钥 fail-closed，不放行）。 */
function safeKeyEqual(provided: string | undefined, expected: string): boolean {
  if (!expected || provided === undefined || provided === '') return false;
  if (/\s/.test(provided)) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface PrincipalResolverOptions {
  /** 现状静态密钥（空串 = 未配置 → 一律 401）。 */
  apiKey: string;
}

/**
 * 从请求头解析 principal。缺头 / 格式错 / 值错 / 密钥未配置统一 401，不区分原因（避免枚举凭据）。
 */
export function resolveCommandPrincipal(
  headers: Record<string, string | undefined>,
  options: PrincipalResolverOptions,
): PrincipalAuthResult {
  const provided = parseBearer(headers.authorization);
  if (options.apiKey === '' || !safeKeyEqual(provided, options.apiKey)) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
  }
  const digest = createHash('sha256').update(options.apiKey).digest('hex').slice(0, 12);
  return {
    ok: true,
    principal: { id: `key:${digest}`, kind: 'service', scopes: [COMMAND_WRITE_SCOPE] },
  };
}
