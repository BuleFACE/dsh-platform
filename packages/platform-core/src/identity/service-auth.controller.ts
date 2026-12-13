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
 *
 * ## B37-I08 · 长效档 `serviceLong`（请求体可选 `ttlClass:'long'`）
 *
 * 起因：I06 的 `GET /v1/fourlib/context` 用平台 JWT 鉴权，而 service 档 TTL 只有 1800s ⇒ I07 把令牌
 * 物化上线后 **30 分钟后全部 401**，插件静默降级注入空、不报错。本条补 `serviceLong`（2592000s），
 * 让运维凭据不会自己断。
 *
 * 口径（§25.2 / §25.3，不许改）：
 *   - **只管理面可签**：请求体带 `ttlClass:'long'` 时，请求头必须带 `X-Admin-Token`，与装配注入的
 *     `adminToken`（生产来源 = `config.audit.adminToken`）**常量时间相等**；**空配置 fail-closed**。
 *   - **先验服务凭据、再判长效闸**：服务凭据不通过 ⇒ 恒 `401`（与有没有 `X-Admin-Token`、头对错无关）；
 *     凭据通过后管理凭据缺失/不匹配 ⇒ `403 TOKEN_LONG_TTL_FORBIDDEN`。顺序反过来，无凭据者就能用
 *     `ttlClass:'long'` 把「管理密钥对不对」当成 401/403 的 oracle 无限试探。
 *   - **不静默降级**：管理凭据缺失/错误 ⇒ `403 TOKEN_LONG_TTL_FORBIDDEN`，**绝不回落到 1800s 照签**
 *     ——回落等于把「30 分钟一次静默失效」原封不动保留，还让调用方以为拿到了 30 天。
 *   - **`act` 不变**：长效令牌的 `act` 仍是 `'service'`，只有 `expiresIn` 与 `ttlClass` claim 变化。
 *   - **仍可吊销**：`epoch` 照旧从 `revocationService` 取，`revocation_epoch` 变更即失效。
 *   - **不走 `X-Internal-Token`**：契约 §2.1 铁律 1（`b29-api-v1.md` §2.1）明写「内部令牌**不得**用于
 *     `/v1/*`」，本端点属 `/v1/*` ⇒ 内部令牌支被铁律否决，只认管理面凭据。
 *   - `ttlClass` 一次只认闭集 `'long'`；其它值 ⇒ `400 INVALID_ARGUMENT`（不是静默忽略）。
 *   - **`ttlClass` 不进鉴权**：它只是令牌属性，守卫不看它（`scope`/`act`/`epoch` 才是权限）。
 */

import { timingSafeEqual } from 'node:crypto';
import {
  TOKEN_TTL_SECONDS,
  TOKEN_TTL_CLASSES,
  isTokenTtlClass,
  type IssuedToken,
  type TokenIssueInput,
  type TokenTtlClass,
} from './token.service.js';

export const AUTH_TOKEN_PATH = '/v1/auth/token';
export const AUTH_TOKEN_MAX_BODY_BYTES = 8 * 1024;
export const AUTH_TOKEN_MAX_SCOPE_ITEMS = 32;

/**
 * 管理端凭据头（B37-I08）。与 `admin/admin.controller.ts` / `config.audit.adminToken` **同一枚凭据**，
 * 不新开一套密钥（照抄既有守卫：`admin/admin-auth.ts:10-22` 的常量时间比较 + 空配置 fail-closed）。
 */
export const AUTH_TOKEN_ADMIN_TOKEN_HEADER = 'x-admin-token';

/** 长效档被拒的错误码（判据 4：只管理面可签；不回落到 1800s）。 */
export const TOKEN_LONG_TTL_FORBIDDEN = 'TOKEN_LONG_TTL_FORBIDDEN';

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

