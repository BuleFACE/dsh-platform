import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { PlatformConfig } from '../config/config.loader.js';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import { normalizeCanonicalEvent } from './normalize.js';
import type {
  C7CatchUpSource,
  C7EventSource,
  C7NormalizeResult,
  C7NormalizedEvent,
  C7SourceContext,
  C7SourceMessage,
} from './c7.types.js';
import { C7SessionStore } from './session-store.js';
import { C7_CATCH_UP_SOURCE, C7_EVENT_SOURCE } from './tokens.js';

/**
 * C7 ingest/reconcile 服务。
 *
 * - NATS 只读消费 → normalize → 内存 store；
 * - sequence 缺口只标记 resync 并异步 catch-up，绝不静默跳号；
 * - NATS consumer reset / 连接错误时标记全部 session 并重新 catch-up；
 * - 绝不 publish、绝不调用 engine/bridge 的 run 控制接口。
 */
@Injectable()
export class C7Service implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('C7');
  private readonly catchUpInFlight = new Set<string>();
  private readonly catchUpQueued = new Set<string>();
  private readonly warned = new Set<string>();
  private shuttingDown = false;
  private restartTimer: NodeJS.Timeout | undefined;
  private restartAttempt = 0;

  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    private readonly store: C7SessionStore,
    @Inject(C7_EVENT_SOURCE) private readonly source: C7EventSource,
    @Inject(C7_CATCH_UP_SOURCE) private readonly catchUp: C7CatchUpSource,
  ) {}

  get enabled(): boolean {
    return this.config.c7?.enabled === true;
  }

  async onModuleInit(): Promise<void> {
    if (!this.enabled) {
      this.logger.log('C7 未启用（c7.enabled=false）');
      return;
    }
    if (this.config.c7.nats.url === '') {
      throw new Error('c7.nats.url 为空');
    }
    try {
      await this.startSource();
      this.logger.log(
        `C7 已启动：stream=${this.config.c7.nats.stream} subject=${this.config.c7.nats.subjectPrefix}.>`,
      );
    } catch (error) {
      this.logger.error(`C7 启动失败：${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    if (this.restartTimer !== undefined) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    await this.source.close();
  }

  private async startSource(): Promise<void> {
    await this.source.start(
      (message) => this.handleSourceMessage(message),
      {
        onError: (error) => this.handleSourceError(error),
        onReset: (reason) => this.handleSourceReset(reason),
      },
    );
  }

  /**
   * 单条 NATS 消息入口（public 便于定向测试注入）。失败只记录脱敏 reason，
   * 不把原始 payload 写日志，也不构造匿名/默认身份。
   *
   * 毒消息隔离：normalize 失败但能安全取得 sessionId+sequence 时，只 quarantine
   * 该 sequence；后续合法消息仍继续消费，整个 NATS source 不重启。
   */
  handleSourceMessage(message: C7SourceMessage): void {
    try {
      const normalized = normalizeCanonicalEvent(message, this.sourceContext());
      if (!normalized.ok) {
        this.handleNormalizationFailure(normalized);
        return;
      }
      for (const warning of normalized.value.warnings) {
        this.logWarningOnce(normalized.value.event.sessionId, warning);
      }
      const outcome = this.store.ingest(normalized.value);
      if (outcome.status === 'gap') this.scheduleCatchUp(normalized.value.event.sessionId);
    } catch {
      // 任何单条消息异常都不能冒泡到 NATS consumer；否则会触发整源重连。
      this.logger.error('C7 dropped event reason=ingest-exception');
    }
  }

  private handleNormalizationFailure(result: Extract<C7NormalizeResult, { ok: false }>): void {
    this.logger.warn(
      `C7 dropped event reason=${result.reason}` +
        (result.sequence !== undefined ? ` sequence=${result.sequence}` : ''),
    );
    if (result.sessionId === undefined || result.sequence === undefined) return;
    // subject 与 body 冲突时无法判定真实 session，不能据此 quarantine。
    if (result.reason === 'session-id-subject-mismatch' || result.reason === 'invalid-subject') {
      return;
    }
    try {
      this.store.markPoison(result.sessionId, result.sequence, result.reason);
    } catch {
      this.logger.error('C7 poison quarantine failed reason=store-exception');
    }
  }

  private sourceContext(): C7SourceContext {
    return {
      trustedOrgId: this.config.c7.orgId,
      subjectPrefix: this.config.c7.nats.subjectPrefix,
    };
  }

  private logWarningOnce(sessionId: string, warning: string): void {
    const key = `${sessionId}:${warning}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    if (this.warned.size > 10_000) {
      const first = this.warned.values().next().value;
      if (typeof first === 'string') this.warned.delete(first);
    }
    this.logger.warn(`C7 normalize warning session=${sessionId} warning=${warning}`);
  }

  private handleSourceError(error: Error): void {
    if (this.shuttingDown) return;
    this.logger.error(`C7 NATS source error：${error.message}`);
    this.store.markAllResync('nats-source-error');
    for (const sessionId of this.store.sessionIds()) this.scheduleCatchUp(sessionId);
    this.scheduleRestart();
  }

  private handleSourceReset(reason: string): void {
    if (this.shuttingDown) return;
    this.logger.warn(`C7 NATS consumer reset：${reason}`);
    this.store.markAllResync(`source-reset:${reason}`);
    for (const sessionId of this.store.sessionIds()) this.scheduleCatchUp(sessionId);
  }

  private scheduleRestart(): void {
    if (this.shuttingDown || this.restartTimer !== undefined) return;
    const delay = Math.min(30_000, 500 * 2 ** Math.min(this.restartAttempt, 6));
    this.restartAttempt += 1;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void this.restartSource();
    }, delay);
    this.restartTimer.unref?.();
  }

  private async restartSource(): Promise<void> {
    if (this.shuttingDown) return;
    try {
      await this.source.close();
      await this.startSource();
      this.restartAttempt = 0;
      this.logger.log('C7 NATS source 已重连，开始 catch-up');
      this.store.markAllResync('source-restarted');
      for (const sessionId of this.store.sessionIds()) this.scheduleCatchUp(sessionId);
    } catch (error) {
      this.logger.error(`C7 NATS source 重连失败：${error instanceof Error ? error.message : String(error)}`);
      this.scheduleRestart();
    }
  }

  private scheduleCatchUp(sessionId: string): void {
    if (this.catchUpInFlight.has(sessionId)) {
      this.catchUpQueued.add(sessionId);
      return;
    }
    this.catchUpInFlight.add(sessionId);
    void this.runCatchUp(sessionId);
  }

  private async runCatchUp(sessionId: string): Promise<void> {
    try {
      do {
        this.catchUpQueued.delete(sessionId);
        const result = await this.catchUp.fetchSession(sessionId);
        if (result.error !== undefined || !result.complete) {
          this.logger.warn(
            `C7 catch-up 未证明补齐：session=${sessionId} error=${result.error ?? 'none'} hasMore=${result.hasMore} count=${result.messages.length}`,
          );
        }
        const normalized: C7NormalizedEvent[] = [];
        for (const message of result.messages) {
          try {
            const normalizedResult = normalizeCanonicalEvent(message, this.sourceContext());
            if (normalizedResult.ok) {
              normalized.push(normalizedResult.value);
            } else {
              this.handleNormalizationFailure(normalizedResult);
            }
          } catch {
            // 单条毒消息隔离；catch-up 其余消息继续。
            this.logger.warn('C7 catch-up dropped message reason=normalize-exception');
          }
        }
        const outcome = this.store.ingestCatchUp(
          sessionId,
          normalized,
          result.complete && result.error === undefined,
        );
        if (outcome.status === 'resyncing') {
          this.logger.warn(
            `C7 catch-up 未补齐：session=${sessionId} expected=${outcome.expectedSequence} last=${outcome.canonicalSequence}`,
          );
        }
      } while (this.catchUpQueued.has(sessionId));
    } catch {
      this.logger.error(`C7 catch-up 失败：session=${sessionId} reason=catch-up-exception`);
    } finally {
      this.catchUpInFlight.delete(sessionId);
      if (this.catchUpQueued.has(sessionId)) this.scheduleCatchUp(sessionId);
    }
  }

  /** 定向测试/排障入口：按需从 NATS 重新拉取某 session。 */
  async catchUpSession(sessionId: string): Promise<void> {
    this.scheduleCatchUp(sessionId);
    // 等待当前轮次完成（不等待后续 queued 轮，避免测试挂起）。
    while (this.catchUpInFlight.has(sessionId)) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}
