/**
 * B29-I37 · ticker 定时循环（v2 §4.4 / D-2）：15s 一轮，扫到期项 → 发事件。
 *
 * 定位：I36 的 `DueScanner` 是「纯扫描」、I31 的 `OrgEventPublisher` 是「唯一出口」，
 * 本条把它们接成**一个进程内的循环**，并留一个手动触发的口子给演示（`ticker.controller.ts`）。
 *
 * 五条硬口径：
 *   1. **一轮不并发两遍**。循环靠 `setInterval` 驱动，扫一轮可能超过 15s（库慢、事件多）。
 *      定时器再进来时**直接跳过**（`stats.skippedOverlaps`），不排队、不叠加 ——
 *      排队会让「积压时越跑越猛」，而到期扫描本来就是幂等的，跳过一轮没有损失。
 *   2. **手动触发相反：排队而不是跳过**。演示里点了按钮就必须真跑一次，所以 `trigger='manual'`
 *      会等当前这轮结束再跑自己那轮（`chain` 串行），不会被「恰好有定时轮在跑」吞掉。
 *   3. **扫描成功后的每一条事件都必须发完**。`scan()` 里排程已经 `markFired`（库已推进），
 *      此时为了「控量」把事件截断，等于把一次已发生的触发永久丢掉 —— 所以这里**没有**发布条数上限。
 *   4. **单条发布失败不打断整轮**。`OrgEventPublisher.publish` 不抛、只回结构化结果；本条照单收下并计数
 *      （`failed` / `duplicates`），一轮里有几条发不出去不影响其余几条。重发是运维动作，
 *      不是循环自己重启一轮（重发同一 `event_id` 会被 `duplicate_window` 吸收，见 I31）。
 *   5. **`asOf` 是演示用的「拨钟」，不是作弊**。手动触发可以传一个未来时刻让排程「现在就到点」；
 *      但幂等键的右半边始终是**库里那条排程自己的 `fireAt`**（I36 的 `tick:<scheduleId>:<fireAt>`），
 *      `asOf` 只影响「谁算到期」和「重复排程推进到哪」。所以拨钟不会造出「同一排程两个键」。
 *
 * 边界：本条不扫描（I36）、不发布（I31）、不建流（I30）、不消费（I34/I43）、不做退避（I45）、
 * 不装配（I46）。纯编排，依赖全部以端口注入，测试给内存替身即可。
 */

import type { OrgEvent } from '@dsh/shared';
import { buildNatsSubject } from '@dsh/shared';
import type { OrgEventPublishResult } from '../events/publisher.js';
import type { ScanDueResult, ScanDueOptions, ScanSkipped } from './scanner.js';

/** 一轮的间隔：15s（I36 扫描 + I31 发布合起来足够便宜；也是「分钟级提醒」能接受的最大延迟）。 */
export const TICKER_INTERVAL_MS = 15_000;
/** 间隔下限：低于 1s 的循环等于忙轮询，直接拒。 */
export const TICKER_MIN_INTERVAL_MS = 1_000;
/** `asOf` 允许向未来拨的最大幅度（防手误填 `2126`）。 */
export const TICKER_MAX_ASOF_AHEAD_MS = 30 * 24 * 3600 * 1000;

/** 触发来源：`timer` = 15s 循环；`manual` = `POST /v1/ticker/fire`。 */
export type TickerTrigger = 'timer' | 'manual';

/** 扫描端口（`DueScanner` 天然满足）。 */
export interface TickerScanPort {
  scan(options?: ScanDueOptions): Promise<ScanDueResult>;
}

/** 发布端口（`OrgEventPublisher` 天然满足）。 */
export interface TickerPublishPort {
  publish(input: unknown): Promise<OrgEventPublishResult>;
}

export interface TickerLogger {
  log(message: string): void;
  warn(message: string): void;
}

/** 单条事件的发布结果（原样透出 `seq` / `duplicate`，便于演示时念出来）。 */
export interface TickerPublishEntry {
  eventId: string;
  type: string;
  /** 事件归属组织（响应用它做 org 维度收窄）。 */
  orgId: string;
  /** `schedule` = 排程到期（带 `scheduleId`/`fireAt`）；`task` = 任务到期（带 `taskId`/`dueAt`）。 */
  kind: 'schedule' | 'task';
  scheduleId?: string;
  fireAt?: string;
  taskId?: string;
  dueAt?: string;
  subject: string;
  ok: boolean;
  seq?: number;
  duplicate?: boolean;
  reason?: string;
  detail?: string;
  attempts: number;
}

