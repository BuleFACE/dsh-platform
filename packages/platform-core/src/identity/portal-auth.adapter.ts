/**
 * B29-I13 · 门户认证适配器（portal-auth-adapter）。
 *
 * 为什么单独一个文件：门户（LibreChat 那一份）的 URL、路径、cookie 名、HS256 共享密钥
 * **只允许出现在这里**。身份链接线上任何别处要"猜门户怎么调的"，都必须走本适配器，
 * 否则 30180 门户一改路径，散落各处的调用会把 B29 的 AUTH_MODE=shadow 变成全站 401。
 *
 * 门户侧事实（B29 评审 §2 行 5，都是实测过的，不要凭"标准 OIDC"改）：
 *   - `/api/auth/login` 挂 same-origin 守卫：**无 `Origin`、无 `Sec-Fetch-Site` 时放行**——所以服务端
 *     调用不要带这两个头（带了且不匹配会被拒）。
 *   - 登录返回 access token（HS256，claims 只有 `id/username/provider/email/issuedAtMs`，**无 role/org**），
 *     并用 `Set-Cookie` 下发 httpOnly 的 refresh cookie；**每次 refresh 都轮换**，调用方必须回写新 cookie。
 *   - access token 是**对称签名、无 JWKS**：平台侧只能用共享 `JWT_SECRET` 验签，验不了就拒。
 *   - 组织/角色不在 claims 里：必须再走 `GET /api/user`（或 `org_config.members`）反查，别指望令牌。
 *
 * 边界：本文件只做「HTTP 调用 + 验签 + claims 校验 + 错误归一」，**不建模块**（I18 的
 * `identity.module.ts`）、**不做 exchange 端点**（I14）、**不查 org**（I14/I20）。未接线前是纯库。
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

/** 门户侧固定路径（唯一允许出现门户 URL 布局的地方）。 */
export const PORTAL_PATHS = {
  login: '/api/auth/login',
  refresh: '/api/auth/refresh',
  user: '/api/user',
} as const;

/** env 键（k8s 侧由 secretKeyRef / configMap 注入）。 */
export const PORTAL_ENV_KEYS = {
  baseUrl: 'DSH__IDENTITY__PORTAL__BASEURL',
  jwtSecret: 'DSH__IDENTITY__PORTAL__JWTSECRET',
  timeoutMs: 'DSH__IDENTITY__PORTAL__TIMEOUTMS',
} as const;

/** 门户 refresh cookie 名（httpOnly、每次轮换）。 */
export const PORTAL_REFRESH_COOKIE = 'refreshToken';

export const DEFAULT_TIMEOUT_MS = 8000;
/** access token 最大年龄（秒）：claims 里可能没有 exp，用签发时刻兜底。默认 15 分钟。 */
export const DEFAULT_MAX_TOKEN_AGE_SECONDS = 900;
/** 允许的时钟偏差（毫秒）。 */
export const CLOCK_SKEW_MS = 60_000;

export type PortalErrorCode =
  | 'bad-config'
  | 'bad-request'
  | 'timeout'
  | 'upstream-status'
  | 'bad-response'
  | 'invalid-credentials'
  | 'bad-token'
  | 'expired-token'
  | 'stale-token';

export class PortalAuthError extends Error {
  constructor(
    readonly code: PortalErrorCode,
    message: string,
    readonly upstreamStatus?: number,
  ) {
    super(message);
    this.name = 'PortalAuthError';
  }
}

/** 门户返回的用户体（`GET /api/user`）。只保留平台用得上的字段。 */
export interface PortalUser {
  id: string;
  username: string;
  email: string;
  provider: string;
}

/** 门户 access token 的 claims（**没有** role/org，别往外扩语义）。 */
export interface PortalTokenClaims {
  id: string;
  username: string;
  provider: string;
  email: string;
  issuedAtMs: number;
  /** 令牌指纹（日志用，不回显原文）。 */
  fingerprint: string;
}

/** 登录/刷新后的会话载荷。cookie 是**原始 Cookie 值**，调用方负责安全存储。 */
export interface PortalSession {
  accessToken: string;
  refreshCookie: string | null;
  user: PortalUser | null;
}

/** 最小 fetch 契约：不引 DOM/undici 类型，测试里塞假实现即可。 */
export interface FetchResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<FetchResponseLike>;

export interface PortalAuthAdapterOptions {
  /** 门户根地址，如 `http://portal:3080`（不要带尾斜杠，带了会被归一）。 */
  baseUrl: string;
  /** 与门户共享的 JWT_SECRET（HS256 对称）。只从 Secret 注入，不落配置树。 */
  jwtSecret: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  maxTokenAgeSeconds?: number;
  now?: () => number;
}

