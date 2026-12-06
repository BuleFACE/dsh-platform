/**
 * B29-I17 · facade 守卫：`AUTH_MODE = legacy | shadow | enforce`（契约 §2.1 铁律 3、§3.1-C3）。
 *
 * 三档语义按契约写死，**不许出现第四种组合**：
 *
 * | 档 | 判定 | 放行依据 | 副作用 |
 * |---|---|---|---|
 * | `legacy` | 只看 `facade.apiKey` | apiKey 对上才放行 | 无（与 I-11 现状逐位一致） |
 * | `shadow` | apiKey **必过**，同时用平台令牌再判一次 | **只按 apiKey** 放行 | 写日志 + 响应头 `x-dsh-auth-result: allow\|deny`，不一致落审计；**永不拦** |
 * | `enforce` | 只认平台令牌（apiKey 不再参与） | 令牌 + epoch + scope 全过才放行 | 拒绝时按 §5 给码 |
 *
 * 为什么默认值是 `shadow` 而不是 `legacy`：契约 §6.3 定死 **B29 发布值 = shadow**，而 I17 的白名单
 * 不含 `config.loader.ts`（改不了配置结构），所以默认值钉在守卫里；部署侧仍可用
 * `DSH__FACADE__AUTHMODE` 覆盖（非法值启动期抛错，不静默回落）。`shadow` 对现有调用方**零行为变化**
 * ——apiKey 仍必过，只是多一个响应头与一行日志，所以它当默认值是安全的。
 *
 * 判定顺序（三档共用，保证 shadow 的"另一套判"与 enforce 的"唯一判"是同一套逻辑）：
 *   令牌解析 → 验签/exp（`TokenService.verify`）→ epoch 严格相等（给了端口才判）→ scope 覆盖。
 * 每一步失败都记一个 `tokenDenyReason`，**不抛错**：抛错会让 shadow 变成"间接拦截"。
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { VerifiedToken, TokenActorType } from '../identity/token.service.js';
import type { AuditEventInput } from '../audit/audit.types.js';

export const FACADE_AUTH_MODES = ['legacy', 'shadow', 'enforce'] as const;
export type FacadeAuthMode = (typeof FACADE_AUTH_MODES)[number];

/** 契约 §6.3：B29 发布值 = shadow。 */
export const DEFAULT_FACADE_AUTH_MODE: FacadeAuthMode = 'shadow';

/** shadow 档的判定结果响应头（契约 §2.1 铁律 3 写的名字，原样照抄）。 */
export const FACADE_AUTH_RESULT_HEADER = 'x-dsh-auth-result';

/** 环境变量名：装配方（I18-挂载）不用另传，守卫自己读。 */
export const FACADE_AUTH_MODE_ENV = 'DSH__FACADE__AUTHMODE';

export function isFacadeAuthMode(value: unknown): value is FacadeAuthMode {
  return typeof value === 'string' && (FACADE_AUTH_MODES as readonly string[]).includes(value);
}

/**
 * 解析档位字符串：缺省/空 → 默认 `shadow`；非法值**抛错**（启动期失败，
 * 免得 `enforce` 拼错成 `enforc` 后静默退回 shadow，演示时"以为拦了其实没拦"）。
 */
export function resolveFacadeAuthMode(raw: string | undefined | null): FacadeAuthMode {
  if (raw === undefined || raw === null) return DEFAULT_FACADE_AUTH_MODE;
  const value = raw.trim();
  if (value === '') return DEFAULT_FACADE_AUTH_MODE;
  if (!isFacadeAuthMode(value)) {
    throw new Error(`facade.authMode 非法：${value}（允许 ${FACADE_AUTH_MODES.join(' | ')}）`);
  }
  return value;
}

/** 令牌里的 `act` 与请求体的归属；只留验签后的值，不留令牌原文。 */
export interface FacadeTokenClaims {
  actorType: TokenActorType;
  subject: string;
  orgId: string;
  epoch: number;
  scope: string[];
  /** 令牌摘要（日志里只留这个）。 */
  fingerprint: string;
}

