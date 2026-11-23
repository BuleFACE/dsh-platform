import { timingSafeEqual } from 'node:crypto';
import { Controller, Delete, Headers, HttpCode, Inject, Param, Post, Body, Query, Res, UnauthorizedException } from '@nestjs/common';
import { EngineError, type EngineEvent, type SessionOpenRequest, type TurnRequest } from '@dsh/shared';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { SessionService } from './session.service.js';

interface NdjsonResponse {
  setHeader(name: string, value: string): void;
  write(chunk: string): boolean;
  end(): void;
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
      const code = error instanceof EngineError ? error.code : 'UNKNOWN';
      const message = error instanceof Error ? error.message : String(error);
      res.write(`${JSON.stringify({ type: 'error', sessionId: id, code, message, retryable: false })}\n`);
    } finally {
      res.end();
    }
  }
}
