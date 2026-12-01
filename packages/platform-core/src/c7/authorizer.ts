import { timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import type { PlatformConfig } from '../config/config.loader.js';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import { SessionService } from '../session/session.service.js';
import {
  SESSION_BINDING_REPO,
  isAuthorizableState,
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
 * C7 授权（序4 · DP-4 持久化归属）：
 * - 只认独立 `X-Internal-Token`，不复用 facade apiKey / archive token；
 * - session owner 解析顺序：① 进程内 SessionService 句柄（live 快路径，行为同序4 前）→
 *   ② 未命中则查 PG `session_binding`（跨重启 / 跨进程的归属真相源）；
 * - **严格 fail-closed，不降级放行**：句柄与绑定均不存在、PG 不可达 / 查询异常、绑定 org
 *   与配置 org 不一致、会话处于终态(terminated/expired)、userId 为空或 anonymous、org 未配置
 *   → 一律拒绝，无匿名回退；
 * - org 只来自部署配置（单 org）；PG 绑定 org 必须与配置 org 一致，否则按「不可见」处理
 *   （404，不泄露跨 org 会话存在性）。
 */
@Injectable()
export class C7Authorizer {
  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    @Optional() private readonly sessions?: SessionService,
    @Optional() @Inject(SESSION_BINDING_REPO) private readonly bindings?: SessionBindingRepository,
  ) {}

  async authorize(sessionId: string, providedToken: string | undefined): Promise<C7AuthResult> {
    if (!this.config.c7?.enabled) {
      return { allowed: false, status: 404, code: 'C7_DISABLED', message: 'C7 未启用' };
    }
    if (!safeTokenEqual(providedToken, this.config.c7.internalToken)) {
      return { allowed: false, status: 401, code: 'UNAUTHORIZED', message: '无效的 C7 内部令牌' };
    }
    const orgId = this.config.c7.orgId;
    if (!orgId) {
      return {
        allowed: false,
        status: 403,
        code: 'SESSION_FORBIDDEN',
        message: 'C7 缺少可信 org 映射，拒绝访问',
      };
    }

    // ① 进程内句柄：live 快路径，语义与序4 前完全一致。
    const handle = this.sessions?.getHandle(sessionId);
    let userId: string | undefined;
    if (handle !== undefined) {
      userId = typeof handle.userId === 'string' ? handle.userId.trim() : '';
    } else if (this.bindings) {
      // ② PG 归属真相源回退（跨重启 / 跨进程）。任何异常 → fail-closed（userId 保持 undefined → 404）。
      try {
        const binding = await this.bindings.get(sessionId);
        if (binding !== null && binding.orgId === orgId && isAuthorizableState(binding.state)) {
          userId = binding.userId.trim();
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
        principal: { type: 'user', id: userId },
      },
    };
  }
}
