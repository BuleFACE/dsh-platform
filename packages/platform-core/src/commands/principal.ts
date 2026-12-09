/**
 * B33-I08 · 命令面 principal 解析（**唯一鉴权点**）。
 *
 * 组织要求（启动提示词 §二②）：
 * - 现状是静态 Bearer 令牌 → 固定形态 principal（`{ id, kind, scopes }`）；
 * - 将来换成 JWT 验签时只换本文件内的 token 提供者，handler 一行不改；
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
 * 命令面静态密钥的环境变量名——**全仓唯一出现处：本提供者**。
 * handler / controller / module 不得引用该字面量；换令牌来源只换下面的提供者接缝。
 *
 * 临时口径（契约 §7.1）：当前与门面共用 `DSH__FACADE__APIKEY`、吊销半径相同；
 * **生产前必须拆独立令牌**；本单不新增配置键。
 */
const FACADE_APIKEY_ENV = 'DSH__FACADE__APIKEY';

/**
 * 令牌提供者接缝：产出本次比对所用的期望密钥。
 * 现状读环境变量；将来接 JWT 验签 / 密钥服务时，只换实现，解析端口与 handler 不变。
 */
export interface PrincipalTokenProvider {
  /** 当前配置的静态密钥；空串 = 未配置（fail-closed，一律 401）。 */
  getApiKey(): string;
}

/** 默认提供者：读进程环境里与门面共用的临时密钥（见 `FACADE_APIKEY_ENV` 口径说明）。 */
export function envPrincipalTokenProvider(): PrincipalTokenProvider {
  return {
    getApiKey: () => (process.env[FACADE_APIKEY_ENV] ?? '').trim(),
  };
}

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

/**
 * 从请求头解析 principal。缺头 / 格式错 / 值错 / 密钥未配置统一 401，不区分原因（避免枚举凭据）。
 * 期望密钥由注入的 `PrincipalTokenProvider` 提供；本函数不接触环境变量名。
 */
export function resolveCommandPrincipal(
  headers: Record<string, string | undefined>,
  provider: PrincipalTokenProvider,
): PrincipalAuthResult {
  const expected = provider.getApiKey();
  const provided = parseBearer(headers.authorization);
  if (expected === '' || !safeKeyEqual(provided, expected)) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
  }
  const digest = createHash('sha256').update(expected).digest('hex').slice(0, 12);
  return {
    ok: true,
    principal: { id: `key:${digest}`, kind: 'service', scopes: [COMMAND_WRITE_SCOPE] },
  };
}
