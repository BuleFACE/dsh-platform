import { timingSafeEqual } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Body,
  Query,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { EngineError, type EngineEvent, type SessionOpenRequest, type TurnRequest } from '@dsh/shared';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { SessionService, SessionRegistryError } from './session.service.js';
import { isSessionState, type SessionState } from './session-binding.js';

interface NdjsonResponse {
  setHeader(name: string, value: string): void;
  write(chunk: string): boolean;
  end(): void;
  /** Express 原生响应才有；单测桩可省。仅 `SESSION_BUSY` 分支用来把状态码钉成 409。 */
  status?(code: number): unknown;
}

/**
 * 常量时间比较；配置内部令牌为空时 fail-closed 返回 false。
 * 注意：内部端点只认 archive.internalToken，绝不复用 facade.apiKey（两套凭据分离）。
 */
function safeTokenEqual(provided: string | undefined, expected: string): boolean {
  if (!expected || provided === undefined || provided === '') return false;
  if (/\s/.test(provided)) return false; // 多段/空白一律拒绝
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 内部会话 REST（不暴露给门户前端）：
 * - POST   /internal/sessions          open
 * - DELETE /internal/sessions/:id      close（幂等）
 * - POST   /internal/sessions/:id/turns stream（NDJSON，每行一个 EngineEvent）
 *
 * BLK-1：三端点一律校验 `X-Internal-Token`；缺头 / 空串 / 错值 / 多段 → 401，fail-closed。
 */
@Controller('internal/sessions')
export class SessionController {
  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    private readonly sessions: SessionService,
  ) {}

  private assertInternalToken(provided: string | undefined): void {
    if (!safeTokenEqual(provided, this.config.archive.internalToken)) {
      throw new UnauthorizedException({ error: { code: 'UNAUTHORIZED', message: '无效的内部令牌' } });
    }
  }

  @Post()
  async open(@Headers('x-internal-token') token: string | undefined, @Body() body: SessionOpenRequest) {
    this.assertInternalToken(token);
    return this.sessions.open(body);
  }

  @Delete(':id')
  @HttpCode(204)
  async close(
    @Headers('x-internal-token') token: string | undefined,
    @Param('id') id: string,
    @Query('reason') reason?: string,
  ): Promise<void> {
    this.assertInternalToken(token);
    await this.sessions.close(id, reason);
  }

  @Post(':id/turns')
  async turn(
    @Headers('x-internal-token') token: string | undefined,
    @Param('id') id: string,
    @Body() turn: TurnRequest,
    @Res() res: NdjsonResponse,
  ): Promise<void> {
    this.assertInternalToken(token);
    res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('cache-control', 'no-cache, no-transform');
    try {
      for await (const event of this.sessions.stream(id, turn)) {
        res.write(`${JSON.stringify(event satisfies EngineEvent)}\n`);
      }
    } catch (error) {
      /**
       * B37-I04：会话忙是「状态冲突」，不是引擎失败 —— 走 **HTTP 409 + JSON 错误体**
       * （`{ error: { code, message, retryAfterMs } }`，另带 `Retry-After` 秒级头），
       * 网关据此判 `SESSION_BUSY` 并按平台给的退避重投，不必自己猜 5s/10s。
       *
       * 其余错误仍走行内错误（HTTP 201，如 `SESSION_CLOSED` / `ENGINE_UNAVAILABLE`）；
       * 永久失败（如 `AGENT_NOT_ACTIVE`，也是 409）由台账端点走信封、**不带** `retryAfterMs`，
       * 网关据此区分「忙」与「别重投」。
       */
      if (error instanceof SessionRegistryError && error.code === 'SESSION_BUSY') {
        const retryAfterMs = error.retryAfterMs;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        if (retryAfterMs !== undefined) {
          res.setHeader('retry-after', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
        }
        res.status?.(409);
        res.write(`${JSON.stringify(busyBody(error, retryAfterMs))}\n`);
        return;
      }
      const code = error instanceof EngineError ? error.code : 'UNKNOWN';
      const message = error instanceof Error ? error.message : String(error);
      res.write(`${JSON.stringify({ type: 'error', sessionId: id, code, message, retryable: false })}\n`);
    } finally {
      res.end();
    }
  }
}

/**
 * B37-I04：忙冲突的错误体。与仓内既有 HTTP 错误信封 `{ error: { code, message } }` 同形，
 * 只多一个 `retryAfterMs`（正数毫秒）；不带 `retryable`，避免和引擎错误的 `retryable` 语义混用。
 */
function busyBody(error: SessionRegistryError, retryAfterMs: number | undefined): Record<string, unknown> {
  return {
    error: {
      code: error.code,
      message: error.message,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    },
  };
}

/* ───────────────────────── B32-I15 平台侧会话登记接口 ───────────────────────── */

/** 列表缺省分页上限与单页硬顶（防一条超长台账把响应撑爆）。 */
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;

function parsePaging(limitRaw?: string, offsetRaw?: string): { limit: number; offset: number } {
  let limit = DEFAULT_LIST_LIMIT;
  if (limitRaw !== undefined && limitRaw !== '') {
    const parsed = Number(limitRaw);
    if (Number.isSafeInteger(parsed) && parsed > 0) limit = Math.min(parsed, MAX_LIST_LIMIT);
  }
  let offset = 0;
  if (offsetRaw !== undefined && offsetRaw !== '') {
    const parsed = Number(offsetRaw);
    if (Number.isSafeInteger(parsed) && parsed >= 0) offset = parsed;
  }
  return { limit, offset };
}

function parseStateFilter(raw: string | undefined): { ok: true; state?: SessionState } | { ok: false } {
  if (raw === undefined || raw === '') return { ok: true };
  if (!isSessionState(raw)) return { ok: false };
  return { ok: true, state: raw };
}

/**
 * B32-I15 平台侧会话登记接口（`/v1/sessions`）：
 * - `GET    /v1/sessions`          分页 + 状态过滤；只回归属台账，不返回正文 / 消息体；
 * - `GET    /v1/sessions/:id`       详情；
 * - `DELETE /v1/sessions/:id`       删除（关闭句柄 + 绑定迁移 terminated）；
 * - `POST   /v1/sessions/:id/resume` 续接；停用 / 退役智能体 → 409 `AGENT_NOT_ACTIVE`。
 *
 * 鉴权与既有 `:sid/bind`、`:sessionId/agui/*`、`:sessionId/trace` 同一套
 * `X-Internal-Token`（`archive.internalToken`，fail-closed，常量时间比较）；**不是 Bearer**。
 * 路由段数与既有二级路径不冲突：根列表 / `:id` / `:id/resume`。
 */
@Controller('v1/sessions')
export class PlatformSessionController {
  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    private readonly sessions: SessionService,
  ) {}

  private assertInternalToken(provided: string | undefined): void {
    if (!safeTokenEqual(provided, this.config.archive.internalToken)) {
      throw new UnauthorizedException({ error: { code: 'UNAUTHORIZED', message: '无效的内部令牌' } });
    }
  }

  @Get()
  async list(
    @Headers('x-internal-token') token: string | undefined,
    @Query('state') stateRaw?: string,
    @Query('limit') limitRaw?: string,
    @Query('offset') offsetRaw?: string,
  ) {
    this.assertInternalToken(token);
    const parsedState = parseStateFilter(stateRaw);
    if (!parsedState.ok) {
      throw new BadRequestException({
        error: { code: 'INVALID_ARGUMENT', message: `state 非法: ${String(stateRaw)}` },
      });
    }
    const { limit, offset } = parsePaging(limitRaw, offsetRaw);
    const result = await this.sessions.listSessions({ state: parsedState.state, limit, offset });
    return { items: result.items, limit, offset, total: result.total };
  }

  @Get(':id')
  async detail(@Headers('x-internal-token') token: string | undefined, @Param('id') id: string) {
    this.assertInternalToken(token);
    const entry = await this.sessions.getSession(id);
    if (entry === null) {
      throw new NotFoundException({ error: { code: 'SESSION_NOT_FOUND', message: `会话不存在: ${id}` } });
    }
    return entry;
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @Headers('x-internal-token') token: string | undefined,
    @Param('id') id: string,
  ): Promise<void> {
    this.assertInternalToken(token);
    try {
      await this.sessions.deleteSession(id);
    } catch (error) {
      throw mapRegistryError(error);
    }
  }

  @Post(':id/resume')
  async resume(@Headers('x-internal-token') token: string | undefined, @Param('id') id: string) {
    this.assertInternalToken(token);
    try {
      const handle = await this.sessions.resumeSession(id);
      return {
        sessionId: handle.sessionId,
        engineRef: handle.engineRef,
        status: handle.status,
        resumed: true,
      };
    } catch (error) {
      throw mapRegistryError(error);
    }
  }
}

/** 服务层确定性错误 → 仓内既有 Nest 异常（错误信封 `{ error: { code, message } }`）。 */
function mapRegistryError(error: unknown): NotFoundException | ConflictException {
  if (error instanceof SessionRegistryError) {
    const body = { error: { code: error.code, message: error.message } };
    if (error.status === 404) return new NotFoundException(body);
    return new ConflictException(body);
  }
  throw error;
}
