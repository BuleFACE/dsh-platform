/**
 * B29-`I18-挂载` · 平台令牌 → 控制器 `Subject`。
 *
 * 三个 org 控制器与 I16 的 auth 端口签名都是**同步** `authorize(headers)`；而 epoch 严判要打库
 * （异步）。这里用 `AsyncLocalStorage` 把"中间件已经异步验好的主体"带进控制器：
 *
 *   中间件：`authorizePlatformRequest()`（异步，验签 + exp + epoch + scope）
 *        →  `runWithSubject(subject, () => controller.handleHttp(...))`
 *   控制器：`currentSubject()`（同步，读 ALS）→ 命中就放行，没命中一律 401
 *
 * 这样既不动三个控制器的签名，也不会出现"验了一遍再验一遍"。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { PrincipalType } from '@dsh/shared';
import type { VerifiedToken } from '../identity/token.service.js';
import { actToSubjectType, toControllerScopes } from './route-table.js';

export interface ClaimsVerifierPort {
  verify(token: string): VerifiedToken;
}

export interface EpochReaderPort {
  epochOf(principalId: string): Promise<number>;
}

/** 控制器认的 `Subject`（三个 org 控制器 + I16 的四份定义结构完全一致）。 */
export interface MountSubject {
  uid: string;
  orgId?: string;
  scopes: string[];
  typ: PrincipalType extends infer T ? (T extends 'system' ? never : T) : never;
}

export interface PlatformClaims {
  subject: string;
  actorType: 'user' | 'service' | 'agent';
  orgId: string;
  epoch: number;
  scope: string[];
  fingerprint: string;
}

export type PlatformAuthOutcome =
  | { ok: true; subject: MountSubject; claims: PlatformClaims }
  | {
      ok: false;
      status: 401 | 403;
      code: 'UNAUTHORIZED' | 'EPOCH_STALE' | 'TOKEN_SCOPE_MISMATCH';
      message: string;
      details?: Record<string, unknown>;
    };

/* ───────────────────────────── ALS 承载体 ───────────────────────────── */

const storage = new AsyncLocalStorage<MountSubject>();

/** 在给定主体的上下文里跑控制器（中间件用）。 */
export function runWithSubject<T>(subject: MountSubject, fn: () => T): T {
  return storage.run(subject, fn);
}

/** 控制器侧读取当前主体（同步）；不在 ALS 上下文里 → `null`（调用方按 401 处理）。 */
export function currentSubject(): MountSubject | null {
  return storage.getStore() ?? null;
}

/**
 * 给 org / agents 控制器用的 auth 端口：**只从 ALS 读**，自己不做任何校验。
 * 没有上下文就 401（fail-closed）——这保证"绕过中间件直接调控制器"也过不去。
 */
export function alsSubjectAuth(): {
  authorize(headers: Record<string, string | undefined>): {
    ok: true;
    subject: MountSubject;
  } | { ok: false; status: 401; code: 'UNAUTHORIZED'; message: string };
} {
  return {
    authorize() {
      const subject = currentSubject();
      if (subject === null) {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
      }
      return { ok: true, subject };
    },
  };
}

/* ───────────────────────────── 异步判定 ───────────────────────────── */

function parseBearer(authorization: string | undefined): string | undefined {
  if (!authorization) return undefined;
  const parts = authorization.trim().split(/\s+/);
  if (parts.length !== 2) return undefined;
  const [scheme, token] = parts;
  if (scheme?.toLowerCase() !== 'bearer') return undefined;
  return token;
}

/**
 * 验一枚平台令牌，并把它翻译成控制器 `Subject`：
 *   `sub` → `uid`、`org` → `orgId`、`act` → `typ`（一行映射）、`scope` 8 词 → 控制器旧词。
 *
 * 失败一律不抛错，按契约 §5 给码：
 *   无令牌 / 验签失败 → `401 UNAUTHORIZED`；epoch 落后 → `401 EPOCH_STALE`；
 *   scope 不覆盖 → `403 TOKEN_SCOPE_MISMATCH`（`details` 带 `required` 与 `have`）。
 */
export async function authorizePlatformRequest(input: {
  authorization: string | undefined;
  requiredScope: string | null;
  verifier: ClaimsVerifierPort;
  epochs?: EpochReaderPort;
}): Promise<PlatformAuthOutcome> {
  const token = parseBearer(input.authorization);
  if (token === undefined) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
  }
  let verified: VerifiedToken;
  try {
    verified = input.verifier.verify(token);
  } catch {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
  }
  const typ = actToSubjectType(verified.actorType);
  if (typ === null) {
    // 契约 §2.2：act 只许 user/service/agent；`system` 令牌不得走对外面。
    return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
  }
  if (verified.scope.length === 0 && input.requiredScope !== null) {
    return {
      ok: false,
      status: 403,
      code: 'TOKEN_SCOPE_MISMATCH',
      message: '令牌没有 scope，不能访问要求 scope 的端点',
      details: { required: input.requiredScope, have: [] },
    };
  }
  if (input.requiredScope !== null && !verified.scope.includes(input.requiredScope) && !verified.scope.includes('*')) {
    return {
      ok: false,
      status: 403,
      code: 'TOKEN_SCOPE_MISMATCH',
      message: `令牌 scope 不覆盖 ${input.requiredScope}`,
      details: { required: input.requiredScope, have: [...verified.scope] },
    };
  }
  if (input.epochs !== undefined) {
    let current: number;
    try {
      current = await input.epochs.epochOf(verified.subject);
    } catch {
      // 吊销库读不到 = 判不了 = 不放行（fail-closed）。给 401 而不是 503：对外面不暴露内部状态。
      return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
    }
    if (verified.epoch !== current) {
      return {
        ok: false,
        status: 401,
        code: 'EPOCH_STALE',
        message: '令牌已被吊销',
        details: { tokenEpoch: verified.epoch, current },
      };
    }
  }
  return {
    ok: true,
    subject: {
      uid: verified.subject,
      // 服务主体（`org` 为空）按"平台主体"处理：不绑组织，可跨 org（与三个控制器的 subject 口径一致）。
      ...(verified.orgId === '' ? {} : { orgId: verified.orgId }),
      scopes: toControllerScopes(verified.scope),
      typ,
    },
    claims: {
      subject: verified.subject,
      actorType: verified.actorType as 'user' | 'service' | 'agent',
      orgId: verified.orgId,
      epoch: verified.epoch,
      scope: [...verified.scope],
      fingerprint: verified.fingerprint,
    },
  };
}
