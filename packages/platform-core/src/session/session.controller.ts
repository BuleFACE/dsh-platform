import { Controller, Delete, HttpCode, Param, Post, Body, Res } from '@nestjs/common';
import { EngineError, type EngineEvent, type SessionOpenRequest, type TurnRequest } from '@dsh/shared';
import { SessionService } from './session.service.js';

interface NdjsonResponse {
  setHeader(name: string, value: string): void;
  write(chunk: string): boolean;
  end(): void;
}

/**
 * 内部会话 REST（不暴露给门户前端）：
 * - POST   /internal/sessions          open
 * - DELETE /internal/sessions/:id      close（幂等）
 * - POST   /internal/sessions/:id/turns stream（NDJSON，每行一个 EngineEvent）
 */
@Controller('internal/sessions')
export class SessionController {
  constructor(private readonly sessions: SessionService) {}

  @Post()
  async open(@Body() body: SessionOpenRequest) {
    return this.sessions.open(body);
  }

  @Delete(':id')
  @HttpCode(204)
  async close(@Param('id') id: string, @Body() body: { reason?: string } | undefined): Promise<void> {
    await this.sessions.close(id, body?.reason);
  }

  @Post(':id/turns')
  async turn(@Param('id') id: string, @Body() turn: TurnRequest, @Res() res: NdjsonResponse): Promise<void> {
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
