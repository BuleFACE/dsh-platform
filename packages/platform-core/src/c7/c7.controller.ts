import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Inject,
  Logger,
  NotFoundException,
  Optional,
  Param,
  Query,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { AgUiProjectionPolicy } from '@dsh/shared';
import type { PlatformConfig } from '../config/config.loader.js';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import { C7Service } from './c7.service.js';
import { C7Authorizer } from './authorizer.js';
import {
  assertionFromClaims,
  C7_CLAIMS_SOURCE,
  type C7ClaimsSource,
  type C7SubjectClaims,
} from './trace.controller.js';
import {
  C7ProjectionContextError,
  C7SessionNotFoundError,
  C7SessionStore,
} from './session-store.js';
import {
  encodeSseFrame,
  encodeStateSnapshotFrame,
  serializeSseFrame,
  toOfficialAgUiEvent,
} from './wire.js';
import type {
  C7AuthResult,
  C7DeltaPage,
  C7SseResponse,
  C7StreamItem,
  C7ViewerContext,
} from './c7.types.js';

interface DeltaResponseBody {
  sessionId: string;
  events: ReturnType<typeof toOfficialAgUiEvent>[];
  cursor: number;
  canonicalSequence: number;
  nextAfterSequence: number;
  hasMore: boolean;
  resyncRequired: boolean;
}

type C7Resume =
  | { mode: 'snapshot' }
  | { mode: 'cursor'; cursor: number }
  | { mode: 'sequence'; sequence: number };

function parseCursor(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  if (!/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseLimit(value: string | undefined, fallback: number, max: number): number {
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(value)) throw new BadRequestException({ error: { code: 'INVALID_LIMIT', message: 'limit 非法' } });
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new BadRequestException({ error: { code: 'INVALID_LIMIT', message: 'limit 必须为正整数' } });
  }
  return Math.min(parsed, max);
}

/**
 * C7 只读 AG-UI 出口。
 *
 * 路由：
 * - GET /v1/sessions/:sessionId/agui/snapshot
 * - GET /v1/sessions/:sessionId/agui/events?afterCursor=|afterSequence=&limit=
 * - GET /v1/sessions/:sessionId/agui/stream（afterCursor / afterSequence / Last-Event-ID）
 *
 * afterCursor 是 AG-UI 投影投递游标（Last-Event-ID 只对应它）；
 * afterSequence 是 canonical event 序号，两者同时出现时必须指向同一位置，否则 400。
 * SSE 断连只退订 C7 内存订阅，不调用 bridge cancel、不写领域状态。
 */