/** 令牌验签端口：`TokenService` 结构上即满足（ES256 + kid + exp）。 */
export interface FacadeTokenVerifierPort {
  verify(token: string): VerifiedToken;
}

/** 吊销代数端口（`RevocationService.epochOf`）。给了就严判，不给就是"不判 epoch"。 */
export interface FacadeEpochPort {
  epochOf(principalId: string): Promise<number>;
}

/** 审计端口：只用到 `record`。 */
export interface FacadeAuditPort {
  record(event: AuditEventInput): Promise<void>;
}

export type FacadeTokenDenyReason = 'no-token' | 'token-invalid' | 'epoch-stale' | 'scope-missing';

export interface FacadeAuthRequest {
  /** `Authorization` 头原文。 */
  authorization: string | undefined;
  /** 端点声明的 scope 要求；空数组 = 只校验组织归属（不判 scope）。 */
  requiredScopes?: readonly string[];
  /** 端点名，只用于日志/审计。 */
  endpoint: string;
}

export interface FacadeAuthOutcome {
  mode: FacadeAuthMode;
  /** 本次是否放行。shadow 下**只由 apiKey 决定**。 */
  allowed: boolean;
  /** 放行时交给 `SessionService.open` 的 principal。 */
  principal: string;
  legacyOk: boolean;
  tokenOk: boolean;
  tokenDenyReason?: FacadeTokenDenyReason;
  /** 端点要求但令牌缺的 scope（`scope-missing` 时给出）。 */
  missingScopes?: string[];
  /** 双判结论不一致（shadow 要落审计的那个信号）。 */
  mismatch: boolean;
  /** shadow 下写给响应头的值；非 shadow 为 undefined。 */
  resultHeader?: 'allow' | 'deny';
  claims?: FacadeTokenClaims;
}

/**
 * 解析 `Bearer <token>`：scheme 大小写不敏感、必须恰好两段、token 不二次 trim。
 * 与 I-11 的 `parseBearer` 同一口径（那边的行为已有用例钉死，这里不改语义）。
 */
export function parseBearerToken(authorization: string | undefined): string | undefined {
  if (!authorization) return undefined;
  const parts = authorization.trim().split(/\s+/);
  if (parts.length !== 2) return undefined;
  const [scheme, token] = parts;
  if (scheme?.toLowerCase() !== 'bearer') return undefined;
  return token;
}

/** 常量时间比较；任一侧为空一律 false（空密钥策略由配置守卫兜底）。 */
function safeKeyEqual(provided: string | undefined, expected: string): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** 旧口径的 principal 派生（key 的 sha256 短标识；空 key = anonymous）。 */
export function legacyPrincipal(apiKey: string): string {
  if (!apiKey) return 'anonymous';
  return `key:${createHash('sha256').update(apiKey).digest('hex').slice(0, 12)}`;
}

/** 新口径的 principal 派生：`<act>:<sub>`（`user:u-1` / `service:svc-x` / `agent:agt_x`）。 */
export function tokenPrincipal(claims: Pick<FacadeTokenClaims, 'actorType' | 'subject'>): string {
  return `${claims.actorType}:${claims.subject}`;
}

export interface FacadeAuthGuardOptions {
  /** 档位；缺省读 `DSH__FACADE__AUTHMODE`，再缺省 = shadow。 */
  mode?: FacadeAuthMode;
  /** 现状凭据（I-11）。空串 = 未配置（非 local 环境由配置守卫拒绝启动）。 */
  apiKey: string;
  /** 平台令牌验签端口。**不给**则 `enforce` 一律拒绝（fail-closed），shadow 记 deny。 */
  verifier?: FacadeTokenVerifierPort;
  /** 吊销代数端口。不给 = 不判 epoch（回执 §五 已列）。 */
  epochs?: FacadeEpochPort;
  audit?: FacadeAuditPort;
  /** 日志出口（装配方传 Nest Logger；测试传数组 push）。 */
  log?: (line: string) => void;
  now?: () => number;
}

