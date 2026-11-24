/**
 * 会话绑定端点（契约 §7.4 平台侧；线格式见 §7.6 实现期补齐部分）。
 *
 * - `POST /v1/sessions/:sid/bind`：门户侧选定插件 / 令牌写入会话绑定；下一轮 turn 合成时生效。
 * - `GET  /v1/sessions/:sid/bind`：只读观测当前绑定（不含明文 / hash / salt）。
 * - 鉴权：与内部会话端点同一套 `X-Internal-Token`（archive.internalToken），fail-closed；
 *   不复用 facade.apiKey（两套凭据分离，沿用 BLK-1 口径）。
 *
 * 错误语义：
 * - 400 INVALID_*        请求体 / 字段非法；
 * - 403 FORBIDDEN_POLICY / TOKEN_INVALID / TOKEN_SCOPE_MISMATCH / FORBIDDEN_TOOL
 *                        片段策略 / 令牌 / 越权工具拒绝；
 * - 404 SESSION_NOT_FOUND 会话未登记；
 * - 409 SESSION_BUSY     存在在途 turn，绑定下一轮再生效。
 */
import { timingSafeEqual } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Logger,
  NotFoundException,
  Optional,
  Post,
  Get,
  Headers,
  Param,
  Body,
  Controller,
  UnauthorizedException,
} from '@nestjs/common';
import type { EngineAdapter } from '@dsh/shared';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { ENGINE_ADAPTER } from '../engine/engine.module.js';
import { SessionService } from '../session/session.service.js';
import { BindError, BindService } from './bind-service.js';
import type { BindRequestEntry, SessionBindRecord } from './bind.js';

function safeTokenEqual(provided: string | undefined, expected: string): boolean {
  if (!expected || provided === undefined || provided === '') return false;
  if (/\s/.test(provided)) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function toHttp(error: BindError): NotFoundException | ForbiddenException | ConflictException | BadRequestException {
  const body = { error: { code: error.code, message: error.message } };
  switch (error.status) {
    case 400:
      return new BadRequestException(body);
    case 403:
      return new ForbiddenException(body);
    case 404:
      return new NotFoundException(body);
    case 409:
      return new ConflictException(body);
    default:
      return new BadRequestException(body);
  }
}

interface BindResponseBody {
  sessionId: string;
  principal: string;
  patchGeneration: number;
  boundAt: string;
  plugins: SessionBindRecord['plugins'];
}

@Controller('v1/sessions')
export class BindController {
  private readonly logger = new Logger('BindController');

  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    private readonly bindService: BindService,
    @Optional() @Inject(SessionService) private readonly sessions?: SessionService,
    @Optional() @Inject(ENGINE_ADAPTER) private readonly adapter?: EngineAdapter,
  ) {}

  private assertInternalToken(provided: string | undefined): void {
    if (!safeTokenEqual(provided, this.config.archive.internalToken)) {
      throw new UnauthorizedException({ error: { code: 'UNAUTHORIZED', message: '无效的内部令牌' } });
    }
  }

  @Post(':sid/bind')
  async bind(
    @Headers('x-internal-token') token: string | undefined,
    @Param('sid') sid: string,
    @Body() body: { principal?: string; entries?: BindRequestEntry[] },
  ): Promise<BindResponseBody> {
    this.assertInternalToken(token);
    const entries = body?.entries ?? [];
    let record: SessionBindRecord;
    try {
      record = this.bindService.bind(sid, body?.principal ?? '', entries);
    } catch (err) {
      if (err instanceof BindError) throw toHttp(err);
      throw err;
    }
    // CR-012：本地记录落库后下推桥（双写）。推送失败不回滚本地记录、不阻断本次响应，
    // 落 error 日志；下一次 bind 或内网 E2E 复核为准（详见回执残留项）。
    await this.pushBindToBridge(sid, record.principal, entries);
    return {
      sessionId: record.sessionId,
      principal: record.principal,
      patchGeneration: record.patchGeneration,
      boundAt: record.boundAt,
      plugins: record.plugins,
    };
  }

  /** 平台绑定记录 → 引擎桥 `/v1/sessions/{sid}/bind`（契约 §3.3）；mock/无句柄适配器降级空操作。 */
  private async pushBindToBridge(sid: string, principal: string, entries: BindRequestEntry[]): Promise<void> {
    if (!this.adapter || typeof this.adapter.bindSession !== 'function' || !this.sessions) return;
    const handle = this.sessions.getHandle(sid);
    if (!handle) return;
    try {
      await this.adapter.bindSession(handle, principal, entries);
    } catch (error) {
      this.logger.error(
        `绑定记录下推桥失败 session=${sid}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  @Get(':sid/bind')
  inspect(@Headers('x-internal-token') token: string | undefined, @Param('sid') sid: string) {
    this.assertInternalToken(token);
    const record = this.bindService.getRecord(sid);
    if (!record) {
      throw new NotFoundException({ error: { code: 'SESSION_NOT_FOUND', message: `会话不存在或未绑定: ${sid}` } });
    }
    return {
      sessionId: record.sessionId,
      principal: record.principal,
      patchGeneration: record.patchGeneration,
      boundAt: record.boundAt,
      plugins: record.plugins,
    };
  }
}
