/**
 * B29-I15 · 服务凭据换令牌（`POST /v1/auth/token`，契约 §3.1-A2）。
 *
 *   `{clientId, clientSecret, scope?[]}` → `{accessToken, tokenType, expiresIn, orgId, roles:[], scope}`
 *
 * 口径：
 *   - **只比哈希，明文不落库、不进日志、不回显**：凭据校验走 `IdentityRepository.verifyCredential`
 *     （scrypt + timingSafeEqual，I10）。失败一律 401 且不区分「主体不存在」与「凭据错」。
 *   - **签 `act=service` / 1800s**（契约 §2.1 服务面 + §2.2 TTL）：服务令牌不得代表人类用户写
 *     `created_by`（§2.1 铁律 2），所以 `roles` 恒为 `[]`。
 *   - **scope 收敛不放大**：请求的 scope 必须**逐项**落在该 client 的白名单里，且每个词都必须在
 *     8 词定稿词表内。**超出即 403 `TOKEN_SCOPE_MISMATCH`，绝不静默裁剪**——裁剪会让调用方以为
 *     "我要的都给了"，等真 403 时找不到原因。
 *   - 请求不带 `scope` → 令牌里**不写 scope claim**（I11 口径），响应回 `scope: []`：
 *     这种令牌只能过"只校验组织归属"的端点。
 *
 * 凭据库的现状（B29 取舍，见回执 §五）：B29 没有独立的 service client 表、也不许改 `migrations/`，
 * 所以 `clientId` 就是 `agent_identity` 里已注册的主体 id，凭据是它的 `agent_credential`
 * （一把或多把 active）。B30 拆出 `service_client` 表时，**只换 `ServiceCredentialPort` 的实现**，
 * 本文件的 HTTP 与令牌形状一个字不用改。
 *
 * 本文件**故意自带** 8 词词表与错误信封（没有 import I14 的 `auth.controller.ts`）：
 * 第 12 波四条各自从 `01bebc4` 切、互不 import（台账 §7.2.9 第 8 条）。三处重复是**有意的**，
 * 合并后再抽公共模块；词表漂移由测试里的字面量闸门挡住。
 */

import { TOKEN_TTL_SECONDS, type IssuedToken, type TokenIssueInput } from './token.service.js';

export const AUTH_TOKEN_PATH = '/v1/auth/token';
export const AUTH_TOKEN_MAX_BODY_BYTES = 8 * 1024;
export const AUTH_TOKEN_MAX_SCOPE_ITEMS = 32;

/** 契约 §2.2 的 8 个 scope 词（2026-12-04 批负责人定稿；第 9 个词即缺陷）。 */
export const SCOPE_VOCABULARY = [
  'org:read',
  'org:write',
  'preset:rw',
  'task:rw',
  'agent:rw',
  'event:write',
  'session:read',
  'ticker:fire',
] as const;

const VOCABULARY = new Set<string>(SCOPE_VOCABULARY);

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

function jsonResponse(status: number, payload: unknown): AuthHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  };
}

/** 契约 §1.3 错误信封。 */
export function authTokenError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): AuthHttpResponse {
  return jsonResponse(status, { error: { code, message, ...(details === undefined ? {} : { details }) } });
}

/* ───────────────────────────── 端口 ───────────────────────────── */

/** 凭据校验端口：**只回 orgId**（主体即 clientId），失败不区分原因。 */
export interface ServiceCredentialPort {
  verify(input: {
    clientId: string;
    clientSecret: string;
  }): Promise<{ ok: true; orgId: string } | { ok: false }>;
}

/** 令牌签发端口（`TokenService` 结构上即满足）。 */
export interface ServiceTokenIssuerPort {
  issue(input: TokenIssueInput): IssuedToken;
}

/** 吊销代数端口（可选；给了就必须拿到）。 */
export interface ServiceEpochPort {
  epochOf(principalId: string): Promise<number>;
}

/** 最小仓储形状：`IdentityRepository.verifyCredential` 结构上即满足（I10）。 */
export interface AgentCredentialRepositoryPort {
  verifyCredential(input: {
    agentId: string;
    secret: string;
    now?: Date;
  }): Promise<
    | { ok: true; agent: { orgId: string; status: string }; credential: unknown }
    | { ok: false; reason: string }
  >;
}