/** 取头（大小写不敏感）：与 `fourlib-context.controller.ts` / `mount/*` 同口径。 */
function header(headers: Record<string, string | undefined>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

/**
 * 常量时间比较 + 空配置 fail-closed（B37-I08）。
 *
 * **逐字照抄既有守卫**，不 import：`admin/admin-auth.ts:10-22` 会往本框架无关文件里拖 `@nestjs/common`；
 * `mount/internal-preset.controller.ts:34-41` 那份还要求「不许含空白」。本文件取二者交集口径：
 * 空期望 / 空提供 / **提供值含空白** / 长度不等 → false，其余 `timingSafeEqual`。
 *
 * 「含空白即 false」照抄 `internal-preset.controller.ts:37`。当前期望值构造时已 trim ⇒ 该行与
 * 「长度不等」等价，但**必须显式保留**：否则「照抄既有守卫」这句话是假的，且下次有人改掉 trim
 * 逻辑时，`' secret'` 会被当成合法凭据。
 */
function safeAdminTokenEqual(provided: string | undefined, expected: string): boolean {
  if (expected === '' || provided === undefined || provided === '') return false;
  if (/\s/.test(provided)) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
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
  /**
   * 管理端凭据（B37-I08）：**请求体带 `ttlClass:'long'` 时**必须由 `X-Admin-Token` 与之常量时间相等。
   *
   * 生产来源 = `config.audit.adminToken`（`admin/admin-auth.ts` 同一枚）；**装配注入，不落库**。
   * **缺省 / 空串 = 关闭长效档**（fail-closed：任何 `ttlClass:'long'` 请求一律 403，
   * 绝不回落到 1800s 照签）。
   */
  adminToken?: string;
  now?: () => number;
  onError?: (error: Error, context: { phase: 'parse' | 'verify' | 'epoch' | 'issue' }) => void;
}

export class AuthTokenController {
  private readonly clientScopes: ReadonlyMap<string, readonly string[]>;
  private readonly now: () => number;
  /** 空串 = 长效档关闭（fail-closed），不是「谁都放行」。 */
  private readonly adminToken: string;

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
    this.adminToken = (options.adminToken ?? '').trim();
  }

  async handleHttp(request: AuthHttpRequest): Promise<AuthHttpResponse> {
    const [rawPath = ''] = request.path.split('?');
    if (rawPath.replace(/\/+$/, '') !== AUTH_TOKEN_PATH) {
      return authTokenError(404, 'NOT_FOUND', '端点不存在');
    }
    if (request.method.toUpperCase() !== 'POST') {
      return authTokenError(404, 'NOT_FOUND', '端点不存在');
    }
    return this.issueToken(request.body ?? '', request.headers ?? {});
  }

  private async issueToken(
    rawBody: string,
    headers: Record<string, string | undefined>,
  ): Promise<AuthHttpResponse> {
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

    // B37-I08：`ttlClass` 先做**闭集解析**（400，纯形状校验，不读任何密钥，无可探测信息）；
    // 长效**闸门**必须放在服务凭据校验之后 —— 见下方「先验凭据、再判 long」。
    const ttlClassParse = parseRequestedTtlClass(obj.ttlClass);
    if (ttlClassParse.kind === 'bad') {
      return authTokenError(400, 'INVALID_ARGUMENT', ttlClassParse.message, { field: 'ttlClass' });
    }
    const ttlClass: TokenTtlClass | undefined = ttlClassParse.ttlClass;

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

    // B37-I08 安全口径：**先校验服务凭据（失败即 401），凭据通过后才判长效闸（失败 403）**。
    // 顺序反过来时，`/v1/auth/token`（selfAuth，无前置鉴权）上无凭据者发 `ttlClass:'long'`
    // 就能把 `X-Admin-Token` 的对错读成「头对 ⇒ 401 / 头错 ⇒ 403」，等于共享管理密钥
    // （`DSH__AUDIT__ADMINTOKEN`）的有效性 oracle，可无限试探。故此处换位，且不采用
    // 「给 403 加限流」或「一律塌成 401」两种绕法。
    if (ttlClass === 'long' && !this.longTtlAllowed(headers)) {
      // 判据 4：凭据已通过、管理凭据缺失/不匹配 ⇒ 403，**不降级成 1800s**（降级 = 留着 30 分钟一次静默失效的坑）。
      this.options.onError?.(new Error('长效档签发被拒：管理端凭据缺失或不匹配'), { phase: 'issue' });
      return authTokenError(
        403,
        TOKEN_LONG_TTL_FORBIDDEN,
        '长效档（ttlClass=long）只允许内部管理面签发：需要 X-Admin-Token',
        { field: 'ttlClass', required: AUTH_TOKEN_ADMIN_TOKEN_HEADER },
      );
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
        // B37-I08：只有走到这里（管理凭据已过闸）才带长效标记；否则一个字都不写 ⇒ 老行为逐字不变。
        ...(ttlClass === undefined ? {} : { ttlClass }),
      });
    } catch (error) {
      this.options.onError?.(asError(error), { phase: 'issue' });
      return authTokenError(500, 'INTERNAL', '令牌签发失败');
    }

    return jsonResponse(200, {
      accessToken: issued.token,
      tokenType: 'Bearer',
      // 按**实际签出的档**回显（B37-I08：long ⇒ 2592000）。写死 `service` 会让调用方以为 1800s。
      expiresIn: TOKEN_TTL_SECONDS[issued.tier],
      orgId,
      roles: [],
      scope: requested,
    });
  }

  /**
   * 长效档闸门：`adminToken` 未配置 ⇒ 一律 false（fail-closed）；配置了则常量时间比对请求头。
   * **不读 `X-Internal-Token`**：契约 §2.1 铁律 1 禁止内部令牌用于 `/v1/*`。
   */
  private longTtlAllowed(headers: Record<string, string | undefined>): boolean {
    if (this.adminToken === '') return false;
    return safeAdminTokenEqual(header(headers, AUTH_TOKEN_ADMIN_TOKEN_HEADER), this.adminToken);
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

type TtlClassParse = { kind: 'ok'; ttlClass: TokenTtlClass | undefined } | { kind: 'bad'; message: string };

/**
 * 请求体 `ttlClass`（B37-I08）：缺省 / `null` = 不要长效档；给了就必须是闭集里的 `'long'`。
 * **不静默忽略非法值**：`'short'` / 空串 / 非字符串一律 400，让调用方当场知道自己写错了。
 */
export function parseRequestedTtlClass(raw: unknown): TtlClassParse {
  if (raw === undefined || raw === null) return { kind: 'ok', ttlClass: undefined };
  if (!isTokenTtlClass(raw)) {
    return {
      kind: 'bad',
      message: `ttlClass 只接受 ${TOKEN_TTL_CLASSES.map((c) => `'${c}'`).join(' / ')}（闭集）`,
    };
  }
  return { kind: 'ok', ttlClass: raw };
}


