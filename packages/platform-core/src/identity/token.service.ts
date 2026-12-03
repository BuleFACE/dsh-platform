/**
 * B29-I11 · 平台自签令牌服务（ES256 + kid，两档 TTL）。
 *
 * 口径（v2 §4.1 / 评审 §2）：
 *   - 只签「平台自己发的令牌」，不引入第三方 IdP；用户令牌由 LibreChat 侧换取，本服务签的是
 *     agent / service 主体令牌（`POST /v1/auth/token`，I15 端点建在本服务之上）。
 *   - 签名算法只用 Node 内置 `crypto`（ES256 = P-256 + SHA-256），**不引 jsonwebtoken / jose**：
 *     ARM64 离线包里少一个原生/大依赖就是少一个坑。
 *   - **私钥只从 Secret 引用读**：构造时必须由调用方把 `DSH__IDENTITY__ES256_PRIVATEKEY`
 *     （k8s `secretKeyRef` 注入）传进来；缺失即抛错、**不落任何开发默认密钥**，宁可不启动也不签发
 *     弱密钥令牌。
 *   - 两档 TTL：agent 令牌 12h（43200s）、service 令牌 5min（300s）。不开放任意 ttl 入参，
 *     避免调用方各写一个数字把「两档」写成 N 档。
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

/** 两档 TTL（秒）：agent 12h / service 5min。改这两档必须同时改本常量与回执口径。 */
export const TOKEN_TTL_SECONDS = {
  agent: 43200,
  service: 300,
} as const;

export type TokenTier = keyof typeof TOKEN_TTL_SECONDS;

/** 主体类型（决定 TTL 档位）。 */
export const TOKEN_ACTOR_TYPES = ['agent', 'service'] as const;
export type TokenActorType = (typeof TOKEN_ACTOR_TYPES)[number];

export function isTokenTier(value: unknown): value is TokenTier {
  return value === 'agent' || value === 'service';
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
  /** 主体 id：agent_id（`agt_…`）或 service 主体 id。 */
  subject: string;
  orgId: string;
  actorType: TokenActorType;
  /** 吊销代数；缺省 0（无吊销记录），小于 0 或非整数抛错。 */
  epoch?: number;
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

  /** 签发：tier 由 actorType 决定（agent 12h / service 5min），不接受任意 ttl。 */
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

    return {
      tokenId,
      issuer: this.issuer,
      subject,
      orgId,
      actorType,
      epoch,
      issuedAt,
      expiresAt,
      fingerprint: fingerprintOf(token),
    };
  }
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