const fingerprintOf = (token: string): string =>
  createHmac('sha256', 'dsh-portal-token-fingerprint').update(token).digest('hex').slice(0, 16);

function base64urlDecode(segment: string): string {
  return Buffer.from(segment, 'base64url').toString('utf8');
}

/**
 * 门户认证适配器。所有方法要么返回结构化结果，要么抛 `PortalAuthError`（带 code +
 * upstreamStatus），**不把门户的原始报错透出去**——那里可能带 cookie 或内部地址。
 */
export class PortalAuthAdapter {
  private readonly baseUrl: string;
  private readonly jwtSecret: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxTokenAgeMs: number;
  private readonly now: () => number;

  constructor(options: PortalAuthAdapterOptions) {
    const baseUrl = (options.baseUrl ?? '').trim().replace(/\/+$/, '');
    if (baseUrl === '') {
      throw new PortalAuthError('bad-config', 'portal baseUrl 未配置（门户 URL 只从 env/Secret 注入）');
    }
    const jwtSecret = options.jwtSecret ?? '';
    if (jwtSecret === '') {
      throw new PortalAuthError('bad-config', 'portal jwtSecret 未配置：HS256 对称验签必须有共享密钥');
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new PortalAuthError('bad-config', `portal timeoutMs 非法：${String(timeoutMs)}`);
    }
    const maxAge = options.maxTokenAgeSeconds ?? DEFAULT_MAX_TOKEN_AGE_SECONDS;
    if (!Number.isInteger(maxAge) || maxAge <= 0) {
      throw new PortalAuthError('bad-config', `portal maxTokenAgeSeconds 非法：${String(maxAge)}`);
    }
    this.baseUrl = baseUrl;
    this.jwtSecret = jwtSecret;
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
    this.timeoutMs = timeoutMs;
    this.maxTokenAgeMs = maxAge * 1000;
    this.now = options.now ?? Date.now;
  }

  get portalBaseUrl(): string {
    return this.baseUrl;
  }

  /** 账号密码登录（人类登录走门户，平台只转发，不落密码）。 */
  async login(username: string, password: string): Promise<PortalSession> {
    if (typeof username !== 'string' || username === '' || typeof password !== 'string' || password === '') {
      throw new PortalAuthError('bad-request', 'login 需要非空的 username 与 password');
    }
    const res = await this.request(PORTAL_PATHS.login, {
      body: JSON.stringify({ email: username, password }),
    });
    if (res.status === 401 || res.status === 403) {
      throw new PortalAuthError('invalid-credentials', '门户拒绝登录（账号或口令不正确）', res.status);
    }
    const payload = await this.jsonOrThrow(res, 'login');
    return this.toSession(payload, res, 'login');
  }

  /**
   * 刷新：带上门户下发的 refresh cookie，返回**轮换后的新 cookie**。
   * 门户每次刷新都换值，调用方不回写就会在下一次刷新时被登出。
   */
  async refresh(refreshCookie: string): Promise<PortalSession> {
    const cookie = normalizeCookie(refreshCookie);
    if (cookie === null) {
      throw new PortalAuthError('bad-request', `refresh 需要 ${PORTAL_REFRESH_COOKIE} cookie`);
    }
    const res = await this.request(PORTAL_PATHS.refresh, { cookie });
    if (res.status === 401 || res.status === 403) {
      throw new PortalAuthError('invalid-credentials', '门户拒绝刷新（cookie 已失效或被轮换）', res.status);
    }
    const payload = await this.jsonOrThrow(res, 'refresh');
    return this.toSession(payload, res, 'refresh');
  }

  /** 反查用户体（组织/角色只在门户里，令牌 claims 不带）。 */
  async getUser(accessToken: string): Promise<PortalUser> {
    if (typeof accessToken !== 'string' || accessToken === '') {
      throw new PortalAuthError('bad-request', 'getUser 需要非空 access token');
    }
    const res = await this.request(PORTAL_PATHS.user, { bearer: accessToken, method: 'GET' });
    if (res.status === 401 || res.status === 403) {
      throw new PortalAuthError('invalid-credentials', '门户拒绝该 access token', res.status);
    }
    const payload = await this.jsonOrThrow(res, 'getUser');
    return parseUser(payload);
  }