export class FacadeAuthGuard {
  readonly mode: FacadeAuthMode;

  constructor(private readonly options: FacadeAuthGuardOptions) {
    this.mode = options.mode ?? resolveFacadeAuthMode(process.env[FACADE_AUTH_MODE_ENV]);
  }

  /**
   * 完整判定（含 epoch 严判，异步）。
   * `chat/completions` 走这里：它有 async 生命周期，多一次 DB 往返不影响。
   */
  async evaluate(request: FacadeAuthRequest): Promise<FacadeAuthOutcome> {
    return this.decide(request, true);
  }

  /**
   * 同步判定：验签 + exp + scope 一样严，**只跳过 epoch 查询**。
   * `GET /models` 用它——该端点的既有用例要求同步返回（`facade.controller.test.ts` 不在 I17 白名单里，
   * 不能改成 async）。缺口写在回执 §五：`enforce` 全面启用前必须补 epoch。
   */
  evaluateSync(request: FacadeAuthRequest): FacadeAuthOutcome {
    const outcome = this.decideSync(request);
    void this.report(outcome, request);
    return outcome;
  }

  private async decide(request: FacadeAuthRequest, checkEpoch: boolean): Promise<FacadeAuthOutcome> {
    const outcome = this.decideSync(request);
    if (!checkEpoch || !outcome.tokenOk || this.options.epochs === undefined || outcome.claims === undefined) {
      await this.report(outcome, request);
      return outcome;
    }
    const claims = outcome.claims;
    let current: number | undefined;
    try {
      current = await this.options.epochs.epochOf(claims.subject);
    } catch (error) {
      // 吊销库读不到 = 判不了 = 当不过（fail-closed）。shadow 下这只影响响应头，enforce 下会拦。
      this.write(`facade 守卫读 epoch 失败 endpoint=${request.endpoint} err=${errorName(error)}`);
      outcome.tokenOk = false;
      outcome.tokenDenyReason = 'token-invalid';
    }
    if (outcome.tokenOk && current !== undefined && claims.epoch < current) {
      outcome.tokenOk = false;
      outcome.tokenDenyReason = 'epoch-stale';
    }
    this.settle(outcome);
    await this.report(outcome, request);
    return outcome;
  }

  /** 纯同步判定核心（不含 epoch）。 */
  private decideSync(request: FacadeAuthRequest): FacadeAuthOutcome {
    const token = parseBearerToken(request.authorization);
    const legacyOk = safeKeyEqual(token, this.options.apiKey);

    // legacy 档**完全不看平台令牌**：既不验签也不判 scope。这样 legacy 与 I-11 的现状逐位一致，
    // 也省掉每个请求一次 ES256 验签。
    if (this.mode === 'legacy') {
      return {
        mode: this.mode,
        allowed: legacyOk,
        principal: legacyPrincipal(this.options.apiKey),
        legacyOk,
        tokenOk: false,
        mismatch: false,
      };
    }

    let tokenOk = false;
    let tokenDenyReason: FacadeTokenDenyReason = 'no-token';
    let claims: FacadeTokenClaims | undefined;
    let missingScopes: string[] | undefined;

    if (token === undefined) {
      tokenDenyReason = 'no-token';
    } else if (this.options.verifier === undefined) {
      tokenDenyReason = 'token-invalid';
    } else {
      try {
        const verified = this.options.verifier.verify(token);
        const verifiedClaims: FacadeTokenClaims = {
          actorType: verified.actorType,
          subject: verified.subject,
          orgId: verified.orgId,
          epoch: verified.epoch,
          scope: [...verified.scope],
          fingerprint: verified.fingerprint,
        };
        claims = verifiedClaims;
        const required = request.requiredScopes ?? [];
        const missing = required.filter((word) => !verifiedClaims.scope.includes(word));
        if (missing.length > 0) {
          tokenDenyReason = 'scope-missing';
          missingScopes = missing;
        } else {
          tokenOk = true;
        }
      } catch {
        tokenDenyReason = 'token-invalid';
      }
    }

    const outcome: FacadeAuthOutcome = {
      mode: this.mode,
      allowed: false,
      principal: legacyPrincipal(this.options.apiKey),
      legacyOk,
      tokenOk,
      mismatch: false,
      ...(tokenOk ? {} : { tokenDenyReason }),
      ...(missingScopes === undefined ? {} : { missingScopes }),
      ...(claims === undefined ? {} : { claims }),
    };
    this.settle(outcome);
    return outcome;
  }

