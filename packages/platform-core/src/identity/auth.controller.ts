/**
 * B29-I14 · 门户凭据换平台令牌（契约 §2.3 + §3.1-A1）。
 *
 *   `POST /v1/auth/exchange`  `Authorization: Bearer <portal accessToken>`（无 body）
 *   → `{accessToken, tokenType:"Bearer", expiresIn, orgId, roles, scope}`
 *
 * 链路：验门户令牌（HS256 / `portal-jwt-secret` / `maxTokenAgeSeconds` 卡 `iat`，I13 适配器）
 *      → `sub`（门户 `id`）→ 查 `org_config.members` 定 org 与 role（§2.4：`admin`→`owner`，其余→`member`）
 *      → 取吊销代数（I12，可选；查不到就 503，不给"没查过 epoch 的令牌"）
 *      → 签 `act=user` 档（3600s）令牌。
 *
 * 三个口径（都与契约对表，见回执 §五）：
 *   1. **不猜组织**：一个 uid 命中多个 org 且没带 `?org=` → `409 ORG_AMBIGUOUS`；带了的 org 不在命中里
 *      → `403 ORG_MISMATCH`。零命中也是 `403 ORG_MISMATCH`（用户面折 403，不泄露"这个 org 存不存在"）。
 *   2. **scope 在这里定，且只在这里定**：`role → scope` 的映射是签发策略，落在本文件（`USER_SCOPE_BY_ROLE`）；
 *      令牌服务本身不做任何推导（I11-扩 的口径）。新增 scope 词必须同时改这张表与契约 §2.2 词表。
 *   3. **`roles` 只做展示**：不参与鉴权（契约 §2.2），本端点把它原样放进令牌与响应，守卫不许看它。
 *
 * 边界：不建模块（I18 装配）、不做 refresh（B29 不引入第二套生命周期，刷新 = 重新 exchange）、
 * 不写库（只读 `org_config.members`）。框架无关 `handleHttp`，HTTP 挂载归 I18-挂载。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PortalTokenClaims } from './portal-auth.adapter.js';
import { TOKEN_TTL_SECONDS, type IssuedToken, type TokenIssueInput } from './token.service.js';

export const AUTH_EXCHANGE_PATH = '/v1/auth/exchange';

/**
 * 契约 §2.2 scope 词表：基础 8 词（2026-12-04 定稿）逐字未动（R4）；
 * B32-I09 增补 `session:rw` / `plugin:rw` / `mcp:rw` 三词（设计 v2.4 约定 4）。
 */
export const SCOPE_VOCABULARY = [
  'org:read',
  'org:write',
  'preset:rw',
  'task:rw',
  'agent:rw',
  'event:write',
  'session:read',
  'ticker:fire',
  'session:rw',
  'plugin:rw',
  'mcp:rw',
] as const;
export type ScopeWord = (typeof SCOPE_VOCABULARY)[number];

/**
 * `role → scope`：**签发策略只此一份**。
 * - `owner` 拿全量词表（含 `org:write`、`ticker:fire`——改组织配置与手动触发 ticker 都属管理动作）；
 * - `member` 拿日常 6 词（去掉 `org:write` 与 `ticker:fire`），读组织配置仍需 `org:read`。
 * 判据是「这个动作会不会改变别人看到的东西」：改 org 配置、替全组织触发 ticker 都会。
 */
export const USER_SCOPE_BY_ROLE: Readonly<Record<'owner' | 'member', readonly ScopeWord[]>> = {
  owner: [...SCOPE_VOCABULARY],
  member: ['org:read', 'preset:rw', 'task:rw', 'agent:rw', 'event:write', 'session:read'],
};

/** 平台侧成员角色（契约 §2.4：只有两值）。 */
export type PlatformRole = 'owner' | 'member';

/**
 * 成员角色归一 → 平台两值（契约 §2.4）。
 * **`org_config.members` 里存的是平台值 `owner|member`**，门户值（`admin`）只在首次建 org 时出现；
 * 两种都认，是因为初始化那一次可能直接把门户角色写进来。判据：只有 `admin`/`owner` 是 owner。
 */
export function toPlatformRole(portalRole: unknown): PlatformRole {
  if (typeof portalRole !== 'string') return 'member';
  const value = portalRole.trim().toLowerCase();
  return value === 'admin' || value === 'owner' ? 'owner' : 'member';
}

/* ───────────────────────────── 端口 ───────────────────────────── */

/** 门户令牌验签端口（`PortalAuthAdapter` 结构上即满足）。 */
export interface PortalTokenVerifierPort {
  verifyAccessToken(token: string): PortalTokenClaims;
}

/** org 成员反查端口（`OrgConfigRepository.findByMemberUid` 结构上即满足）。 */
export interface OrgMembershipPort {
  findByMemberUid(
    uid: string,
    options?: { limit?: number },
  ): Promise<Array<{ orgId: string; members: Array<{ uid: string; role: string }> }>>;
}

