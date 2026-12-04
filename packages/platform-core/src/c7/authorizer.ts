import { timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import type { Principal, PrincipalType } from '@dsh/shared';
import type { PlatformConfig } from '../config/config.loader.js';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import { SessionService } from '../session/session.service.js';
import {
  SESSION_BINDING_REPO,
  isAuthorizableState,
  isPrincipalType,
  type SessionBindingRepository,
} from '../session/session-binding.js';
import type { C7AuthResult } from './c7.types.js';

function safeTokenEqual(provided: string | undefined, expected: string): boolean {
  if (!expected || provided === undefined || provided === '') return false;
  if (/\s/.test(provided)) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 调用方断言（B29-I47）：C7 的信任边界是 `X-Internal-Token` 持有者（facade / bridge / trace 端点），
 * 组织归属由它**逐请求断言**，不再由部署配置钉死单 org。
 *
 * - `orgId` 缺省 = 走单组织部署的 legacy 行为（org 只取 `c7.orgId`，与 B29 前完全一致）；
 * - `orgId` 一旦给出，**绑定是唯一真相源**：必须查到该 session 的绑定、必须非终态、绑定的 org
 *   必须与断言一致，否则一律 404（不泄露跨 org 存在性）；
 * - `principal` 可选：给了就与绑定三元组逐字段比对，不一致 403（防同 org 内看别人的会话）。
 */
export interface C7ViewerAssertion {
  /** 断言的目标组织；`undefined` = legacy 单组织模式。 */
  orgId?: string;
  /** 断言的主体；`undefined` = 不校验（仍以绑定三元组为准出 viewer）。 */
  principal?: { type: string; id: string };
}

/** 断言里的组织/主体是否"形状合法"：非空、无空白、无点号（NATS subject / id 口径同 I21/I23）。 */
function assertable(value: string | undefined): value is string {
  return typeof value === 'string' && value !== '' && !/[\s.]/.test(value);
}

/**
 * C7 授权（序4 · DP-4 持久化归属 + B29-I47 去单 org 硬编码）：
 * - 只认独立 `X-Internal-Token`，不复用 facade apiKey / archive token；
 * - **org 来源两档**：调用方断言（`assertion.orgId`）优先，缺省回落部署配置 `c7.orgId`
 *   （单组织部署）。断言档下绑定是唯一真相源，绑定 org ≠ 断言 org 即按「不可见」处理（404）；
 * - **viewer 主体不再硬编码 `user`**：有绑定时直接读三元组 `(principalType, principalId)`，
 *   `agent:*` / `service:*` 会话不再被冒充成人类用户；进程内句柄快路径没有主体类型信息，
 *   仍按 `user` 处理（与 B29 前一致）；
 * - session owner 解析顺序（legacy 档）：① 进程内 SessionService 句柄（live 快路径）→
 *   ② 未命中则查 PG `session_binding`；
 * - **严格 fail-closed，不降级放行**：句柄与绑定均不存在、PG 不可达 / 查询异常、绑定 org 与
 *   要求的 org 不一致、断言给出但仓储休眠（无法校验）、会话处于终态(terminated/expired)、
 *   userId 为空或 anonymous、org 未配置（断言与配置都没有）→ 一律拒绝，无匿名回退。
 */
@Injectable()
export class C7Authorizer {
  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    @Optional() private readonly sessions?: SessionService,
    @Optional() @Inject(SESSION_BINDING_REPO) private readonly bindings?: SessionBindingRepository,
  ) {}

  async authorize(
    sessionId: string,
    providedToken: string | undefined,
    assertion?: C7ViewerAssertion,
  ): Promise<C7AuthResult> {
    if (!this.config.c7?.enabled) {
      return { allowed: false, status: 404, code: 'C7_DISABLED', message: 'C7 未启用' };
    }
    if (!safeTokenEqual(providedToken, this.config.c7.internalToken)) {
      return { allowed: false, status: 401, code: 'UNAUTHORIZED', message: '无效的 C7 内部令牌' };
    }

    // 断言给了就必须形状合法：空串/空白/点号一律拒（不给"半截断言"留解释空间）。
    const assertedRaw = assertion?.orgId;
    if (assertedRaw !== undefined && !assertable(assertedRaw.trim())) {
      return {
        allowed: false,
        status: 403,
        code: 'SESSION_FORBIDDEN',
        message: '断言组织非法，拒绝访问',
      };
    }
    const assertedOrg = assertedRaw === undefined ? undefined : assertedRaw.trim();

    const configOrg = this.config.c7.orgId;
    const orgId = assertedOrg ?? configOrg;
    if (!orgId) {
      return {
        allowed: false,
        status: 403,
        code: 'SESSION_FORBIDDEN',
        message: assertedOrg === undefined
          ? 'C7 缺少可信 org 映射（未配置 c7.orgId，也未携带断言），拒绝访问'
          : 'C7 缺少可信 org 映射，拒绝访问',
      };
    }

    // ── 断言档：绑定是唯一真相源（多组织部署走这条） ──
    if (assertedOrg !== undefined) {
      return this.authorizeWithAssertion(sessionId, assertedOrg, assertion?.principal);
    }

    // ── legacy 单组织档：行为与 B29 前一致 ──
    const handle = this.sessions?.getHandle(sessionId);
    let userId: string | undefined;
    let principal: Principal | undefined;
    if (handle !== undefined) {
      userId = typeof handle.userId === 'string' ? handle.userId.trim() : '';
    } else if (this.bindings) {
      // PG 归属真相源回退（跨重启 / 跨进程）。任何异常 → fail-closed（userId 保持 undefined → 404）。
      try {
        const binding = await this.bindings.get(sessionId);
        if (binding !== null && binding.orgId === orgId && isAuthorizableState(binding.state)) {
          userId = binding.userId.trim();
          // 主体读三元组：agent/service 会话不再冒充 user（B29-I47）。
          principal = toPrincipal(binding.principalType, binding.principalId);
        }
      } catch {
        // PG 不可达 / 查询失败：不降级放行，按会话不可见处理。
        userId = undefined;
      }
    }

    if (userId === undefined) {
      return {
        allowed: false,
        status: 404,
        code: 'SESSION_NOT_FOUND',
        message: '会话不存在或不在当前 C7 进程',
      };
    }
    if (userId === '' || userId.toLowerCase() === 'anonymous') {
      return {
        allowed: false,
        status: 403,
        code: 'SESSION_FORBIDDEN',
        message: '会话缺少可信用户主体，拒绝访问',
      };
    }
    return {
      allowed: true,
      viewer: {
        orgId,
        userId,
        principal: principal ?? { type: 'user', id: userId },
      },
    };
  }

  /** 断言档：org/主体都以绑定为准，任何一步对不上都按"不可见"处理。 */
  private async authorizeWithAssertion(
    sessionId: string,
    assertedOrg: string,
    assertedPrincipal: { type: string; id: string } | undefined,
  ): Promise<C7AuthResult> {
    if (!this.bindings) {
      // 仓储休眠时无法校验归属——宁可拒绝，不拿断言当授权依据。
      return {
        allowed: false,
        status: 404,
        code: 'SESSION_NOT_FOUND',
        message: '会话归属不可校验（绑定仓储未就绪）',
      };
    }

    let binding;
    try {
      binding = await this.bindings.get(sessionId);
    } catch {
      return {
        allowed: false,
        status: 404,
        code: 'SESSION_NOT_FOUND',
        message: '会话不存在或不在当前 C7 进程',
      };
    }
    if (binding === null || binding.orgId !== assertedOrg || !isAuthorizableState(binding.state)) {
      return {
        allowed: false,
        status: 404,
        code: 'SESSION_NOT_FOUND',
        message: '会话不存在或不在当前 C7 进程',
      };
    }

    const principal = toPrincipal(binding.principalType, binding.principalId);
    if (principal === undefined) {
      return {
        allowed: false,
        status: 403,
        code: 'SESSION_FORBIDDEN',
        message: '会话归属主体不可识别，拒绝访问',
      };
    }
    if (
      assertedPrincipal !== undefined &&
      (assertedPrincipal.type !== principal.type || assertedPrincipal.id !== principal.id)
    ) {
      return {
        allowed: false,
        status: 403,
        code: 'SESSION_FORBIDDEN',
        message: '断言主体与会话归属不一致，拒绝访问',
      };
    }

    const userId = binding.userId.trim();
    if (userId === '' || userId.toLowerCase() === 'anonymous') {
      return {
        allowed: false,
        status: 403,
        code: 'SESSION_FORBIDDEN',
        message: '会话缺少可信用户主体，拒绝访问',
      };
    }

    return {
      allowed: true,
      viewer: {
        orgId: binding.orgId,
        userId,
        principal,
      },
    };
  }
}

/** 绑定三元组 → `Principal`；类型非法或 id 为空返回 `undefined`（调用方 fail-closed）。 */
function toPrincipal(type: unknown, id: unknown): Principal | undefined {
  if (!isPrincipalType(type)) return undefined;
  if (typeof id !== 'string' || id.trim() === '') return undefined;
  return { type: type as PrincipalType, id: id.trim() };
}