export interface TickerRoundResult {
  trigger: TickerTrigger;
  /** 本轮「现在」的 ISO 时刻（定时轮 = 时钟；手动轮 = 调用方给的 `asOf` 或时钟）。 */
  scannedAt: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  /** 产出的事件条数（= schedules + tasks）。 */
  scanned: number;
  scheduleEvents: number;
  taskEvents: number;
  published: number;
  duplicates: number;
  failed: number;
  skipped: number;
  skips: ScanSkipped[];
  events: TickerPublishEntry[];
  /** false = 扫描抛错，或至少一条事件发布失败（`error` / `failed` 给出原因）。 */
  ok: boolean;
  error?: string;
}

export interface TickerSchedulerOptions {
  intervalMs?: number;
  /** 时钟（测试注入固定时间）。 */
  now?: () => Date;
  /** 默认 logger：写 console（I46 换 Nest `Logger`，接口不变）。 */
  logger?: TickerLogger;
  /** 启动后立刻跑一轮（默认否：避免每次滚动重启都打一遍库）。 */
  runOnStart?: boolean;
  /** 每轮结束回调（观测/指标用；自爆不影响循环）。 */
  onRound?: (round: TickerRoundResult) => void;
}

export interface TickerManualOptions {
  /** 拨钟：把「现在」当成这个时刻。不传 = 真实时钟。 */
  asOf?: Date;
  includeSchedules?: boolean;
  includeTasks?: boolean;
  scheduleLimit?: number;
  taskLimitPerOrg?: number;
  orgLimit?: number;
}

/** 计数器：演示与排障都靠它一眼看出「循环活着没有」。 */
export interface TickerStats {
  rounds: number;
  timerRounds: number;
  manualRounds: number;
  scanned: number;
  published: number;
  duplicates: number;
  failed: number;
  skippedOverlaps: number;
  errors: number;
  lastScannedAt: string | null;
  lastError: string | null;
}

const defaultLogger: TickerLogger = {
  log: (message: string) => console.log(message),
  warn: (message: string) => console.warn(message),
};

export class TickerScheduler {
  readonly stats: TickerStats = {
    rounds: 0,
    timerRounds: 0,
    manualRounds: 0,
    scanned: 0,
    published: 0,
    duplicates: 0,
    failed: 0,
    skippedOverlaps: 0,
    errors: 0,
    lastScannedAt: null,
    lastError: null,
  };

  readonly intervalMs: number;
  private readonly logger: TickerLogger;
  private readonly now: () => Date;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** 串行链：手动轮挂在它后面；定时轮只用来判「忙不忙」。 */
  private chain: Promise<void> = Promise.resolve();
  private busy = false;

  constructor(
    private readonly ports: { scanner: TickerScanPort; publisher: TickerPublishPort },
    private readonly options: TickerSchedulerOptions = {},
  ) {
    const interval = options.intervalMs ?? TICKER_INTERVAL_MS;
    if (!Number.isInteger(interval) || interval < TICKER_MIN_INTERVAL_MS) {
      throw new Error(
        `TickerScheduler：intervalMs 必须是 >= ${TICKER_MIN_INTERVAL_MS} 的整数（实际 ${String(options.intervalMs)}）`,
      );
    }
    this.intervalMs = interval;
    this.logger = options.logger ?? defaultLogger;
    this.now = options.now ?? (() => new Date());
  }

  /** 循环在不在跑（I46 的 `/healthz` 或管理台可以直接读）。 */
  get running(): boolean {
    return this.timer !== null;
  }

  /** 启动循环；重复调用是幂等的（不叠第二个定时器）。 */
  start(): void {
    if (this.timer !== null) {
      this.logger.warn(`[ticker] 循环已在运行（每 ${this.intervalMs}ms），忽略重复启动`);
      return;
    }
    this.timer = setInterval(() => {
      void this.runOnce('timer');
    }, this.intervalMs);
    // 不拖住进程退出：循环是附属物，不是主线程
    this.timer.unref?.();
    this.logger.log(`[ticker] 循环已启动：每 ${this.intervalMs}ms 一轮`);
    if (this.options.runOnStart === true) void this.runOnce('timer');
  }