/** 令牌签发端口（`TokenService` 结构上即满足）。 */
export interface TokenIssuerPort {
  issue(input: TokenIssueInput): IssuedToken;
}

/** 吊销代数端口（`RevocationService` 结构上即满足；可选）。 */
export interface EpochPort {
  epochOf(principalId: string): Promise<number>;
}

/* ───────────────────────────── HTTP 形状 ───────────────────────────── */

export interface AuthHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

export interface AuthHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface AuthExchangeControllerOptions {
  portal: PortalTokenVerifierPort;
  orgs: OrgMembershipPort;
  tokens: TokenIssuerPort;
  /** 可选：给了就必须拿到代数；拿不到 → 503（fail-closed）。 */
  epochs?: EpochPort;
  /**
   * 门户令牌最大年龄（秒），契约 §2.3 默认 **300**。
   * 端口层自己也判一次：适配器默认是 900（I13 的通用兜底），装配方忘了传就会宽 3 倍——
   * 所以默认值钉在这里，装配没配也按契约走。
   */
  maxTokenAgeSeconds?: number;
  now?: () => number;
  onError?: (error: Error, context: { phase: 'verify' | 'orgs' | 'epoch' | 'issue' }) => void;
}

/** 契约 §2.3 的门户令牌最大年龄默认值。 */
export const DEFAULT_MAX_PORTAL_TOKEN_AGE_SECONDS = 300;

function jsonResponse(status: number, payload: unknown): AuthHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  };
}

/** 契约 §1.3 错误信封。 */
export function authError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): AuthHttpResponse {
  return jsonResponse(status, { error: { code, message, ...(details === undefined ? {} : { details }) } });
}