/**
 * 把 I10 的凭据仓储包成端口：`clientId` 就是 `agent_identity.agent_id`。
 * **所有失败原因压成 `{ok:false}`**——上层只回 401，不泄露"这个主体存在但凭据错了"。
 */
export function agentCredentialServicePort(
  repository: AgentCredentialRepositoryPort,
  now?: () => Date,
): ServiceCredentialPort {
  return {
    async verify({ clientId, clientSecret }) {
      try {
        const result = await repository.verifyCredential({
          agentId: clientId,
          secret: clientSecret,
          ...(now === undefined ? {} : { now: now() }),
        });
        return result.ok ? { ok: true, orgId: result.agent.orgId } : { ok: false };
      } catch {
        // 库不可达等异常也在端口内归一：调用方拿不到"库挂了"与"凭据错"的区别（防探测）。
        return { ok: false };
      }
    },
  };
}

/* ───────────────────────────── 控制器 ───────────────────────────── */

export interface AuthTokenControllerOptions {
  credentials: ServiceCredentialPort;
  tokens: ServiceTokenIssuerPort;
  /**
   * client 的 scope 白名单：`clientId → 允许的词`。**装配注入**（env / Secret），不落库。
   * 缺失的 client 视为白名单为空 → 任何 scope 请求都 403（收敛不放大）。
   */
  clientScopes?: Readonly<Record<string, readonly string[]>>;
  epochs?: ServiceEpochPort;
  now?: () => number;
  onError?: (error: Error, context: { phase: 'parse' | 'verify' | 'epoch' | 'issue' }) => void;
}

export class AuthTokenController {
  private readonly clientScopes: ReadonlyMap<string, readonly string[]>;
  private readonly now: () => number;

  constructor(private readonly options: AuthTokenControllerOptions) {
    const table = new Map<string, readonly string[]>();
    for (const [clientId, scopes] of Object.entries(options.clientScopes ?? {})) {
      for (const word of scopes) {
        // 白名单本身必须在 8 词内：装配错就启动失败，别等运行期才发现某个词永远匹配不上。
        if (!VOCABULARY.has(word)) {
          throw new Error(`I15：client ${clientId} 的白名单含词表外 scope（${word}），词表是契约 §2.2 的 8 词`);
        }
      }
      table.set(clientId, [...scopes]);
    }
    this.clientScopes = table;
    this.now = options.now ?? Date.now;
  }

  async handleHttp(request: AuthHttpRequest): Promise<AuthHttpResponse> {
    const [rawPath = ''] = request.path.split('?');
    if (rawPath.replace(/\/+$/, '') !== AUTH_TOKEN_PATH) {
      return authTokenError(404, 'NOT_FOUND', '端点不存在');
    }
    if (request.method.toUpperCase() !== 'POST') {
      return authTokenError(404, 'NOT_FOUND', '端点不存在');
    }
    return this.issueToken(request.body ?? '');
  }

