/**
 * B29-I11 · 平台自签令牌服务（ES256 + kid，三档 TTL）。
 *
 * 口径（v2 §4.1 / 评审 §2 / 契约 v1.1.0 §2.2）：
 *   - 只签「平台自己发的令牌」，不引入第三方 IdP；用户令牌由 I14 用门户 JWT 换发，本服务负责签。
 *   - 签名算法只用 Node 内置 `crypto`（ES256 = P-256 + SHA-256），**不引 jsonwebtoken / jose**：
 *     ARM64 离线包里少一个原生/大依赖就是少一个坑。
 *   - **私钥只从 Secret 引用读**：构造时必须由调用方把 `DSH__IDENTITY__ES256_PRIVATEKEY`
 *     （k8s `secretKeyRef` 注入）传进来；缺失即抛错、**不落任何开发默认密钥**，宁可不启动也不签发
 *     弱密钥令牌。
 *   - **三档 TTL**（契约 v1.1.0）：user 1h（3600s）、service 30min（1800s）、agent 2h（7200s）。
 *     不开放任意 ttl 入参，避免调用方各写一个数字把「三档」写成 N 档。
 *   - **主体类型 claim 用 `act` 不用 `typ`**：JOSE 头里 `typ:"JWT"` 已占用这个名字，载荷再放一个
 *     `typ` 表示主体类型，验签实现与排障会永久歧义。契约 v1.1.0 已向实现让步（`typ` → `act`）。
 *   - **`scope` / `roles` 是可选 claim，原样透传、不做任何推导**：`scope` 不按 `act` 自动补默认值
 *     ——策略藏在签发方等于没有策略。标了 `scope` 要求的端点，令牌无 `scope` 一律 403
 *     `FORBIDDEN_POLICY`（由守卫判，本文件只提供 `tokenHasScope`）。
 *   - 令牌带 `epoch`（吊销代数，来自 `revocation_epoch`）。验签只做密码学校验与时间窗校验；
 *     「epoch 是否已过期」由 I12（30s 缓存）判定，本服务不查库、不持连接。
 *
 * 边界：本文件只做「签发 + 验签 + claims 校验」，不含 HTTP 端点、不含模块装配（I18 的
 * `identity.module.ts`）、不含吊销查询（I12）。未接线前是纯库，不改变任何现有运行行为。
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { generateUlid } from '@dsh/shared';

/**
 * 三档 TTL（秒）：user 1h / service 30min / agent 2h（契约 v1.1.0 §2.2）。
 * 改这三档必须同时改本常量、回执口径与契约。
 */
export const TOKEN_TTL_SECONDS = {
  user: 3600,
  service: 1800,
  agent: 7200,
} as const;

export type TokenTier = keyof typeof TOKEN_TTL_SECONDS;

/** 主体类型（决定 TTL 档位）。`user` 档是 I11-扩 加的，I14 换发用户令牌要靠它。 */
export const TOKEN_ACTOR_TYPES = ['user', 'service', 'agent'] as const;
export type TokenActorType = (typeof TOKEN_ACTOR_TYPES)[number];

/** 可选 claim 列表的上限：防止调用方把令牌撑成几 KB（令牌总长还有 8192 字符硬闸）。 */
export const MAX_CLAIM_LIST_ITEMS = 64;
export const MAX_CLAIM_ITEM_LENGTH = 128;

export function isTokenTier(value: unknown): value is TokenTier {
  return typeof value === 'string' && (TOKEN_ACTOR_TYPES as readonly string[]).includes(value);
}

export function isTokenActorType(value: unknown): value is TokenActorType {
  return typeof value === 'string' && (TOKEN_ACTOR_TYPES as readonly string[]).includes(value);
}

/** 允许的签名算法白名单：只有 ES256。`none`/`HS*`/`RS*` 一律拒（防算法混淆）。 */
export const ALLOWED_ALGS = ['ES256'] as const;

/** 允许的时钟偏差（秒）：仅给 iat 未来值用，exp 不给宽限（过期就是过期）。 */
export const CLOCK_SKEW_SECONDS = 60;

/** 令牌最大长度（字符）：超长直接拒，防用巨大 token 打日志/内存。 */
const MAX_TOKEN_LENGTH = 8192;

