import { createHash, timingSafeEqual } from 'node:crypto';
import { BadRequestException, Controller, Get, Headers, Inject, Logger, Optional, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { buildModelList, EngineError, pipeChatCompletion, type ChatCompletionRequest, type EngineAdapter, type JsonObject, type SseSink } from '@dsh/shared';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { ENGINE_ADAPTER } from '../engine/engine.module.js';
import { SessionService } from '../session/session.service.js';
import { WorkspaceArchiveService } from '../archive/workspace-archive.service.js';
import { AuditService } from '../audit/audit.service.js';
import { PresetRegistryService } from '../presets/preset-registry.service.js';
import { PRESET_ALIAS_PREFIX, type ResolvedPreset } from '../presets/preset.types.js';
import { userPrincipal } from '../session/principal.js';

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
 */
@Controller()
export class FacadeController {
  private readonly logger = new Logger('FacadeController');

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
    @Optional() @Inject(PresetRegistryService) private readonly registry?: PresetRegistryService,
    @Optional() @Inject(AuditService) private readonly audit?: AuditService,
  ) {}

  private assertBearer(authorization: string | undefined): void {
    const token = parseBearer(authorization);
    if (!safeKeyEqual(token, this.config.facade.apiKey)) {
      throw new UnauthorizedException({ error: { code: 'UNAUTHORIZED', message: '无效的访问密钥' } });
    }
  }

  /**
   * 审计/句柄 principal 派生（归一函数，集中在一处，不在各处拼字符串）：
   * - 请求体 `user` 非空 → `user:<id>`（LibreChat 上送的用户标识，**优先**）；
   * - 无 `user`：非空 API key → SHA-256 短标识 `key:<hash>`，不落明文 key；
   * - 本地空 key：固定 `anonymous`。
   */
  private derivePrincipal(body: { user?: string }): string {
    const bodyUser = typeof body.user === 'string' ? body.user.trim() : '';
    if (bodyUser) return userPrincipal(bodyUser);
    const apiKey = this.config.facade.apiKey;
    if (!apiKey) return 'anonymous';
    const digest = createHash('sha256').update(apiKey).digest('hex').slice(0, 12);
    return `key:${digest}`;
  }

  @Get('models')
  listModels(@Headers('authorization') authorization: string | undefined) {
    this.assertBearer(authorization);
    const base = buildModelList(this.config.facade.models, 'dsh');
    const presets = this.registry?.listPublicPresets() ?? [];
    if (presets.length === 0) return base;
    const contextByModel = new Map(this.config.facade.models.map((m) => [m.id, m.contextLength]));
    const data = [
      ...base.data,
      ...presets.map((preset) => ({
        id: preset.modelId,
        object: 'model' as const,
        owned_by: 'dsh',
        created: 0,
        ...(contextByModel.get(preset.model) ? { context_length: contextByModel.get(preset.model) } : {}),
      })),
    ];
    return { object: 'list' as const, data };
  }

  /** GET /v1/presets：用户侧预设清单（仅 enabled；Bearer facade.apiKey）。 */
  @Get('presets')
  listPresets(@Headers('authorization') authorization: string | undefined) {
    this.assertBearer(authorization);
    return { presets: this.registry?.listPublicPresets() ?? [] };
  }

  /** GET /v1/plugins：用户侧插件注册表（含运行时 globallyEnabled；Bearer facade.apiKey）。 */
  @Get('plugins')
  listPlugins(@Headers('authorization') authorization: string | undefined) {
    this.assertBearer(authorization);
    return { plugins: this.registry?.listPublicPlugins() ?? [] };
  }

  /**
   * 预设解析：`preset_id` 字段优先，其次模型别名 `dsh-preset-<id>`；
   * 显式指向未知 / 未启用预设 → 400 INVALID_PRESET；不带预设返回 null（行为与基线逐字节一致）。
   */
  /** 门户自定义字段（shared 类型待随 @dsh/shared 下次构建同步；此处本地扩展，避免依赖旧 d.ts）。 */
  private resolvePreset(body: ChatCompletionRequest & { preset_id?: string; conversation_id?: string }): ResolvedPreset | null {
    if (!this.registry) return null;
    const byBody = this.registry.resolveByBody(body.preset_id);
    if (byBody) return byBody;
    const byAlias = this.registry.resolveByAlias(body.model);
    if (byAlias) return byAlias;

    if (typeof body.preset_id === 'string' && body.preset_id.trim() !== '') {
      throw new BadRequestException({
        error: { code: 'INVALID_PRESET', message: `预设不存在或未启用：${body.preset_id.trim()}` },
      });
    }
    if (typeof body.model === 'string' && body.model.startsWith(PRESET_ALIAS_PREFIX)) {
      throw new BadRequestException({
        error: { code: 'INVALID_PRESET', message: `预设别名不存在或未启用：${body.model}` },
      });
    }
    return null;
  }

  @Post('chat/completions')
  async chatCompletions(@Req() req: FacadeRequest, @Res() res: SseResponse): Promise<void> {
    this.assertBearer(req.headers['authorization']);

    const body = req.body as ChatCompletionRequest & { preset_id?: string; conversation_id?: string };
    // 预设解析必须在响应头刷出之前完成：未知 / 未启用预设的 400 拒绝需要可改写状态码。
    const resolved = this.resolvePreset(body);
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
    // 预设解析结果见上（刷头前完成）；不带预设时 open 入参与基线一致。
    const openModel = resolved ? resolved.preset.model : body.model;
    // 主体派生：优先请求体 user，回落 key 哈希；open 句柄与审计 actor 用同一主体。
    const principal = this.derivePrincipal(body);
    const metadata: JsonObject = { ...(requestId ? { requestId } : {}) };
    if (typeof body.conversation_id === 'string' && body.conversation_id.trim() !== '') {
      metadata.conversation_id = body.conversation_id.trim();
    }
    if (resolved) {
      metadata.presetId = resolved.preset.presetId;
      metadata.fourlibScope = resolved.preset.fourlibScope;
      metadata.presetTools = resolved.preset.tools;
    }
    // BLK-2：principal 服务端派生（见上）；请求体 user 作为主体来源之一，进入句柄/审计。
    const handle = await this.sessions.open({
      userId: principal,
      model: openModel,
      ...(resolved?.preset.systemPrompt ? { systemPrompt: resolved.preset.systemPrompt } : {}),
      ...(typeof body.sessionId === 'string' && body.sessionId ? { sessionId: body.sessionId } : {}),
      metadata,
    });

    if (resolved) {
      await this.audit?.record({
        actor: principal,
        scope: 'user',
        action: 'preset.apply',
        resourceType: 'session',
        resourceId: handle.sessionId,
        sessionId: handle.sessionId,
        ...(requestId ? { requestId } : {}),
        status: 'success',
        payload: {
          presetId: resolved.preset.presetId,
          model: resolved.preset.model,
          source: resolved.source,
          fourlibScope: resolved.preset.fourlibScope,
          tools: resolved.preset.tools,
        },
      });
      this.logger.log(
        `preset.apply presetId=${resolved.preset.presetId} sessionId=${handle.sessionId} source=${resolved.source}`,
      );
    }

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
