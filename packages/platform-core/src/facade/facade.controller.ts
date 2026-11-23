import { timingSafeEqual } from 'node:crypto';
import { Controller, Get, Headers, Inject, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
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

interface FacadeRequest {
  body: ChatCompletionRequest;
  headers: Record<string, string | undefined>;
  on(event: 'close' | 'aborted', listener: () => void): void;
  off?(event: 'close' | 'aborted', listener: () => void): void;
}

/**
 * 常量时间比较：先对齐长度（不等长直接 false，避免 timingSafeEqual 抛错）；
 * 配置侧密钥为空时 fail-closed 返回 false（空密钥策略由启动守卫兜底，运行时不放行）。
 */
function safeKeyEqual(provided: string | undefined, expected: string): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 解析 `Authorization: Bearer <key>`。
 * 严格口径：scheme 大小写不敏感（HTTP scheme 本不区分大小写）；必须恰好两段（一个空白分隔），
 * token 不二次 trim；缺头 / 格式错 / 值错统一 401。
 */
function parseBearer(authorization: string | undefined): string | undefined {
  if (!authorization) return undefined;
  const parts = authorization.trim().split(/\s+/);
  if (parts.length !== 2) return undefined;
  const [scheme, token] = parts;
  if (scheme?.toLowerCase() !== 'bearer') return undefined;
  return token;
}

/**
 * OpenAI 兼容入口，供 LibreChat custom endpoint 使用。
 * 路径前缀 /v1 来自配置（facade.basePath），不在此硬编码。
 * 会话 open/close 经 SessionService 登记与审计，SSE 行为与 Phase 0 保持一致。
 *
 * I-11：models / chat/completions 两个门面入口校验 `Authorization: Bearer <facade.apiKey>`；
 * internal 端点本轮不加 Bearer（I-11 internal 部分未修）。
 * I-12：订阅请求 close/aborted，建 AbortController 传入适配器；断连即中止引擎流，
 * 已断连不再向响应补写 error/finish。
 */
@Controller()
export class FacadeController {
  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    @Inject(ENGINE_ADAPTER) private readonly adapter: EngineAdapter,
    @Inject(SessionService) private readonly sessions: SessionService,
  ) {}

  private assertBearer(authorization: string | undefined): void {
    const token = parseBearer(authorization);
    if (!safeKeyEqual(token, this.config.facade.apiKey)) {
      throw new UnauthorizedException({ error: { code: 'UNAUTHORIZED', message: '无效的访问密钥' } });
    }
  }

  @Get('models')
  listModels(@Headers('authorization') authorization: string | undefined) {
    this.assertBearer(authorization);
    return buildModelList(this.config.facade.models, 'dsh');
  }

  @Post('chat/completions')
  async chatCompletions(@Req() req: FacadeRequest, @Res() res: SseResponse): Promise<void> {
    this.assertBearer(req.headers['authorization']);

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

    // I-12：客户端断连（close / aborted）→ abort 控制器，适配器据此取消 reader、终止 fetch 流。
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    req.on('close', onAbort);
    req.on('aborted', onAbort);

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
        signal: controller.signal,
      });
    } finally {
      req.off?.('close', onAbort);
      req.off?.('aborted', onAbort);
      await this.sessions.close(handle.sessionId, 'request-completed').catch(() => undefined);
    }
  }
}