export const DEFAULT_ISSUER = 'dsh';
export const JWT_TYP = 'JWT';

/** 签好的令牌 + 便于调用方回显的元信息（不重复返回私钥相关内容）。 */
export interface IssuedToken {
  token: string;
  tokenId: string;
  tier: TokenTier;
  expiresAt: string;
  /** 签发时刻携带的吊销代数。 */
  epoch: number;
}

export interface TokenIssueInput {
  /** 主体 id：用户 uid、agent_id（`agt_…`）或 service 主体 id。 */
  subject: string;
  orgId: string;
  actorType: TokenActorType;
  /** 吊销代数；缺省 0（无吊销记录），小于 0 或非整数抛错。 */
  epoch?: number;
  /**
   * 可选授权范围。**原样透传、绝不按 `act` 推导默认值**（契约 v1.1.0 §2.2）：
   * 缺省 → 载荷里不出现 `scope` 键，验签侧看到空数组即「该令牌没有范围」→ 守卫 403。
   */
  scope?: string[];
  /** 可选角色。只作上下文透传，**不参与鉴权判定**。 */
  roles?: string[];
}

/** 验签通过后的 claims（已校验，不等于已授权——授权由上层守卫判定）。 */
export interface VerifiedToken {
  tokenId: string;
  issuer: string;
  subject: string;
  orgId: string;
  actorType: TokenActorType;
  epoch: number;
  issuedAt: number;
  expiresAt: number;
  /** 令牌声明的范围；**空数组 = 载荷里没有 `scope`**（不是"有但为空"——签发侧拒空数组）。 */
  scope: string[];
  /** 令牌声明的角色；只透传，不参与鉴权。 */
  roles: string[];
  /** 令牌字符串的摘要（日志里只留这个，不留原文）。 */
  fingerprint: string;
}

export type TokenErrorCode =
  | 'malformed'
  | 'too-long'
  | 'bad-alg'
  | 'bad-typ'
  | 'unknown-kid'
  | 'bad-signature'
  | 'expired'
  | 'not-yet-valid'
  | 'bad-claims';

export class TokenError extends Error {
  constructor(
    readonly code: TokenErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TokenError';
  }
}

export interface TokenServiceOptions {
  /** PEM 私钥（P-256），只能来自 Secret 引用。 */
  privateKeyPem: string;
  /** PEM 公钥；省略时由私钥导出（同一进程内签+验的场景）。 */
  publicKeyPem?: string;
  /** kid：轮换密钥时新旧并存，验签按 kid 选公钥。 */
  kid: string;
  issuer?: string;
  /** 时钟注入点（测试用）。 */
  now?: () => number;
}

const b64url = (input: Buffer | string): string =>
  Buffer.from(input).toString('base64url');

/** 取 sha256 前 16 个 hex 字符作指纹：足够区分，不可逆推令牌。 */
const fingerprintOf = (token: string): string =>
  createHash('sha256').update(token).digest('hex').slice(0, 16);

function parseJsonObject(segment: string, what: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    throw new TokenError('malformed', `${what} 不是合法 JSON`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TokenError('malformed', `${what} 不是对象`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * 签发侧校验可选 claim 列表：`undefined` → 不写进载荷；其余必须是「非空数组 + 每项非空字符串」。
 * **不做 trim、不去重、不排序**：原样透传，签发方给什么就是什么。
 */
function normalizeClaimList(value: unknown, field: 'scope' | 'roles'): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new TokenError('bad-claims', `${field} 必须是字符串数组`);
  }
  if (value.length === 0) {
    throw new TokenError('bad-claims', `${field} 不许为空数组（不要范围就别传，别传空）`);
  }
  if (value.length > MAX_CLAIM_LIST_ITEMS) {
    throw new TokenError('bad-claims', `${field} 最多 ${String(MAX_CLAIM_LIST_ITEMS)} 项`);
  }
  for (const item of value) {
    if (typeof item !== 'string' || item === '') {
      throw new TokenError('bad-claims', `${field} 含非字符串或空项`);
    }
    if (item.length > MAX_CLAIM_ITEM_LENGTH) {
      throw new TokenError('bad-claims', `${field} 单项最多 ${String(MAX_CLAIM_ITEM_LENGTH)} 字符`);
    }
  }
  return [...(value as string[])];
}

/** 验签侧校验可选 claim 列表：缺省 → `[]`；给了就必须是合法字符串数组。 */
function readClaimList(value: unknown, field: 'scope' | 'roles'): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length === 0) {
    throw new TokenError('bad-claims', `${field} 非法`);
  }
  for (const item of value) {
    if (typeof item !== 'string' || item === '') {
      throw new TokenError('bad-claims', `${field} 含非字符串或空项`);
    }
  }
  return [...(value as string[])];
}

