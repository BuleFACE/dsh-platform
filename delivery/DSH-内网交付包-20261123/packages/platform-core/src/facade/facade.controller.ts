import { Controller, Get, Inject, Post, Req, Res } from '@nestjs/common';
import { buildModelList, pipeChatCompletion, type ChatCompletionRequest, type EngineAdapter, type SseSink } from '@dsh/shared';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { ENGINE_ADAPTER } from '../engine/engine.module.js';
import { SessionService } from '../session/session.service.js';

interface SseResponse {
  status?: number;
  setHeader(name: string, value: string): void;
  flushHeaders?(): void;
  write(chunk: string): boolean;
  end(): void;
}

/**
 * OpenAI 兼容入口，供 LibreChat custom endpoint 使用。
 * 路径前缀 /v1 来自配置（facade.basePath），不在此硬编码。
 * 会话 open/close 经 SessionService 登记与审计，SSE 行为与 Phase 0 保持一致。
 */
@Controller()
export class FacadeController {
  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    @Inject(ENGINE_ADAPTER) private readonly adapter: EngineAdapter,
    @Inject(SessionService) private readonly sessions: SessionService,
  ) {}

  @Get('models')
  listModels() {
    return buildModelList(this.config.facade.models, 'dsh');
  }

  @Post('chat/completions')
  async chatCompletions(@Req() req: { body: ChatCompletionRequest; headers: Record<string, string | undefined> }, @Res() res: SseResponse): Promise<void> {
    const body = req.body;
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader('cache-control', 'no-cache, no-transform');
    res.setHeader('connection', 'keep-alive');
    res.setHeader('x-accel-buffering', 'no');
    res.flushHeaders?.();

    const sink: SseSink = {
      write: (chunk) => {
        res.write(chunk);
      },
      end: () => res.end(),
    };

    const requestId = req.headers['x-request-id'];
    const handle = await this.sessions.open({
      userId: body.user ?? 'anonymous',
      model: body.model,
      ...(requestId ? { metadata: { requestId } } : {}),
    });

    try {
      await pipeChatCompletion(this.adapter, handle, body, sink, {
        heartbeatMs: this.config.engine.stream.heartbeatMs,
        toolCallMode: this.config.facade.toolCallMode,
      });
    } finally {
      await this.sessions.close(handle.sessionId, 'request-completed').catch(() => undefined);
    }
  }
}
