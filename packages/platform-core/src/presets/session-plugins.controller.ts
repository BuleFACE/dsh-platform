/**
 * 会话侧用户接口（契约 §2.1，X-Internal-Token + X-DSH-Principal）。
 *
 * - `GET  /v1/sessions/mine`                        当前主体名下活动会话及绑定摘要；
 * - `GET  /v1/conversations/:conversationId/session` 会话映射（未知返回 sessionId:null）；
 * - `GET  /v1/sessions/:sid/plugins`                绑定快照；
 * - `POST /v1/sessions/:sid/plugins`                会话内启停（内部走 BindService，平台侧自铸令牌/片段）。
 *
 * 鉴权与既有 bind 链同一套 `X-Internal-Token`（archive.internalToken），fail-closed；
 * 不复用 facade.apiKey。错误码沿用 bind 链既有 INVALID_* / FORBIDDEN_* / SESSION_NOT_FOUND / SESSION_BUSY。
 */
import { timingSafeEqual } from 'node:crypto';
import {
  BadRequestException,
  Body,
  ConflictException,
  ForbiddenException,
  Get,
  Headers,
  Inject,
  Logger,
  NotFoundException,
  Optional,
  Param,
  Post,
  Controller,
  UnauthorizedException,
} from '@nestjs/common';
import type { EngineAdapter } from '@dsh/shared';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { ENGINE_ADAPTER } from '../engine/engine.module.js';
import { SessionService } from '../session/session.service.js';
import { BindService, BindError } from '../mcp/bind-service.js';
import type { BindRequestEntry, SessionBindRecord } from '../mcp/bind.js';
import { PluginToggleService } from './plugin-toggle.service.js';
import { PresetError } from './preset-registry.service.js';
import type { PluginToggleRequest } from './preset.types.js';

function safeTokenEqual(provided: string | undefined, expected: string): boolean {
  if (!expected || provided === undefined || provided === '') return false;
  if (/\s/.test(provided)) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function toHttp(error: BindError | PresetError): NotFoundException | ForbiddenException | ConflictException | BadRequestException {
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

interface PluginsResponseBody {
  sessionId: string;
  principal: string;
  patchGeneration: number;
  boundAt: string;
  plugins: SessionBindRecord['plugins'];
}

@Controller('v1')
export class SessionPluginsController {
  private readonly logger = new Logger('SessionPluginsController');

  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    private readonly sessions: SessionService,
    private readonly bindService: BindService,
    private readonly toggleService: PluginToggleService,
    @Optional() @Inject(ENGINE_ADAPTER) private readonly adapter?: EngineAdapter,
  ) {}

  private assertInternalToken(provided: string | undefined): void {
    if (!safeTokenEqual(provided, this.config.archive.internalToken)) {
      throw new UnauthorizedException({ error: { code: 'UNAUTHORIZED', message: '无效的内部令牌' } });
    }
  }

  private assertPrincipal(principal: string | undefined): string {
    if (!principal || principal.trim() === '') {
      throw new BadRequestException({ error: { code: 'INVALID_PRINCIPAL', message: '缺少 X-DSH-Principal' } });
    }
    return principal.trim();
  }

  /** GET /v1/sessions/mine：当前主体名下活动会话及绑定摘要。 */
  @Get('sessions/mine')
  listMine(
    @Headers('x-internal-token') token: string | undefined,
    @Headers('x-dsh-principal') principal: string | undefined,
  ) {
    this.assertInternalToken(token);
    const userId = this.assertPrincipal(principal);
    const sessions = this.sessions.listHandlesByPrincipal(userId).map((handle) => {
      const record = this.bindService.getRecord(handle.sessionId);
      return {
        sessionId: handle.sessionId,
        principal: handle.userId,
        status: handle.status,
        patchGeneration: record?.patchGeneration ?? 0,
        ...(record?.boundAt ? { boundAt: record.boundAt } : {}),
        plugins: record?.plugins ?? [],
      };
    });
    return { sessions };
  }

  /** GET /v1/conversations/:conversationId/session：会话映射；仅本主体可见，跨主体/未知返回 sessionId:null。 */
  @Get('conversations/:conversationId/session')
  getByConversation(
    @Headers('x-internal-token') token: string | undefined,
    @Headers('x-dsh-principal') principal: string | undefined,
    @Param('conversationId') conversationId: string,
  ) {
    this.assertInternalToken(token);
    const userId = this.assertPrincipal(principal);
    const sessionId = this.sessions.getSessionByConversation(conversationId.trim(), userId);
    if (!sessionId) return { sessionId: null, plugins: [] };
    const record = this.bindService.getRecord(sessionId);
    return { sessionId, plugins: record?.plugins ?? [] };
  }

  /** GET /v1/sessions/:sid/plugins：绑定快照。 */
  @Get('sessions/:sid/plugins')
  inspect(
    @Headers('x-internal-token') token: string | undefined,
    @Param('sid') sid: string,
  ): PluginsResponseBody {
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

  /** POST /v1/sessions/:sid/plugins：会话内启停；内部走 BindService.bind/replace。 */
  @Post('sessions/:sid/plugins')
  async toggle(
    @Headers('x-internal-token') token: string | undefined,
    @Param('sid') sid: string,
    @Body() body: { principal?: string; plugins?: PluginToggleRequest[] },
  ): Promise<PluginsResponseBody> {
    this.assertInternalToken(token);
    let result;
    try {
      result = this.toggleService.toggle(sid, body?.principal ?? '', body?.plugins ?? []);
    } catch (err) {
      if (err instanceof BindError || err instanceof PresetError) throw toHttp(err);
      throw err;
    }
    const { record, entries } = result;
    await this.pushBindToBridge(sid, record.principal, entries);
    return {
      sessionId: record.sessionId,
      principal: record.principal,
      patchGeneration: record.patchGeneration,
      boundAt: record.boundAt,
      plugins: record.plugins,
    };
  }

  /** 绑定记录下推桥（CR-012，与既有 bind 控制器同口径）；mock/无句柄降级空操作，失败不阻断响应。 */
  private async pushBindToBridge(sid: string, principal: string, entries: BindRequestEntry[]): Promise<void> {
    if (!this.adapter || typeof this.adapter.bindSession !== 'function') return;
    const handle = this.sessions.getHandle(sid);
    if (!handle) return;
    try {
      await this.adapter.bindSession(handle, principal, entries);
    } catch (error) {
      this.logger.error(
        `会话插件启停下推桥失败 session=${sid}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