/**
 * 平台自签令牌服务。
 *
 * 用法（I15/I17 接线时）：构造一次、进程内复用；`issue` 只在 `/v1/auth/token` 用，
 * `verify` 在守卫里每条请求用。验签是纯 CPU 操作（P-256 verify ≈0.1ms），不查库。
 */
export class TokenService {
  private readonly privateKey: KeyObject;
  private readonly publicKey: KeyObject;
  readonly kid: string;
  readonly issuer: string;
  private readonly now: () => number;

  constructor(options: TokenServiceOptions) {
    const kid = options.kid?.trim();
    if (kid === undefined || kid === '') {
      throw new Error('TokenService 初始化失败：kid 不能为空（轮换密钥必须能按 kid 选公钥）');
    }
    const privateKeyPem = normalizePem(options.privateKeyPem);
    if (privateKeyPem === '') {
      throw new Error(
        'TokenService 初始化失败：私钥缺失。私钥只从 Secret 引用读（DSH__IDENTITY__ES256_PRIVATEKEY），拒绝使用任何默认/开发密钥',
      );
    }
    this.privateKey = parsePrivateKey(privateKeyPem);
    const publicKeyPem = normalizePem(options.publicKeyPem ?? '');
    this.publicKey =
      publicKeyPem === '' ? createPublicKey(this.privateKey) : parsePublicKey(publicKeyPem);
    this.kid = kid;
    this.issuer = options.issuer ?? DEFAULT_ISSUER;
    this.now = options.now ?? Date.now;
  }