  /**
   * 本地验签（**不发网络请求**）：HS256 + 共享密钥，claims 只认
   * `id/username/provider/email/issuedAtMs`。验的是"这串是门户签的且还新鲜"，
   * **不是**"这个人有权限"——权限由 I14/I17 判。
   */
  verifyAccessToken(token: string): PortalTokenClaims {
    if (typeof token !== 'string' || token === '') {
      throw new PortalAuthError('bad-token', '令牌为空');
    }
    const parts = token.split('.');
    if (parts.length !== 3) throw new PortalAuthError('bad-token', '令牌不是三段式 JWS');
    const [headerSegment, payloadSegment, signatureSegment] = parts as [string, string, string];
    if (headerSegment === '' || payloadSegment === '' || signatureSegment === '') {
      throw new PortalAuthError('bad-token', '令牌存在空段');
    }

    const header = parseJsonObject(headerSegment, 'header');
    if (header.alg !== 'HS256') {
      throw new PortalAuthError('bad-token', `算法不允许：${String(header.alg)}（门户只有 HS256）`);
    }

    const expected = createHmac('sha256', this.jwtSecret)
      .update(`${headerSegment}.${payloadSegment}`)
      .digest();
    const given = Buffer.from(signatureSegment, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(expected, given)) {
      throw new PortalAuthError('bad-token', '签名校验失败（密钥不匹配或令牌被改）');
    }

    const payload = parseJsonObject(payloadSegment, 'payload');
    const id = payload.id;
    const username = payload.username;
    const provider = payload.provider;
    const email = payload.email;
    const issuedAtMs = payload.issuedAtMs;
    if (typeof id !== 'string' || id === '') throw new PortalAuthError('bad-token', 'claims.id 非法');
    if (typeof username !== 'string' || username === '') {
      throw new PortalAuthError('bad-token', 'claims.username 非法');
    }
    if (typeof provider !== 'string') throw new PortalAuthError('bad-token', 'claims.provider 非法');
    if (typeof issuedAtMs !== 'number' || !Number.isFinite(issuedAtMs)) {
      throw new PortalAuthError('bad-token', 'claims.issuedAtMs 非法');
    }

    const nowMs = this.now();
    // 门户若带了 exp 就按 exp 判（更严）；没带就退回"签发时刻 + 最大年龄"。
    if (typeof payload.exp === 'number') {
      if (payload.exp * 1000 <= nowMs) {
        throw new PortalAuthError('expired-token', `令牌已过期（exp=${String(payload.exp)}）`);
      }
    }
    if (issuedAtMs > nowMs + CLOCK_SKEW_MS) {
      throw new PortalAuthError('bad-token', `issuedAtMs 在未来（${issuedAtMs} > ${nowMs}）`);
    }
    if (nowMs - issuedAtMs > this.maxTokenAgeMs) {
      throw new PortalAuthError(
        'stale-token',
        `令牌签发过久（${Math.round((nowMs - issuedAtMs) / 1000)}s > ${Math.round(this.maxTokenAgeMs / 1000)}s）`,
      );
    }

    return {
      id,
      username,
      provider,
      email: typeof email === 'string' ? email : '',
      issuedAtMs,
      fingerprint: fingerprintOf(token),
    };
  }