@Controller('v1/sessions')
export class C7Controller {
  private readonly logger = new Logger('C7Controller');

  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    private readonly authorizer: C7Authorizer,
    private readonly store: C7SessionStore,
    private readonly service: C7Service,
    /** 已验 act token 的 claims（装配层给；不给 = 无断言，走 legacy 单 org 档）。 */
    @Optional() @Inject(C7_CLAIMS_SOURCE) private readonly claims?: C7ClaimsSource,
  ) {}

  @Get(':sessionId/agui/snapshot')
  async snapshot(
    @Headers('x-internal-token') token: string | undefined,
    @Param('sessionId') sessionId: string,
  ) {
    this.assertEnabled();
    const viewer = await this.authorizeOrThrow(sessionId, token);
    this.openAndProject(sessionId, viewer);
    return this.store.snapshot(sessionId);
  }

  @Get(':sessionId/agui/events')
  async events(
    @Headers('x-internal-token') token: string | undefined,
    @Param('sessionId') sessionId: string,
    @Query('afterSequence') afterSequence: string | undefined,
    @Query('afterCursor') afterCursor: string | undefined,
    @Query('limit') limit: string | undefined,
  ): Promise<DeltaResponseBody> {
    this.assertEnabled();
    const viewer = await this.authorizeOrThrow(sessionId, token);
    this.openAndProject(sessionId, viewer);

    const pageSize = parseLimit(
      limit,
      this.config.c7.deltaPageSize,
      this.config.c7.maxDeltaPageSize,
    );
    const hasCursor = afterCursor !== undefined && afterCursor !== '';
    const hasSequence = afterSequence !== undefined && afterSequence !== '';
    let page: C7DeltaPage;
    if (!hasCursor && !hasSequence) {
      page = this.store.delta(sessionId, 0, pageSize);
    } else if (hasCursor) {
      const cursor = this.parseAfterCursor(afterCursor!);
      if (hasSequence) {
        const sequence = this.parseAfterSequence(afterSequence!);
        const canonical = this.store.canonicalSequenceAtCursor(sessionId, cursor);
        if (canonical === undefined || canonical !== sequence) {
          throw new BadRequestException({
            error: {
              code: 'CURSOR_SEQUENCE_MISMATCH',
              message: 'afterCursor 与 afterSequence 指向不同位置',
            },
          });
        }
      }
      page = this.store.delta(sessionId, cursor, pageSize);
    } else {
      page = this.store.deltaBySequence(
        sessionId,
        this.parseAfterSequence(afterSequence!),
        pageSize,
      );
    }

    return {
      sessionId,
      events: page.events.map((event) => toOfficialAgUiEvent(event)),
      cursor: page.cursor,
      canonicalSequence: page.canonicalSequence,
      nextAfterSequence: page.nextAfterSequence,
      hasMore: page.hasMore,
      resyncRequired: page.resyncRequired,
    };
  }

  @Get(':sessionId/agui/stream')
  async stream(
    @Headers('x-internal-token') token: string | undefined,
    @Headers('last-event-id') lastEventId: string | undefined,
    @Param('sessionId') sessionId: string,
    @Query('afterSequence') afterSequence: string | undefined,
    @Query('afterCursor') afterCursor: string | undefined,
    @Res() res: C7SseResponse,
  ): Promise<void> {
    this.assertEnabled();
    const viewer = await this.authorizeOrThrow(sessionId, token);
    this.openAndProject(sessionId, viewer);
    const resume = this.resolveResume(sessionId, afterCursor, afterSequence, lastEventId);

    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader('cache-control', 'no-cache, no-transform');
    res.setHeader('connection', 'keep-alive');
    res.setHeader('x-accel-buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    let heartbeat: NodeJS.Timeout | undefined;
    let unsubscribe: (() => void) | undefined;

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (heartbeat !== undefined) clearInterval(heartbeat);
      heartbeat = undefined;
      // 仅移除 C7 订阅者；绝不触发 run cancel / 领域状态写入。
      unsubscribe?.();
      unsubscribe = undefined;
    };

    /**
     * 单帧超限不得静默丢弃并推进 cursor。这里改为：
     * 1) 发送当前状态 snapshot（带当前 cursor id）；
     * 2) 主动结束连接，让客户端从该 cursor resync/重连。
     */
    const endForResync = (): void => {
      if (closed) return;
      let snapshotFrame: string | undefined;
      try {
        const snapshot = this.store.snapshot(sessionId);
        const frame = serializeSseFrame(encodeStateSnapshotFrame(snapshot, snapshot.cursor));
        if (frame.length <= this.config.c7.maxFrameChars) snapshotFrame = frame;
      } catch {
        snapshotFrame = undefined;
      }
      cleanup();
      if (snapshotFrame !== undefined) {
        try {
          res.write(snapshotFrame);
        } catch {
          // 已决定关闭，写失败不再升级。
        }
      }
      try {
        res.end();
      } catch {
        // 同上。
      }
    };

    const writeFrame = (frame: string): void => {
      if (closed) return;
      if (frame.length > this.config.c7.maxFrameChars) {
        this.logger.warn(
          `C7 SSE frame 超限，关闭连接并要求 resync session=${sessionId} chars=${frame.length}`,
        );
        endForResync();
        return;
      }
      try {
        res.write(frame);
      } catch {
        cleanup();
      }
    };

    const writeItem = (item: C7StreamItem): void => {
      if (closed) return;
      if (item.kind === 'resync') {
        writeFrame(serializeSseFrame(encodeStateSnapshotFrame(item.snapshot, item.snapshot.cursor)));
      } else {
        writeFrame(serializeSseFrame(encodeSseFrame(item.event, item.cursor)));
      }
    };

    const install = (unsubscribeFn: () => void): void => {
      if (closed) {
        unsubscribeFn();
        return;
      }
      unsubscribe = unsubscribeFn;
    };

    res.on('close', cleanup);
    res.on('error', cleanup);

    if (resume.mode === 'snapshot') {
      // 没有可用 cursor：先给全量 snapshot，再从当前游标转 live，不重放历史。
      const snapshot = this.store.snapshot(sessionId);
      writeFrame(serializeSseFrame(encodeStateSnapshotFrame(snapshot, snapshot.cursor)));
      if (closed) return;
      install(
        this.store.subscribe(sessionId, snapshot.cursor, writeItem, {
          sendInitialResync: false,
        }),
      );
    } else if (resume.mode === 'cursor') {
      // cursor 有效则补 backlog；过期/缺口由 store 发 snapshot(resync)。
      install(this.store.subscribe(sessionId, resume.cursor, writeItem));
    } else {
      // afterSequence 只按 canonical sequence 回放，不把 Last-Event-ID 混入。
      install(this.store.subscribeAfterSequence(sessionId, resume.sequence, writeItem));
    }

    if (closed) return;
    if (this.config.c7.heartbeatMs > 0) {
      heartbeat = setInterval(() => {
        if (closed) return;
        try {
          res.write(': ping\n\n');
        } catch {
          cleanup();
        }
      }, this.config.c7.heartbeatMs);
      heartbeat.unref?.();
    }
  }

  private resolveResume(
    sessionId: string,
    afterCursor: string | undefined,
    afterSequence: string | undefined,
    lastEventId: string | undefined,
  ): C7Resume {
    const hasCursor = afterCursor !== undefined && afterCursor !== '';
    const hasSequence = afterSequence !== undefined && afterSequence !== '';
    if (hasCursor) {
      const cursor = this.parseAfterCursor(afterCursor!);
      if (hasSequence) {
        const sequence = this.parseAfterSequence(afterSequence!);
        const canonical = this.store.canonicalSequenceAtCursor(sessionId, cursor);
        if (canonical === undefined || canonical !== sequence) {
          throw new BadRequestException({
            error: {
              code: 'CURSOR_SEQUENCE_MISMATCH',
              message: 'afterCursor 与 afterSequence 指向不同位置',
            },
          });
        }
      }
      return { mode: 'cursor', cursor };
    }
    if (hasSequence) {
      return { mode: 'sequence', sequence: this.parseAfterSequence(afterSequence!) };
    }
    // Last-Event-ID 只对应投影 cursor；非法/缺失时回退全量 snapshot。
    const fromHeader = parseCursor(lastEventId);
    return fromHeader === undefined ? { mode: 'snapshot' } : { mode: 'cursor', cursor: fromHeader };
  }

  private parseAfterCursor(value: string): number {
    const cursor = parseCursor(value);
    if (cursor === undefined) {
      throw new BadRequestException({
        error: { code: 'INVALID_CURSOR', message: 'afterCursor 非法' },
      });
    }
    return cursor;
  }

  private parseAfterSequence(value: string): number {
    const sequence = parseCursor(value);
    if (sequence === undefined) {
      throw new BadRequestException({
        error: { code: 'INVALID_SEQUENCE', message: 'afterSequence 非法' },
      });
    }
    return sequence;
  }

  private assertEnabled(): void {
    if (!this.service.enabled) {
      throw new NotFoundException({ error: { code: 'C7_DISABLED', message: 'C7 未启用' } });
    }
  }

  private async authorizeOrThrow(sessionId: string, token: string | undefined): Promise<C7ViewerContext> {
    // I48：断言载体 = 已验 claims（不新增 HTTP 头）；没有 claims 时第三参不传，legacy 路径不变。
    const assertion = assertionFromClaims(this.readClaims());
    const result: C7AuthResult = await this.authorizer.authorize(
      sessionId,
      token,
      assertion === undefined ? undefined : assertion,
    );
    if (result.allowed) return result.viewer;
    const body = { error: { code: result.code, message: result.message } };
    if (result.status === 401) throw new UnauthorizedException(body);
    if (result.status === 403) throw new ForbiddenException(body);
    throw new NotFoundException(body);
  }

  /** claims 源异常时按"没有断言"处理（回落 legacy 档，不拿半截信息放行）。 */
  private readClaims(): C7SubjectClaims | undefined {
    if (this.claims === undefined) return undefined;
    try {
      return this.claims();
    } catch {
      return undefined;
    }
  }

  private openAndProject(sessionId: string, viewer: C7ViewerContext): void {
    this.store.openSession(sessionId);
    try {
      this.store.ensureProjection(sessionId, { orgId: viewer.orgId, principal: viewer.principal }, this.policy());
    } catch (error) {
      if (error instanceof C7SessionNotFoundError) {
        throw new NotFoundException({ error: { code: 'SESSION_NOT_FOUND', message: '会话不存在' } });
      }
      if (error instanceof C7ProjectionContextError) {
        throw new ForbiddenException({ error: { code: 'SESSION_FORBIDDEN', message: '会话投影上下文不匹配' } });
      }
      throw error;
    }
  }

  private policy(): AgUiProjectionPolicy {
    const c7 = this.config.c7;
    return {
      maxSensitivity: 'sensitive',
      includeThinking: false,
      allowMissingOrgId: false,
      requirePrincipal: true,
      allowSystemPrincipal: true,
      allowedToolNames: c7.allowedToolNames,
      defaultAllowedArgumentKeys: c7.allowedArgumentKeys,
      maxArgumentChars: 8 * 1024,
      maxResultChars: 4 * 1024,
      maxTextChars: 32 * 1024,
    };
  }
}
