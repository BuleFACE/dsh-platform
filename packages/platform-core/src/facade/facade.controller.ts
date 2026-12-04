import { createHash, timingSafeEqual } from 'node:crypto';
import {
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Inject,
  Logger,
  Optional,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { buildModelList, EngineError, pipeChatCompletion, type ChatCompletionRequest, type EngineAdapter, type SseSink } from '@dsh/shared';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { ENGINE_ADAPTER } from '../engine/engine.module.js';
import { SessionService } from '../session/session.service.js';
import { WorkspaceArchiveService } from '../archive/workspace-archive.service.js';
import { FACADE_AUTH_RESULT_HEADER, type FacadeAuthOutcome, type FacadeAuthGuard } from './facade-auth.guard.js';

interface SseResponse {
  status?: number;
  setHeader(name: string, value: string): void;
  flushHeaders?(): void;
  write(chunk: string): boolean;
  end(): void;
  /** 响应是否已正常写完（writableEnded）；断连场景为 false，用于区分完成与中断 */
  writableEnded?: boolean;
  on(event: 'close' | 'finish', listener: () => void): void;
  off?(event: 'close' | 'finish', listener: () => void): void;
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
 * I17：鉴权判定交给 `FacadeAuthGuard`（`AUTH_MODE=legacy|shadow|enforce`），本类只负责
 *   「按判定放行/拒绝」与「shadow 写 `x-dsh-auth-result`」。**不传 guard = 走 I-11 原样逻辑**
 *   （`facade.controller.test.ts` 是 I-11/I-12/CR-001 的回归网，不在 I17 白名单里，不能改）。
 */
@Controller()
export class FacadeController {
  private readonly logger = new Logger('FacadeController');

  /**
   * 端点 → 该端点要求的 scope（契约 §2.2「标了 scope 要求的端点，令牌无 scope 一律 403」）。
   * 两个门面端点都只读会话产物/产能：归 `session:read`（8 词定稿里没有 `session:write`，
   * facade 也不做领域写，见回执 §五-2）。
   */
  private static readonly MODELS_SCOPES = ['session:read'] as const;
  private static readonly CHAT_SCOPES = ['session:read'] as const;

  /**
   * 收尾计数指标（内存态，供本地/内网排障观测；不暴露给出站 SSE）。
   * completed：会话正常关闭；failed：关闭链路抛错（失败已由 SessionService 落 session.close failure 审计）。
   */
  private readonly closeMetrics = { completed: 0, failed: 0 };

  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    @Inject(ENGINE_ADAPTER) private readonly adapter: EngineAdapter,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Optional() @Inject(WorkspaceArchiveService) private readonly archive?: WorkspaceArchiveService,
    @Optional() private readonly authGuard?: FacadeAuthGuard,
  ) {}

  private assertBearer(authorization: string | undefined): void {
    const token = parseBearer(authorization);
    if (!safeKeyEqual(token, this.config.facade.apiKey)) {
      throw new UnauthorizedException({ error: { code: 'UNAUTHORIZED', message: '无效的访问密钥' } });
    }
  }

  /** 判定 → 放行时返回 principal；拒绝时按 §5 抛 401/403。shadow 在此写判定头。 */
  private async authorize(
    authorization: string | undefined,
    requiredScopes: readonly string[],
    endpoint: 'models' | 'chat.completions',
    res?: { setHeader(name: string, value: string): void },
  ): Promise<string> {
    if (this.authGuard === undefined) {
      this.assertBearer(authorization);
      return this.derivePrincipal();
    }
    const guard = this.authGuard;
    const outcome = await guard.evaluate({ authorization, requiredScopes, endpoint });
    return this.settleAuth(outcome, res);
  }

  /** `GET /models` 的同步版（见 `FacadeAuthGuard.evaluateSync` 的说明：跳过 epoch，其余一样严）。 */
  private authorizeSync(
    authorization: string | undefined,
    requiredScopes: readonly string[],
    endpoint: 'models' | 'chat.completions',
    res?: { setHeader(name: string, value: string): void },
  ): string {
    if (this.authGuard === undefined) {
      this.assertBearer(authorization);
      return this.derivePrincipal();
    }
    return this.settleAuth(this.authGuard.evaluateSync({ authorization, requiredScopes, endpoint }), res);
  }

  private settleAuth(
    outcome: FacadeAuthOutcome,
    res?: { setHeader(name: string, value: string): void },
  ): string {
    if (outcome.resultHeader !== undefined) {
      // shadow：只判不拦，把结论挂到响应头（契约 §2.1 铁律 3 点名的头名）。
      res?.setHeader(FACADE_AUTH_RESULT_HEADER, outcome.resultHeader);
    }
    if (outcome.allowed) return outcome.principal;
    if (outcome.tokenDenyReason === 'scope-missing') {
      throw new ForbiddenException({
        error: {
          code: 'FORBIDDEN_POLICY',
          message: '令牌缺少该端点要求的 scope',
          details: { missing: outcome.missingScopes ?? [] },
        },
      });
    }
    if (outcome.tokenDenyReason === 'epoch-stale') {
      throw new UnauthorizedException({ error: { code: 'EPOCH_STALE', message: '令牌已被吊销' } });
    }
    throw new UnauthorizedException({ error: { code: 'UNAUTHORIZED', message: '无效的访问密钥' } });
  }

  /**
   * 审计/句柄 principal 由服务端从已鉴权上下文派生，不采信请求体里的 user 字段：
   * - 非空 API key：SHA-256 短标识（12 位 hex），不落明文 key；
   * - 本地空 key：固定 anonymous。
   */
  private derivePrincipal(): string {
    const apiKey = this.config.facade.apiKey;
    if (!apiKey) return 'anonymous';
    const digest = createHash('sha256').update(apiKey).digest('hex').slice(0, 12);
    return `key:${digest}`;
  }

  @Get('models')
  listModels(
    @Headers('authorization') authorization: string | undefined,
    @Res({ passthrough: true }) res?: { setHeader(name: string, value: string): void },
  ) {
    this.authorizeSync(authorization, FacadeController.MODELS_SCOPES, 'models', res);
    return buildModelList(this.config.facade.models, 'dsh');
  }

  @Post('chat/completions')
  async chatCompletions(@Req() req: FacadeRequest, @Res() res: SseResponse): Promise<void> {
    // I17：principal 由守卫给出——legacy/shadow 是 key 短标识（现状），enforce 是 `<act>:<sub>`。
    const principal = await this.authorize(
      req.headers['authorization'],
      FacadeController.CHAT_SCOPES,
      'chat.completions',
      res,
    );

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

    // I-12 / BLK-3：客户端断连 → abort 控制器。以响应体 `close` + `writableEnded` 为准：
    // res 关闭且响应未正常写完才判定为断连；req 上的 close/aborted 仅作冗余兜底。
    const controller = new AbortController();
    const onAbort = (): void => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onAbort);
    req.on('aborted', onAbort);

    const requestId = req.headers['x-request-id'];
    // BLK-2：principal 服务端派生；请求体 user 字段被忽略，不进入句柄/审计。
    const handle = await this.sessions.open({
      userId: principal,
      model: body.model,
      ...(typeof body.sessionId === 'string' && body.sessionId ? { sessionId: body.sessionId } : {}),
      ...(requestId ? { metadata: { requestId } } : {}),
    });

    // 会话已回传的 out/ 产物清单：随收尾帧挂到助手消息；存档读取失败不阻断对话。
    const artifacts = this.archive
      ? await this.archive.listArtifacts(handle.sessionId).catch(() => [])
      : [];

    // 经 SessionService.stream 走受审计流：turn 成败 / 客户端断连都落 session.turn 审计，
    // 不再让 facade 直连适配器绕开审计。
    const sessions = this.sessions;
    const adapter = this.adapter;
    const auditedAdapter: EngineAdapter = {
      kind: adapter.kind,
      capabilities: adapter.capabilities,
      openSession: (request) => adapter.openSession(request),
      closeSession: (sessionHandle, reason) => adapter.closeSession(sessionHandle, reason),
      async *streamTurn(sessionHandle, turn, signal) {
        yield* sessions.stream(sessionHandle.sessionId, turn, signal);
      },
    };

    try {
      await pipeChatCompletion(auditedAdapter, handle, body, sink, {
        heartbeatMs: this.config.engine.stream.heartbeatMs,
        toolCallMode: this.config.facade.toolCallMode,
        signal: controller.signal,
        artifacts,
      });
    } finally {
      res.off?.('close', onAbort);
      req.off?.('aborted', onAbort);
      // 断连归因：中断收尾记 client-aborted，正常完成记 request-completed
      const closeReason = controller.signal.aborted ? 'client-aborted' : 'request-completed';
      // CR-001：关闭失败不再 `.catch(() => undefined)` 全静默。
      // - 会话关闭失败已由 SessionService.close 落 `session.close` failure 审计（含错误码/消息）；
      // - 门面层补结构化 WARN 日志 + 收尾失败计数；只记分类错误码，不把底层异常原文写进出站 SSE；
      // - 响应已结束/已断连时不补写任何帧（沿用 I-12 口径），异常不向用户流外泄。
      try {
        await this.sessions.close(handle.sessionId, closeReason);
        this.closeMetrics.completed += 1;
      } catch (closeError) {
        this.closeMetrics.failed += 1;
        const errorCode =
          closeError instanceof EngineError
            ? closeError.code
            : closeError instanceof Error
              ? closeError.name
              : 'UNKNOWN';
        this.logger.warn(
          `会话收尾关闭失败 sessionId=${handle.sessionId} reason=${closeReason} code=${errorCode} ` +
            `metrics=${JSON.stringify(this.closeMetrics)}`,
        );
      }
    }
  }
}
