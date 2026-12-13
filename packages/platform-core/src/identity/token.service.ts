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
 *   - **四档 TTL**（契约 v1.2.0）：user 1h（3600s）、service 30min（1800s）、agent 2h（7200s）、
 *     **serviceLong 30 天（2592000s）**。不开放任意 ttl 入参，避免调用方各写一个数字把「四档」写成 N 档。
 *   - **`serviceLong` 与 `act` 解耦（B37-I08）**：长效档的载荷 `act` 仍是 `'service'`（契约 §2.2
 *     `act ∈ {user, service, agent}` 不变），长效只体现为 **TTL** 与可选 claim `ttlClass:'long'`。
 *     `ttlClass` 是**闭集**（只认 `'long'`）：其它值 ⇒ `bad-claims`，非 `act=service` 传它 ⇒ 同样
 *     `bad-claims`（**不静默忽略**——静默忽略会让调用方以为拿到的是 30 天令牌）。
 *     `ttlClass` 只用于审计/可观测，**绝不参与鉴权**（守卫只看 `scope` / `act` / `epoch`）。
 *   - **谁能签长效档是调用方的事**：本服务只负责「给 `ttlClass:'long'` 就按 2592000s 签」，
 *     「只有内部管理面能提这个要求」由 HTTP 层用管理端凭据做 fail-closed 闸（`service-auth.controller.ts`）。
 *     长效令牌同样带 `epoch`，`revocation_epoch` 变更即失效——不新开一套吊销语义。
 *   - **主体类型 claim 用 `act` 不用 `typ`**：JOSE 头里 `typ:"JWT"` 已占用这个名字，载荷再放一个
 *     `typ` 表示主体类型，验签实现与排障会永久歧义。契约 v1.1.0 已向实现让步（`typ` → `act`）。
 *   - **`scope` / `roles` 是可选 claim，原样透传、不做任何推导**：`scope` 不按 `act` 自动补默认值
 *     ——策略藏在签发方等于没有策略。标了 `scope` 要求的端点，令牌无 `scope` 一律 403
 *     `FORBIDDEN_POLICY`（由守卫判，本文件只提供 `tokenHasScope`）。
 *   - **OBO 委托主体是扁平 claim `act.sub`（B35-I04）**：`act` 仍是主体类型字符串
 *     （契约 v1.1.0 §2.2 `act ∈ {user, service, agent}` 不变），被代办的用户 uid 另放
 *     `"act.sub"`。**不把 `act` 改成 `{type, sub}` 对象**：那会改 `act` 的类型语义，并且混部期
 *     间旧验签方会把新令牌判成 `bad-claims`——本条的前后兼容是硬要求，不是可选项。
 *     `act.sub` 只在 `act=agent` 时允许（OBO = Agent 代用户），且**不参与 `scope`/`roles` 推导**。
 *     旧令牌没有 `act.sub` → `delegatedSubject` 为 `undefined`，其余行为逐字不变。
 *     `act.sub` 只做形状校验（非空、无空白、长度上限），**不查 uid 是否存在**（本服务不查库）。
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
 * 四档 TTL（秒）：user 1h / service 30min / agent 2h / **serviceLong 30 天**（契约 v1.2.0 §2.2）。
 * 改这四档必须同时改本常量、回执口径与契约。
 *
 * `serviceLong`（B37-I08）不是新 `act`：载荷 `act` 仍是 `'service'`，只有 TTL 与 `ttlClass` 不同。
 * 30 天是「四库注入插件（I03b）调 `GET /v1/fourlib/context`」用的运维凭据寿命，
 * 到期前 7 天告警 + 吊销代数（`revocation_epoch`）兜住 30 天不回头的风险（§25.3）。
 */
export const TOKEN_TTL_SECONDS = {
  user: 3600,
  service: 1800,
  agent: 7200,
  serviceLong: 2592000,
} as const;

export type TokenTier = keyof typeof TOKEN_TTL_SECONDS;

/**
 * 档位闭集（运行时判定用）。与 `TOKEN_TTL_SECONDS` 的键**必须一致**，漂移由
 * `token.service.test.ts` 的「闭集与 TTL 表同键」用例挡住。
 */
export const TOKEN_TIERS: readonly TokenTier[] = ['user', 'service', 'agent', 'serviceLong'];

/** 主体类型（决定 TTL 档位）。`user` 档是 I11-扩 加的，I14 换发用户令牌要靠它。 */
export const TOKEN_ACTOR_TYPES = ['user', 'service', 'agent'] as const;
export type TokenActorType = (typeof TOKEN_ACTOR_TYPES)[number];

/**
 * 长效档标记 claim 的键名（B37-I08）。**载荷里叫 `ttlClass`，取值闭集只有 `'long'`**。
 * 老令牌没有这个键 ⇒ 与改动前逐字一致（验签侧读出 `undefined`）。
 */
export const TTL_CLASS_CLAIM = 'ttlClass';