  private async request(
    path: string,
    opts: { method?: string; body?: string; cookie?: string; bearer?: string },
  ): Promise<FetchResponseLike> {
    const headers: Record<string, string> = { accept: 'application/json' };
    // 刻意不设 Origin / Sec-Fetch-Site：门户的 same-origin 守卫在两者都缺时放行。
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (opts.cookie !== undefined) headers.cookie = opts.cookie;
    if (opts.bearer !== undefined) headers.authorization = `Bearer ${opts.bearer}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: opts.method ?? 'POST',
        headers,
        ...(opts.body === undefined ? {} : { body: opts.body }),
        signal: controller.signal,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (controller.signal.aborted) {
        throw new PortalAuthError('timeout', `门户请求超时（${this.timeoutMs}ms）：${path}`);
      }
      throw new PortalAuthError('upstream-status', `门户请求失败：${path}（${message}）`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async jsonOrThrow(res: FetchResponseLike, stage: string): Promise<Record<string, unknown>> {
    if (res.status < 200 || res.status >= 300) {
      throw new PortalAuthError('upstream-status', `门户 ${stage} 返回 ${res.status}`, res.status);
    }
    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      throw new PortalAuthError('bad-response', `门户 ${stage} 响应不是 JSON`, res.status);
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new PortalAuthError('bad-response', `门户 ${stage} 响应不是对象`, res.status);
    }
    return payload as Record<string, unknown>;
  }

  private toSession(
    payload: Record<string, unknown>,
    res: FetchResponseLike,
    stage: string,
  ): PortalSession {
    const accessToken = payload.token;
    if (typeof accessToken !== 'string' || accessToken === '') {
      throw new PortalAuthError('bad-response', `门户 ${stage} 未返回 token`, res.status);
    }
    const setCookie = res.headers.get('set-cookie');
    const refreshCookie = extractRefreshCookie(setCookie);
    const user =
      payload.user === undefined || payload.user === null
        ? null
        : safeParseUser(payload.user, stage, res.status);
    return { accessToken, refreshCookie, user };
  }
}

/** DI token（I18 装配用）。 */
export const PORTAL_AUTH_ADAPTER = 'PORTAL_AUTH_ADAPTER';

/**
 * 从环境变量构造。缺 baseUrl 或 jwtSecret 直接抛错——**不提供默认门户地址、不提供默认密钥**：
 * 默认地址会把测试流量打到错的集群，默认密钥等于门户任意签令牌都能过平台。
 */
export function portalAuthAdapterFromEnv(
  env: Record<string, string | undefined> = process.env,
  fetchImpl?: FetchLike,
  now?: () => number,
): PortalAuthAdapter {
  const baseUrl = (env[PORTAL_ENV_KEYS.baseUrl] ?? '').trim();
  const jwtSecret = env[PORTAL_ENV_KEYS.jwtSecret] ?? '';
  if (baseUrl === '') {
    throw new PortalAuthError('bad-config', `缺少 ${PORTAL_ENV_KEYS.baseUrl}`);
  }
  if (jwtSecret === '') {
    throw new PortalAuthError('bad-config', `缺少 ${PORTAL_ENV_KEYS.jwtSecret}（HS256 共享密钥，只从 Secret 注入）`);
  }
  const rawTimeout = env[PORTAL_ENV_KEYS.timeoutMs];
  const timeoutMs = rawTimeout === undefined || rawTimeout.trim() === '' ? undefined : Number(rawTimeout);
  return new PortalAuthAdapter({
    baseUrl,
    jwtSecret,
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
    ...(timeoutMs === undefined || !Number.isFinite(timeoutMs) ? {} : { timeoutMs }),
    ...(now === undefined ? {} : { now }),
  });
}

/** 默认 fetch：包一层，只暴露本适配器需要的最小形状。 */
const defaultFetch: FetchLike = async (url, init) => {
  const impl = (globalThis as unknown as { fetch?: (u: string, i: unknown) => Promise<FetchResponseLike> })
    .fetch;
  if (typeof impl !== 'function') {
    throw new PortalAuthError('bad-config', '运行环境没有 fetch 实现（Node <18？）');
  }
  return impl(url, init);
};

function parseJsonObject(segment: string, what: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(base64urlDecode(segment));
  } catch {
    throw new PortalAuthError('bad-token', `${what} 不是合法 JSON`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PortalAuthError('bad-token', `${what} 不是对象`);
  }
  return parsed as Record<string, unknown>;
}

/** 归一调用方传来的 cookie：允许只给值，也允许给整条 `refreshToken=...`。 */
function normalizeCookie(raw: string): string | null {
  const value = (raw ?? '').trim();
  if (value === '') return null;
  if (value.includes('=')) return value;
  return `${PORTAL_REFRESH_COOKIE}=${value}`;
}

/** 从 `Set-Cookie` 里挑出 refresh cookie（可能有多条，用逗号/分号分隔）。 */
function extractRefreshCookie(setCookie: string | null): string | null {
  if (setCookie === null || setCookie === '') return null;
  const segments = setCookie.split(/,(?=[^;]+=)/);
  for (const segment of segments) {
    const first = segment.trim().split(';')[0]?.trim() ?? '';
    if (first.startsWith(`${PORTAL_REFRESH_COOKIE}=`)) return first;
  }
  return null;
}

function parseUser(payload: unknown): PortalUser {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new PortalAuthError('bad-response', '`/api/user` 响应不是对象');
  }
  const row = payload as Record<string, unknown>;
  const id = row.id;
  const username = row.username;
  if (typeof id !== 'string' || id === '') {
    throw new PortalAuthError('bad-response', '`/api/user` 缺 id');
  }
  if (typeof username !== 'string' || username === '') {
    throw new PortalAuthError('bad-response', '`/api/user` 缺 username');
  }
  return {
    id,
    username,
    email: typeof row.email === 'string' ? row.email : '',
    provider: typeof row.provider === 'string' ? row.provider : '',
  };
}

function safeParseUser(payload: unknown, stage: string, status: number): PortalUser {
  try {
    return parseUser(payload);
  } catch {
    throw new PortalAuthError('bad-response', `门户 ${stage} 的 user 体不合法`, status);
  }
}