  /** 按档位收口放行结论 / principal / 响应头值。三档只在这里分叉。 */
  private settle(outcome: FacadeAuthOutcome): void {
    switch (this.mode) {
      case 'legacy': {
        outcome.allowed = outcome.legacyOk;
        outcome.mismatch = false;
        break;
      }
      case 'shadow': {
        // 只按旧口径放行；平台令牌的判定**只用于观测**。
        outcome.allowed = outcome.legacyOk;
        outcome.mismatch = outcome.legacyOk !== outcome.tokenOk;
        outcome.resultHeader = outcome.tokenOk ? 'allow' : 'deny';
        break;
      }
      case 'enforce': {
        outcome.allowed = outcome.tokenOk;
        outcome.mismatch = false;
        if (outcome.tokenOk && outcome.claims !== undefined) {
          outcome.principal = tokenPrincipal(outcome.claims);
        }
        break;
      }
    }
  }

  /** 日志 + 审计：失败不改判定，绝不向外抛。 */
  private async report(outcome: FacadeAuthOutcome, request: FacadeAuthRequest): Promise<void> {
    // legacy 档不产生任何新日志/审计：要让「不配 AUTH_MODE」与 I-11 的现状逐位一致。
    if (this.mode === 'legacy') return;
    const shouldAudit = this.mode === 'shadow' ? outcome.mismatch : !outcome.allowed;
    if (this.mode === 'shadow' || !outcome.allowed) {
      this.write(
        `facade 鉴权 mode=${this.mode} endpoint=${request.endpoint} ` +
          `legacy=${outcome.legacyOk ? 'ok' : 'no'} token=${outcome.tokenOk ? 'ok' : (outcome.tokenDenyReason ?? 'no')}` +
          `${outcome.claims === undefined ? '' : ` sub=${outcome.claims.subject} org=${outcome.claims.orgId}`}` +
          `${outcome.mismatch ? ' MISMATCH' : ''}`,
      );
    }
    if (!shouldAudit || this.options.audit === undefined) return;
    const event: AuditEventInput = {
      actor: 'system:facade-auth',
      principal: { type: 'system', id: 'facade-auth' },
      scope: 'platform',
      action: this.mode === 'shadow' ? 'facade.auth.shadow' : 'facade.auth.deny',
      status: outcome.mismatch || !outcome.allowed ? 'failure' : 'success',
      payload: {
        mode: this.mode,
        endpoint: request.endpoint,
        legacyOk: outcome.legacyOk,
        tokenOk: outcome.tokenOk,
        ...(outcome.tokenDenyReason === undefined ? {} : { tokenDenyReason: outcome.tokenDenyReason }),
        ...(outcome.missingScopes === undefined ? {} : { missingScopes: outcome.missingScopes }),
        ...(outcome.claims === undefined
          ? {}
          : {
              subject: outcome.claims.subject,
              orgId: outcome.claims.orgId,
              actorType: outcome.claims.actorType,
              fingerprint: outcome.claims.fingerprint,
            }),
      },
    };
    try {
      await this.options.audit.record(event);
    } catch (error) {
      this.write(`facade 鉴权审计落库失败 endpoint=${request.endpoint} err=${errorName(error)}`);
    }
  }

  private write(line: string): void {
    this.options.log?.(line);
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}