/** `ttlClass` 闭集：**只认 `'long'` 一个字面量**。加第二个值＝改契约，不许在这儿偷偷放开。 */
export const TOKEN_TTL_CLASSES = ['long'] as const;
export type TokenTtlClass = (typeof TOKEN_TTL_CLASSES)[number];

/** 可选 claim 列表的上限：防止调用方把令牌撑成几 KB（令牌总长还有 8192 字符硬闸）。 */
export const MAX_CLAIM_LIST_ITEMS = 64;
export const MAX_CLAIM_ITEM_LENGTH = 128;

/**
 * OBO 委托主体的 claim 键（B35-I04）。**字段名固定为 `act.sub`，不得改名**（OAuth2 惯例的
 * `act.sub`），实现上是扁平键：`act` 本身仍是主体类型字符串，成不了对象的父节点。
 */
export const ACT_SUB_CLAIM = 'act.sub';

/** `act.sub` 长度上限：与 claim 单项上限同口径，防止令牌被撑大。 */
export const MAX_DELEGATED_SUBJECT_LENGTH = MAX_CLAIM_ITEM_LENGTH;

/** `act.sub` 的形状：可见 ASCII、不含空白（uid/agent_id 都是单段标识，不允许夹空格或换行）。 */
const DELEGATED_SUBJECT_PATTERN = /^[\x21-\x7E]+$/;

export function isTokenTier(value: unknown): value is TokenTier {
  return typeof value === 'string' && TOKEN_TIERS.includes(value as TokenTier);
}

export function isTokenActorType(value: unknown): value is TokenActorType {
  return typeof value === 'string' && (TOKEN_ACTOR_TYPES as readonly string[]).includes(value);
}