  /** 停循环并等当前这轮收尾（滚动重启时不要把半轮丢掉）。 */
  async stop(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
      this.logger.log('[ticker] 循环已停止');
    }
    await this.chain;
  }

  /**
   * 跑一轮。
   * - `timer`：正忙时**跳过**（返回 `ok:false, error:'overlap'` 的轻量结果，不发任何东西）；
   * - `manual`：正忙时**排队**，等前一轮收尾再跑。
   * 两种都不抛异常（`scan` 抛错会折成 `ok:false` 的结果），调用方按 `ok` / `error` 决定怎么回。
   */
  async runOnce(trigger: TickerTrigger = 'manual', options: TickerManualOptions = {}): Promise<TickerRoundResult> {
    if (trigger === 'timer' && this.busy) {
      this.stats.skippedOverlaps += 1;
      const at = this.now().toISOString();
      return emptyRound(trigger, at, 'overlap');
    }

    if (trigger === 'manual') {
      const previous = this.chain;
      let release!: () => void;
      this.chain = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await this.round(trigger, options);
      } finally {
        release();
      }
    }
    return this.round(trigger, options);
  }

  private async round(trigger: TickerTrigger, options: TickerManualOptions): Promise<TickerRoundResult> {
    const asOf = resolveAsOf(options.asOf, this.now);
    const startedAt = this.now().toISOString();
    const startedMs = Date.now();
    this.busy = true;
    let scanned: ScanDueResult;
    try {
      scanned = await this.ports.scanner.scan({
        now: asOf,
        ...(options.includeSchedules === undefined ? {} : { includeSchedules: options.includeSchedules }),
        ...(options.includeTasks === undefined ? {} : { includeTasks: options.includeTasks }),
        ...(options.scheduleLimit === undefined ? {} : { scheduleLimit: options.scheduleLimit }),
        ...(options.taskLimitPerOrg === undefined ? {} : { taskLimitPerOrg: options.taskLimitPerOrg }),
        ...(options.orgLimit === undefined ? {} : { orgLimit: options.orgLimit }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.busy = false;
      this.stats.rounds += 1;
      this.stats.errors += 1;
      this.stats.lastError = message;
      this.logger.warn(`[ticker] 第 ${this.stats.rounds} 轮（${trigger}）扫描失败：${message}`);
      return {
        ...emptyRound(trigger, asOf.toISOString(), message),
        startedAt,
        finishedAt: this.now().toISOString(),
        durationMs: Date.now() - startedMs,
      };
    }

    const entries: TickerPublishEntry[] = [];
    let published = 0;
    let duplicates = 0;
    let failed = 0;
    // 事件 ↔ 到期项的对应关系由 I36 的结果给出（`eventId` 是确定性 id，天然可 join）
    const scheduleOf = new Map(scanned.schedules.map((item) => [item.eventId, item]));
    const taskOf = new Map(scanned.tasks.map((item) => [item.eventId, item]));
    for (const event of scanned.events) {
      const entry = await this.publishOne(event, scheduleOf, taskOf);
      entries.push(entry);
      if (entry.ok) {
        published += 1;
        if (entry.duplicate === true) duplicates += 1;
      } else {
        failed += 1;
      }
    }

    this.busy = false;
    const rounds = this.stats.rounds + 1;
    this.stats.rounds = rounds;
    if (trigger === 'timer') this.stats.timerRounds += 1;
    else this.stats.manualRounds += 1;
    this.stats.scanned += scanned.events.length;
    this.stats.published += published;
    this.stats.duplicates += duplicates;
    this.stats.failed += failed;
    this.stats.lastScannedAt = scanned.scannedAt;
    if (failed > 0) this.stats.lastError = `${failed} 条事件发布失败`;

    const round: TickerRoundResult = {
      trigger,
      scannedAt: scanned.scannedAt,
      startedAt,
      finishedAt: this.now().toISOString(),
      durationMs: Date.now() - startedMs,
      scanned: scanned.events.length,
      scheduleEvents: scanned.schedules.length,
      taskEvents: scanned.tasks.length,
      published,
      duplicates,
      failed,
      skipped: scanned.skipped.length,
      skips: scanned.skipped,
      events: entries,
      ok: failed === 0,
    };

    const summary =
      `[ticker] 第 ${rounds} 轮（${trigger}）asOf=${round.scannedAt} ` +
      `扫到=${round.scanned}（排程 ${round.scheduleEvents} / 任务 ${round.taskEvents}）` +
      `发布=${round.published}（重复 ${round.duplicates}）失败=${round.failed} 跳过=${round.skipped} 用时=${round.durationMs}ms`;
    if (failed === 0) this.logger.log(summary);
    else this.logger.warn(summary);
    // 演示后门：一条事件都没扫到也要看得见「循环是活的」，但不能把日志刷成噪音 ——
    // 空轮只在触发时记一行，且降级为 log（定时轮空转是常态）。
    if (round.scanned === 0 && trigger === 'manual') this.logger.log(`${summary}（本轮无到期项）`);

    try {
      this.options.onRound?.(round);
    } catch {
      // 观测自爆不影响循环
    }
    return round;
  }

  private async publishOne(
    event: OrgEvent,
    scheduleOf: Map<string, { scheduleId: string; orgId: string; fireAt: string }>,
    taskOf: Map<string, { taskId: string; orgId: string; dueAt: string }>,
  ): Promise<TickerPublishEntry> {
    const schedule = scheduleOf.get(event.event_id);
    const task = taskOf.get(event.event_id);
    const base = {
      eventId: event.event_id,
      type: event.type,
      orgId: event.org_id,
      kind: (schedule !== undefined ? 'schedule' : 'task') as 'schedule' | 'task',
      ...(schedule === undefined ? {} : { scheduleId: schedule.scheduleId, fireAt: schedule.fireAt }),
      ...(task === undefined ? {} : { taskId: task.taskId, dueAt: task.dueAt }),
    };
    try {
      const result = await this.ports.publisher.publish(event);
      if (result.ok) {
        return {
          ...base,
          subject: result.subject,
          ok: true,
          seq: result.seq,
          duplicate: result.duplicate,
          attempts: result.attempts,
        };
      }
      return {
        ...base,
        subject: safeSubject(event),
        ok: false,
        reason: result.reason,
        ...(result.detail === undefined ? {} : { detail: result.detail }),
        attempts: result.attempts,
      };
    } catch (error) {
      // publisher 约定不抛；真抛了也不能打断这一轮
      return {
        ...base,
        subject: safeSubject(event),
        ok: false,
        reason: 'publish-threw',
        detail: error instanceof Error ? error.message : String(error),
        attempts: 0,
      };
    }
  }
}

function emptyRound(trigger: TickerTrigger, scannedAt: string, error: string): TickerRoundResult {
  return {
    trigger,
    scannedAt,
    startedAt: scannedAt,
    finishedAt: scannedAt,
    durationMs: 0,
    scanned: 0,
    scheduleEvents: 0,
    taskEvents: 0,
    published: 0,
    duplicates: 0,
    failed: 0,
    skipped: 0,
    skips: [],
    events: [],
    ok: false,
    error,
  };
}

/**
 * 事件 subject 的兜底推导（发布失败时也要能告诉人「本该发去哪」）。
 * **必须**与 I31 的 `buildNatsSubject` 逐字一致（`dsh.org.<org>.<domain>.<name>`）——
 * 少一段 domain 就会让人在 `nats sub` 上白找半小时（真机冒烟里现场踩过）。
 */
function safeSubject(event: OrgEvent): string {
  try {
    return buildNatsSubject(event);
  } catch {
    return `dsh.org.${event.org_id}.${event.domain}.?`;
  }
}

function resolveAsOf(input: Date | undefined, now: () => Date): Date {
  if (input === undefined) {
    const current = now();
    if (!(current instanceof Date) || Number.isNaN(current.getTime())) {
      throw new Error('ticker.fire：时钟给出的 now 不是合法 Date');
    }
    return current;
  }
  if (!(input instanceof Date) || Number.isNaN(input.getTime())) {
    throw new Error('ticker.fire：asOf 必须是合法 Date');
  }
  return input;
}

/** `asOf` 的边界校验（控制器用它把「拨太远」挡在 400，而不是让循环去推进一堆排程）。 */
export function assertAsOfWithinRange(asOf: Date, now: Date = new Date()): void {
  const ahead = asOf.getTime() - now.getTime();
  if (ahead > TICKER_MAX_ASOF_AHEAD_MS) {
    throw new Error(
      `ticker.fire：asOf 超出允许范围（最多向未来拨 ${TICKER_MAX_ASOF_AHEAD_MS / 86_400_000} 天，实际 ${Math.round(ahead / 86_400_000)} 天）`,
    );
  }
}
