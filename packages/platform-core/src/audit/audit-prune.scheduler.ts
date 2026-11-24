import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { AuditService } from './audit.service.js';

/**
 * 审计保留期清理的进程内定时入口（受控 setInterval，不引入 @nestjs/schedule 重依赖）。
 * - 未启 PG / retentionDays<=0 / pruneIntervalHours=0 → 不启动定时器（明确 no-op）；
 * - 清理失败只记 WARN，不抛异常、不中断主流程；
 * - 生产可改用 deploy/platform-core/cronjob-audit-prune.yaml 的 CronJob 调 CLI 入口，
 *   并把 pruneIntervalHours 置 0 关闭进程内定时，避免双路重复清理（DELETE 幂等，双跑也不致错）。
 */
@Injectable()
export class AuditPruneScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('AuditPruneScheduler');
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly audit: AuditService,
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
  ) {}

  private get intervalMs(): number {
    const hours = Number(this.config.audit.pg.pruneIntervalHours);
    return Number.isFinite(hours) && hours > 0 ? hours * 3600 * 1000 : 0;
  }

  /** 清理是否可用：未启 PG 或 retentionDays<=0 时明确 no-op（与 AuditService.prune 口径一致）。 */
  private get schedulingEnabled(): boolean {
    return this.config.audit.pg.enabled && this.config.audit.pg.retentionDays > 0;
  }

  onModuleInit(): void {
    const { enabled, retentionDays, pruneIntervalHours } = this.config.audit.pg;
    if (!this.schedulingEnabled || this.intervalMs <= 0) {
      this.logger.log(
        `审计保留清理定时任务未启用（pg.enabled=${enabled}, retentionDays=${retentionDays}, pruneIntervalHours=${pruneIntervalHours}）`,
      );
      return;
    }
    this.timer = setInterval(() => {
      void this.runOnce();
    }, this.intervalMs);
    this.logger.log(
      `审计保留清理定时任务已启动：每 ${pruneIntervalHours} 小时一轮，保留 ${retentionDays} 天`,
    );
  }

  /** 手动触发一轮清理；未启用清理或并发重入时跳过，返回清理行数（失败返回 0）。 */
  async runOnce(): Promise<number> {
    if (!this.schedulingEnabled) return 0;
    if (this.running) return 0;
    this.running = true;
    try {
      const deleted = await this.audit.prune();
      if (deleted > 0) this.logger.log(`审计保留清理完成：删除 ${deleted} 行`);
      return deleted;
    } catch (error) {
      this.logger.warn(`审计保留清理失败：${String(error)}`);
      return 0;
    } finally {
      this.running = false;
    }
  }

  onModuleDestroy(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