/** `ttlClass` 闭集判定：其它任何值（`'short'` / 空串 / 非字符串）都不认。 */
export function isTokenTtlClass(value: unknown): value is TokenTtlClass {
  return typeof value === 'string' && (TOKEN_TTL_CLASSES as readonly string[]).includes(value);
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
  /**
   * OBO 委托主体：Agent 代办的**被代办用户 uid**（B35-I04），落成载荷里的 `"act.sub"`。
   * - 只在 `actorType = 'agent'` 时允许，其余档位传了即抛 `bad-claims`（OBO 是 Agent 代用户）；
   * - 缺省 → 载荷里不出现 `act.sub` 键（与 B35-I04 之前逐字一致）；
   * - **不参与 `scope`/`roles` 推导**：`scope` 仍必须显式给（契约 v1.1.0 §2.2）。
   */
  delegatedSubject?: string;
  /**
   * 长效档标记（B37-I08）。**闭集：只接受 `'long'`**，且只在 `actorType='service'` 时允许。
   * - 缺省 → 载荷里不出现 `ttlClass` 键、TTL 仍按 `actorType` 那一档（service 1800s），**与改动前逐字一致**；
   * - `'long'` → 档位记为 `serviceLong`（TTL 2592000s），载荷 `act` 仍是 `'service'`，另加 `ttlClass:'long'`；
   * - 其它值 / 非 service 档传它 → `TokenError('bad-claims')`（**不静默忽略**）。
   *
   * `ttlClass` **不参与鉴权**，只是审计/可观测标记；「谁能提这个要求」是 HTTP 层的管理端凭据闸。
   */
  ttlClass?: TokenTtlClass;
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
  /**
   * OBO 委托主体（被代办用户 uid，来自 `act.sub`）。**非 OBO 令牌/旧令牌为 `undefined`**，
   * 调用方不得据此推断授权——它只说明「Agent 声称代表谁」，不证明用户同意。
   */
  delegatedSubject?: string;
  /**
   * 长效档标记（来自载荷 `ttlClass`，B37-I08）。**旧令牌 / service 普通档为 `undefined`**。
   *
   * **不许拿它做鉴权**：它不是权限，只说明「这枚令牌是长寿命的」——守卫若按它放行或拒绝，
   * 就等于凭空长出第二套权限体系（`scope` / `act` / `epoch` 之外的第二真相）。审计与
   * 到期前告警（`fourlib-context-token-expiring`，阈值见 `fourlib-context.controller.ts`）才用它。
   *
   * ⚠️ **到期前 7 天告警目前只是口径，没有实现**：全仓只有阈值常量与本注释，没有 cron/巡检消费
   * `fourlib-context-token-expiring`，签发侧也没有 audit 端口 ⇒ `ttlClass` 当前**零消费方**。
   * 7 天告警口径已定义，实现未落地，见 B37-debt-09（由 I07 承接）。在此之前，30 天凭据的实际
   * 护栏只有 epoch 吊销 + `fourlib.context.unauthorized` 401 审计。
   */
  ttlClass?: TokenTtlClass;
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
 * `act.sub` 的形状校验（签发/验签共用）：非空字符串、可见 ASCII 且无空白、长度不超上限。
 * **不做 trim、不查库**：uid 是否存在、是否与 agent/org 匹配是上层（OBO 签发端点 + 会话绑定）
 * 的事，令牌服务只保证 claim 形状合法且不可夹带控制字符。
 */
function assertDelegatedSubjectShape(value: unknown): string {
  if (typeof value !== 'string' || value === '') {
    throw new TokenError('bad-claims', `${ACT_SUB_CLAIM} 必须是非空字符串`);
  }
  if (value.length > MAX_DELEGATED_SUBJECT_LENGTH) {
    throw new TokenError(
      'bad-claims',
      `${ACT_SUB_CLAIM} 最多 ${String(MAX_DELEGATED_SUBJECT_LENGTH)} 字符`,
    );
  }
  if (!DELEGATED_SUBJECT_PATTERN.test(value)) {
    throw new TokenError('bad-claims', `${ACT_SUB_CLAIM} 含空白或非 ASCII 可见字符`);
  }
  return value;
}

/**
 * 签发/验签共用：`act.sub` 缺省 → `undefined`（载荷不写、旧令牌照常验）；
 * 给了就必须是合法形状，且 `actorType` 必须是 `agent`（OBO 只发生在 Agent 档）。
 */
function resolveDelegatedSubject(
  value: unknown,
  actorType: TokenActorType,
): string | undefined {
  if (value === undefined) return undefined;
  if (actorType !== 'agent') {
    throw new TokenError('bad-claims', `${ACT_SUB_CLAIM} 只允许 agent 档令牌（OBO = Agent 代用户）`);
  }
  return assertDelegatedSubjectShape(value);
}

/**
 * 签发/验签共用：`ttlClass` 缺省 → `undefined`（载荷不写、老令牌照常验）；
 * 给了就必须落在闭集里，且 `actorType` 必须是 `service`（长效是服务档的运维寿命，不是用户/Agent 的）。
 *
 * **不做「非法值降级成普通档」**：静默忽略等于让调用方以为拿到了 30 天令牌，到期照样静默失效
 * ——那正是本条要消灭的失败模式（B37 背景：401 累积而插件静默降级注入空）。
 */
function resolveTtlClass(value: unknown, actorType: TokenActorType): TokenTtlClass | undefined {
  if (value === undefined) return undefined;
  if (!isTokenTtlClass(value)) {
    throw new TokenError(
      'bad-claims',
      `${TTL_CLASS_CLAIM} 只接受 ${TOKEN_TTL_CLASSES.map((c) => `'${c}'`).join(' / ')}（闭集），实际 ${JSON.stringify(value)}`,
    );
  }
  if (actorType !== 'service') {
    throw new TokenError(
      'bad-claims',
      `${TTL_CLASS_CLAIM} 只允许 act='service' 的令牌（长效是服务档的寿命），实际 act='${actorType}'`,
    );
  }
  return value;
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

  /**
   * 签发：档位由 `actorType` 决定（user 1h / service 30min / agent 2h），传 `ttlClass:'long'`
   * 且 `actorType='service'` 时走 **`serviceLong` 30 天**——`act` 不变、只变 TTL 与 `ttlClass`。
   * 不接受任意 ttl。
   */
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
    const delegatedSubject = resolveDelegatedSubject(input.delegatedSubject, input.actorType);
    // B37-I08：**档位与 `act` 解耦**。原先 `tier = actorType`（两者同一个值），加档后 `act` 仍写
    // `'service'`，只有 `tier`（⇒ TTL）与 `ttlClass` 变化；不传 ttlClass 时 tier 逐字等于 actorType。
    const ttlClass = resolveTtlClass(input.ttlClass, input.actorType);

    const tier: TokenTier = ttlClass === 'long' ? 'serviceLong' : input.actorType;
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
      // B37-I08：长效档标记。**不传就一个字都不写**（老令牌载荷键集合逐字不变，判据 2）。
      ...(ttlClass === undefined ? {} : { [TTL_CLASS_CLAIM]: ttlClass }),
      // OBO（B35-I04）：`act` 仍是主体类型字符串，被代办 uid 走扁平 `"act.sub"`；
      // 没有委托就一个字都不写，保证无 act.sub 时与改动前逐字一致。
      ...(delegatedSubject === undefined ? {} : { [ACT_SUB_CLAIM]: delegatedSubject }),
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
    // OBO 委托主体：旧令牌没有 `act.sub` → undefined，验签照常通过（前后兼容的落点）。
    // 与 act 一样属 claims 校验，放在时间窗校验之前，免得坏 claim 被 expired/not-yet-valid 掩盖。
    const delegatedSubject = resolveDelegatedSubject(payload[ACT_SUB_CLAIM], actorType);
    // B37-I08：老令牌没有 `ttlClass` → undefined，其余解析逐字不变；有就必须在闭集里且 act=service。
    const ttlClass = resolveTtlClass(payload[TTL_CLASS_CLAIM], actorType);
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
      ...(delegatedSubject === undefined ? {} : { delegatedSubject }),
      ...(ttlClass === undefined ? {} : { ttlClass }),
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