  private async issueToken(rawBody: string): Promise<AuthHttpResponse> {
    if (rawBody.length > AUTH_TOKEN_MAX_BODY_BYTES) {
      return authTokenError(400, 'INVALID_ARGUMENT', `请求体超过 ${String(AUTH_TOKEN_MAX_BODY_BYTES)} 字节`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody === '' ? '{}' : rawBody);
    } catch {
      return authTokenError(400, 'INVALID_ARGUMENT', '请求体不是合法 JSON');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return authTokenError(400, 'INVALID_ARGUMENT', '请求体必须是对象');
    }
    const obj = parsed as Record<string, unknown>;

    const clientId = typeof obj.clientId === 'string' ? obj.clientId.trim() : '';
    const clientSecret = typeof obj.clientSecret === 'string' ? obj.clientSecret : '';
    if (clientId === '') return authTokenError(400, 'INVALID_ARGUMENT', 'clientId 必填', { field: 'clientId' });
    if (clientSecret === '') {
      return authTokenError(400, 'INVALID_ARGUMENT', 'clientSecret 必填', { field: 'clientSecret' });
    }
    if (/[\s.]/.test(clientId)) {
      return authTokenError(400, 'INVALID_ARGUMENT', 'clientId 不能含空白或点号', { field: 'clientId' });
    }

    const scopeParse = parseRequestedScope(obj.scope);
    if (scopeParse.kind === 'bad') {
      return authTokenError(400, 'INVALID_ARGUMENT', scopeParse.message, { field: 'scope' });
    }

    let verified: { ok: true; orgId: string } | { ok: false };
    try {
      verified = await this.options.credentials.verify({ clientId, clientSecret });
    } catch (error) {
      this.options.onError?.(asError(error), { phase: 'verify' });
      return authTokenError(503, 'UPSTREAM_UNAVAILABLE', '凭据校验不可用，稍后重试');
    }
    if (!verified.ok) {
      // 不区分「client 不存在」与「secret 错」，也不回显 clientId（防枚举）。
      return authTokenError(401, 'UNAUTHORIZED', '客户端凭据无效');
    }
    const orgId = verified.orgId.trim();
    if (orgId === '') {
      this.options.onError?.(new Error('凭据命中但 org 为空'), { phase: 'verify' });
      return authTokenError(401, 'UNAUTHORIZED', '客户端凭据无效');
    }

    const allowed = this.clientScopes.get(clientId) ?? [];
    const requested = scopeParse.scope;
    const beyond = requested.filter((word) => !allowed.includes(word));
    if (beyond.length > 0) {
      // 不裁剪、不替换：明确告诉调用方哪几个词越界。
      return authTokenError(403, 'TOKEN_SCOPE_MISMATCH', '请求的 scope 超出该 client 的白名单', {
        beyond,
        allowed: [...allowed],
      });
    }

    let epoch = 0;
    if (this.options.epochs !== undefined) {
      try {
        epoch = await this.options.epochs.epochOf(clientId);
      } catch (error) {
        this.options.onError?.(asError(error), { phase: 'epoch' });
        return authTokenError(503, 'UPSTREAM_UNAVAILABLE', '吊销代数不可用，拒绝签发（fail-closed）');
      }
    }

    let issued: IssuedToken;
    try {
      issued = this.options.tokens.issue({
        subject: clientId,
        orgId,
        actorType: 'service',
        epoch,
        // `roles: []` 会被签发侧按「空数组即非法」拒（I11-扩 的严口径）：服务令牌本来就没有角色，
        // 干脆不写这个 claim，验签侧读成 `[]`。响应里仍回 `roles: []` 供调用方对齐形状。
        ...(requested.length === 0 ? {} : { scope: requested }),
      });
    } catch (error) {
      this.options.onError?.(asError(error), { phase: 'issue' });
      return authTokenError(500, 'INTERNAL', '令牌签发失败');
    }

    return jsonResponse(200, {
      accessToken: issued.token,
      tokenType: 'Bearer',
      expiresIn: TOKEN_TTL_SECONDS.service,
      orgId,
      roles: [],
      scope: requested,
    });
  }
}

type ScopeParse = { kind: 'ok'; scope: string[] } | { kind: 'bad'; message: string };

/** 请求 scope：缺省 = 不要范围；给了就必须是非空字符串数组、词表内、不重复。 */
export function parseRequestedScope(raw: unknown): ScopeParse {
  if (raw === undefined || raw === null) return { kind: 'ok', scope: [] };
  if (!Array.isArray(raw)) return { kind: 'bad', message: 'scope 必须是字符串数组' };
  if (raw.length === 0) return { kind: 'bad', message: 'scope 不许为空数组（不要范围就别传）' };
  if (raw.length > AUTH_TOKEN_MAX_SCOPE_ITEMS) {
    return { kind: 'bad', message: `scope 最多 ${String(AUTH_TOKEN_MAX_SCOPE_ITEMS)} 项` };
  }
  const seen = new Set<string>();
  const scope: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item === '') return { kind: 'bad', message: 'scope 含非字符串或空项' };
    if (!VOCABULARY.has(item)) {
      return { kind: 'bad', message: `scope 含词表外取值（${item}）` };
    }
    if (seen.has(item)) return { kind: 'bad', message: `scope 重复（${item}）` };
    seen.add(item);
    scope.push(item);
  }
  return { kind: 'ok', scope };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