function headerValue(headers: Record<string, string | undefined>, name: string): string | undefined {
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function bearerOf(headers: Record<string, string | undefined>): string | undefined {
  const auth = headerValue(headers, 'authorization');
  if (auth === undefined || auth.trim() === '') return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match === null ? undefined : (match[1] ?? '').trim();
}

/** 组织 id 形状：非空、无空白、无点号（与 I21/I23/I25 同口径）。 */
function isOrgIdShape(value: string): boolean {
  return value !== '' && !/[\s.]/.test(value);
}

export type AuthExchangeRoute = { kind: 'exchange'; orgHint: string | null } | { kind: 'not-found' };

/** 只认 `POST /v1/auth/exchange`；`?org=` 是唯一允许的 query。 */
export function routeAuthExchange(method: string, path: string): AuthExchangeRoute {
  const [rawPath = '', rawQuery = ''] = path.split('?');
  const clean = rawPath.replace(/\/+$/, '');
  if (clean !== AUTH_EXCHANGE_PATH) return { kind: 'not-found' };
  if (method.toUpperCase() !== 'POST') return { kind: 'not-found' };
  const params = new URLSearchParams(rawQuery);
  const org = (params.get('org') ?? '').trim();
  return { kind: 'exchange', orgHint: org === '' ? null : org };
}

/* ───────────────────────────── 控制器 ───────────────────────────── */

export class AuthExchangeController {
  private readonly maxTokenAgeMs: number;
  private readonly now: () => number;

  constructor(private readonly options: AuthExchangeControllerOptions) {
    const maxAge = options.maxTokenAgeSeconds ?? DEFAULT_MAX_PORTAL_TOKEN_AGE_SECONDS;
    if (!Number.isInteger(maxAge) || maxAge <= 0) {
      throw new Error(`I14：maxTokenAgeSeconds 非法（${String(options.maxTokenAgeSeconds)}）`);
    }
    this.maxTokenAgeMs = maxAge * 1000;
    this.now = options.now ?? Date.now;
  }

  async handleHttp(request: AuthHttpRequest): Promise<AuthHttpResponse> {
    const route = routeAuthExchange(request.method, request.path);
    if (route.kind === 'not-found') {
      return authError(404, 'NOT_FOUND', '端点不存在');
    }
    return this.exchange(request.headers, route.orgHint);
  }

  private async exchange(
    headers: Record<string, string | undefined>,
    orgHint: string | null,
  ): Promise<AuthHttpResponse> {
    const portalToken = bearerOf(headers);
    if (portalToken === undefined || portalToken === '') {
      return authError(401, 'UNAUTHORIZED', '缺少门户访问令牌');
    }

    let claims: PortalTokenClaims;
    try {
      claims = this.options.portal.verifyAccessToken(portalToken);
    } catch (error) {
      // 门户适配器已经把「过期/太旧/签名不符」都归一到自己的错误码；对外一律 401，不区分防枚举。
      this.options.onError?.(asError(error), { phase: 'verify' });
      return authError(401, 'UNAUTHORIZED', '门户令牌无效、已过期或签发过久');
    }

    const uid = claims.id.trim();
    if (uid === '') return authError(401, 'UNAUTHORIZED', '门户令牌缺少主体');

    // 契约 §2.3 的第二道：`iat` 不超过 maxTokenAgeSeconds（默认 300）。
    // 适配器那道用的是它自己的默认（900s），这里按契约再卡一次，取两者中更严的那次判定。
    if (this.now() - claims.issuedAtMs > this.maxTokenAgeMs) {
      return authError(401, 'UNAUTHORIZED', '门户令牌签发过久，请重新登录换取');
    }

    if (orgHint !== null && !isOrgIdShape(orgHint)) {
      return authError(400, 'INVALID_ARGUMENT', 'org 不能为空、不能含空白或点号', { field: 'org' });
    }

    let hits: Array<{ orgId: string; members: Array<{ uid: string; role: string }> }>;
    try {
      hits = await this.options.orgs.findByMemberUid(uid, { limit: 50 });
    } catch (error) {
      this.options.onError?.(asError(error), { phase: 'orgs' });
      return authError(503, 'UPSTREAM_UNAVAILABLE', '组织归属查询失败，稍后重试');
    }

    const picked = pickOrg(hits, uid, orgHint);
    if (picked.kind === 'ambiguous') {
      return authError(409, 'ORG_AMBIGUOUS', '该用户属于多个组织，请用 ?org=<orgId> 指定', {
        candidates: picked.candidates,
      });
    }
    if (picked.kind === 'none') {
      // 用户面一律 403（契约 §5：ORG_NOT_FOUND 只给管理员面）。
      return authError(
        403,
        'ORG_MISMATCH',
        '该用户不在任何组织成员里，或不在指定组织',
        orgHint === null ? undefined : { orgId: orgHint },
      );
    }

    const role = toPlatformRole(picked.role);
    const scope = [...USER_SCOPE_BY_ROLE[role]];

    let epoch = 0;
    if (this.options.epochs !== undefined) {
      try {
        epoch = await this.options.epochs.epochOf(uid);
      } catch (error) {
        this.options.onError?.(asError(error), { phase: 'epoch' });
        return authError(503, 'UPSTREAM_UNAVAILABLE', '吊销代数不可用，拒绝签发（fail-closed）');
      }
    }

    let issued: IssuedToken;
    try {
      issued = this.options.tokens.issue({
        subject: uid,
        orgId: picked.orgId,
        actorType: 'user',
        epoch,
        scope,
        roles: [role],
      });
    } catch (error) {
      this.options.onError?.(asError(error), { phase: 'issue' });
      return authError(500, 'INTERNAL', '令牌签发失败');
    }

    return jsonResponse(200, {
      accessToken: issued.token,
      tokenType: 'Bearer',
      expiresIn: TOKEN_TTL_SECONDS.user,
      orgId: picked.orgId,
      roles: [role],
      scope,
    });
  }
}

type PickOrgResult =
  | { kind: 'ok'; orgId: string; role: string }
  | { kind: 'none' }
  | { kind: 'ambiguous'; candidates: string[] };

/**
 * 从「该 uid 命中的组织」里挑一个：带 `?org=` 就只认它；不带就必须唯一。
 * `role` 取该组织 members 里这个 uid 的角色（门户 `admin` 的映射在调用方做）。
 */
export function pickOrg(
  hits: Array<{ orgId: string; members: Array<{ uid: string; role: string }> }>,
  uid: string,
  orgHint: string | null,
): PickOrgResult {
  const withMember = hits
    .map((hit) => ({ orgId: hit.orgId, member: hit.members.find((m) => m.uid === uid) }))
    .filter((hit): hit is { orgId: string; member: { uid: string; role: string } } => hit.member !== undefined);

  if (withMember.length === 0) return { kind: 'none' };

  if (orgHint !== null) {
    const match = withMember.find((hit) => hit.orgId === orgHint);
    return match === undefined ? { kind: 'none' } : { kind: 'ok', orgId: match.orgId, role: match.member.role };
  }

  if (withMember.length === 1) {
    const only = withMember[0] as { orgId: string; member: { uid: string; role: string } };
    return { kind: 'ok', orgId: only.orgId, role: only.member.role };
  }
  return { kind: 'ambiguous', candidates: withMember.map((hit) => hit.orgId) };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/* ───────────────────────────── node 薄壳 ───────────────────────────── */

/** 给冒烟/直挂用：把 `IncomingMessage` 读成 `AuthHttpRequest`（body 不解析，exchange 不读 body）。 */
export async function readAuthRequest(request: IncomingMessage, maxBodyBytes = 4096): Promise<AuthHttpRequest> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buf.length;
    if (size > maxBodyBytes) throw new Error('请求体过大');
    chunks.push(buf);
  }
  const headers: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(request.headers)) {
    headers[key] = Array.isArray(value) ? value[0] : value;
  }
  return {
    method: request.method ?? 'GET',
    path: request.url ?? '/',
    headers,
    body: Buffer.concat(chunks).toString('utf8'),
  };
}

export function writeAuthResponse(response: ServerResponse, result: AuthHttpResponse): void {
  response.statusCode = result.status;
  for (const [key, value] of Object.entries(result.headers)) response.setHeader(key, value);
  response.end(result.body);
}