  /** 签发：档位由 actorType 决定（user 1h / service 30min / agent 2h），不接受任意 ttl。 */
  issue(input: TokenIssueInput): IssuedToken {
    if (!isTokenActorType(input.actorType)) {
      throw new TokenError('bad-claims', `actorType 非法：${String(input.actorType)}`);
    }
    if (typeof input.subject !== 'string' || input.subject === '') {
      throw new TokenError('bad-claims', 'subject 不能为空');
    }
    if (typeof input.orgId !== 'string' || input.orgId === '') {
      throw new TokenError('bad-claims', 'orgId 不能为空');
    }
    const epoch = input.epoch ?? 0;
    if (!Number.isInteger(epoch) || epoch < 0) {
      throw new TokenError('bad-claims', `epoch 非法：${String(input.epoch)}`);
    }
    const scope = normalizeClaimList(input.scope, 'scope');
    const roles = normalizeClaimList(input.roles, 'roles');

    const tier: TokenTier = input.actorType;
    const ttl = TOKEN_TTL_SECONDS[tier];
    const issuedAt = Math.floor(this.now() / 1000);
    const expiresAt = issuedAt + ttl;
    const tokenId = `tok_${generateUlid()}`;

    const header = { alg: ALLOWED_ALGS[0], typ: JWT_TYP, kid: this.kid };
    const payload = {
      iss: this.issuer,
      sub: input.subject,
      org: input.orgId,
      act: input.actorType,
      epoch,
      iat: issuedAt,
      exp: expiresAt,
      jti: tokenId,
      // 可选 claim：调用方没给就一个字都不写（不写 null、不写空数组），
      // 让"没声明范围"在载荷层面可辨认。
      ...(scope === undefined ? {} : { scope }),
      ...(roles === undefined ? {} : { roles }),
    };
    const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    // ES256 的 JWS 签名是 raw r||s（64 字节），不是 DER —— 必须显式 ieee-p1363，否则验签方解不出。
    const signature = sign('sha256', Buffer.from(signingInput), {
      key: this.privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    return {
      token: `${signingInput}.${b64url(signature)}`,
      tokenId,
      tier,
      expiresAt: new Date(expiresAt * 1000).toISOString(),
      epoch,
    };
  }

  /**
   * 验签 + claims 校验。失败一律抛 `TokenError`（带 code），调用方据此回 401/403；
   * **成功只代表密码学成立与未过期**，不代表该主体当前有权访问目标资源（那是守卫的事）。
   */
  verify(token: string): VerifiedToken {
    if (typeof token !== 'string' || token === '') {
      throw new TokenError('malformed', '令牌为空');
    }
    if (token.length > MAX_TOKEN_LENGTH) {
      throw new TokenError('too-long', `令牌超长（${token.length} > ${MAX_TOKEN_LENGTH}）`);
    }
    const parts = token.split('.');
    if (parts.length !== 3) throw new TokenError('malformed', '令牌不是三段式 JWS');
    const [headerSegment, payloadSegment, signatureSegment] = parts as [string, string, string];
    if (headerSegment === '' || payloadSegment === '' || signatureSegment === '') {
      throw new TokenError('malformed', '令牌存在空段');
    }

    const header = parseJsonObject(headerSegment, 'header');
    // 先看 alg：不允许 none / HS / RS，也不允许 header 里自带 jwk 之类的东西被采信。
    if (header.alg !== ALLOWED_ALGS[0]) {
      throw new TokenError('bad-alg', `算法不允许：${String(header.alg)}`);
    }
    if (header.typ !== JWT_TYP) {
      throw new TokenError('bad-typ', `typ 不是 JWT：${String(header.typ)}`);
    }
    if (header.kid !== this.kid) {
      throw new TokenError('unknown-kid', `kid 不匹配：${String(header.kid)}`);
    }

    const signingInput = `${headerSegment}.${payloadSegment}`;
    let ok = false;
    try {
      ok = verify(
        'sha256',
        Buffer.from(signingInput),
        { key: this.publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(signatureSegment, 'base64url'),
      );
    } catch {
      ok = false;
    }
    if (!ok) throw new TokenError('bad-signature', '签名校验失败');

    const payload = parseJsonObject(payloadSegment, 'payload');
    if (payload.iss !== this.issuer) {
      throw new TokenError('bad-claims', `iss 不匹配：${String(payload.iss)}`);
    }
    const actorType = payload.act;
    if (!isTokenActorType(actorType)) {
      throw new TokenError('bad-claims', `act 非法：${String(actorType)}`);
    }
    const subject = payload.sub;
    const orgId = payload.org;
    const tokenId = payload.jti;
    const epoch = payload.epoch;
    const issuedAt = payload.iat;
    const expiresAt = payload.exp;
    if (typeof subject !== 'string' || subject === '') {
      throw new TokenError('bad-claims', 'sub 非法');
    }
    if (typeof orgId !== 'string' || orgId === '') {
      throw new TokenError('bad-claims', 'org 非法');
    }
    if (typeof tokenId !== 'string' || tokenId === '') {
      throw new TokenError('bad-claims', 'jti 非法');
    }
    if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 0) {
      throw new TokenError('bad-claims', 'epoch 非法');
    }
    if (typeof issuedAt !== 'number' || typeof expiresAt !== 'number') {
      throw new TokenError('bad-claims', 'iat/exp 非法');
    }
    if (expiresAt <= issuedAt) {
      throw new TokenError('bad-claims', `exp 不大于 iat（${issuedAt} → ${expiresAt}）`);
    }

    const nowSeconds = Math.floor(this.now() / 1000);
    if (nowSeconds >= expiresAt) {
      throw new TokenError('expired', `令牌已过期（exp=${expiresAt}, now=${nowSeconds}）`);
    }
    if (issuedAt > nowSeconds + CLOCK_SKEW_SECONDS) {
      throw new TokenError('not-yet-valid', `iat 在未来（iat=${issuedAt}, now=${nowSeconds}）`);
    }

    const scope = readClaimList(payload.scope, 'scope');
    const roles = readClaimList(payload.roles, 'roles');

    return {
      tokenId,
      issuer: this.issuer,
      subject,
      orgId,
      actorType,
      epoch,
      issuedAt,
      expiresAt,
      scope,
      roles,
      fingerprint: fingerprintOf(token),
    };
  }
}

/**
 * 守卫用的范围判定：**只看 `scope`，不看 `roles`**（契约 v1.1.0：`roles` 不参与鉴权）。
 * 令牌没 `scope` → 必然 false，调用方据此回 403 `FORBIDDEN_POLICY`。
 */
export function tokenHasScope(token: Pick<VerifiedToken, 'scope'>, required: string): boolean {
  if (required === '') return false;
  return token.scope.includes(required) || token.scope.includes('*');
}

/** DI 注入 token（I18 装配时用 `useFactory` 提供，本文件不建模块）。 */
export const TOKEN_SERVICE = 'TOKEN_SERVICE';

/** fromEnv 读取的变量名（k8s 侧由 secretKeyRef 注入，见 deploy/platform-core/04-platform-core.yaml）。 */
export const TOKEN_ENV_KEYS = {
  privateKey: 'DSH__IDENTITY__ES256_PRIVATEKEY',
  publicKey: 'DSH__IDENTITY__ES256_PUBLICKEY',
  kid: 'DSH__IDENTITY__ES256_KID',
  issuer: 'DSH__IDENTITY__ISSUER',
} as const;

/**
 * 从环境变量构造（唯一允许的构造来源）。缺私钥或 kid 直接抛错 → 进程启动失败，
 * 而不是签出一批用弱密钥/缺 kid 的令牌。
 */
export function tokenServiceFromEnv(
  env: Record<string, string | undefined> = process.env,
  now?: () => number,
): TokenService {
  const privateKeyPem = env[TOKEN_ENV_KEYS.privateKey] ?? '';
  const kid = (env[TOKEN_ENV_KEYS.kid] ?? '').trim();
  if (privateKeyPem.trim() === '') {
    throw new Error(
      `缺少 ${TOKEN_ENV_KEYS.privateKey}：私钥只从 Secret 引用读，未注入即拒绝启动（fail-closed）`,
    );
  }
  if (kid === '') {
    throw new Error(`缺少 ${TOKEN_ENV_KEYS.kid}：轮换密钥必须能按 kid 选公钥（fail-closed）`);
  }
  const issuer = (env[TOKEN_ENV_KEYS.issuer] ?? '').trim();
  return new TokenService({
    privateKeyPem,
    publicKeyPem: env[TOKEN_ENV_KEYS.publicKey] ?? '',
    kid,
    ...(issuer === '' ? {} : { issuer }),
    ...(now === undefined ? {} : { now }),
  });
}

/** k8s Secret 通过 CLI/单行注入时会把换行写成字面 `\n`，这里统一还原。 */
function normalizePem(pem: string): string {
  return pem.replace(/\\n/g, '\n').trim();
}

function parsePrivateKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem, format: 'pem' });
  } catch (error) {
    throw new Error(`TokenService 初始化失败：私钥不是合法 PEM（${(error as Error).message}）`);
  }
  if (key.asymmetricKeyType !== 'ec') {
    throw new Error(`TokenService 初始化失败：私钥必须是 EC（P-256），实际 ${String(key.asymmetricKeyType)}`);
  }
  const curve = key.asymmetricKeyDetails?.namedCurve;
  if (curve !== undefined && curve !== 'prime256v1' && curve !== 'P-256') {
    throw new Error(`TokenService 初始化失败：曲线必须是 P-256，实际 ${curve}`);
  }
  return key;
}

function parsePublicKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPublicKey({ key: pem, format: 'pem' });
  } catch (error) {
    throw new Error(`TokenService 初始化失败：公钥不是合法 PEM（${(error as Error).message}）`);
  }
  if (key.asymmetricKeyType !== 'ec') {
    throw new Error(`TokenService 初始化失败：公钥必须是 EC（P-256），实际 ${String(key.asymmetricKeyType)}`);
  }
  return key;
}

/**
 * 生成一对 P-256 PEM 密钥——**只给测试与本地自签用**，生产密钥必须由 Secret 注入。
 * 放在本文件是为了让 I15/I17 的测试不必各自复制密钥生成代码。
 */
export function generateEs256KeyPair(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return { privateKeyPem: privateKey, publicKeyPem: publicKey };
}
