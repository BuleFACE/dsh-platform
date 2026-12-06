/**
 * B29-I45 · 退避重试 + 死信 + 每小时唤醒上限（v2 §4.2 / G6）。
 *
 * 位置：I43 的唤醒循环负责「谁该醒、醒完怎么 ack」，I44 的 `WakeRunner` 负责「醒的时候干什么」。
 * 本条补的是两者之间**关于失败的那一套**：醒失败了下次什么时候再试、试到第几次放弃、放弃了怎么留痕、
 * 以及「一个组织一小时最多醒几次」这道防雪崩的闸。
 *
 * 四条硬口径：
 *   1. **`wake_log` 不加唯一约束，重试靠多行表达**（契约 §7.2 定死）。所以「第 2 次尝试」不是 update 老行，
 *      而是 `start()` 一条新行；「放弃」也不是把失败行改成别的，而是**再写一条 `outcome='dead'` 的行**。
 *      这样 `wake_log.listByTrigger()` 天然就是一条重试链：`failed → failed → ok` 或 `failed ×N → dead`。
 *   2. **退避是「指数 + 抖动 + 封顶」**：`base * factor^(n-1) * (1 ± jitter)`，封顶 `maxDelayMs`。
 *      抖动是必须的——一轮里 N 个 org 同时失败，没有抖动就会在同一毫秒一起回来把库再打一次。
 *   3. **决策只看三件事**：`retryable`（I43/I44 给的语义）、已试次数、上限。`retryable:false` 是「重试也不会好」
 *      （参数错、组织不存在、权限拒绝），**立刻死信**，不浪费 `max_deliver` 的次数。
 *   4. **每小时上限是「算出来的」，不是「记出来的」**：`wake_log.started_at` 已经是唯一真相，
 *      按 `listByOrg(orgId, limit)` 取最近 N 条再筛窗口即可，不引入计数表（也就不会出现「计数表和日志不一致」）。
 *      超出上限时给 `retryAfterMs`（到窗口滑出的时间），由调用方决定延后还是干脆不下发。
 *
 * 时间一律走 `toEpoch()` 归一：`pg` 的 `timestamptz` 运行时是 `Date`，仓储的 TS 类型却写 `string`，
 * 直接拼会得到随进程时区变化的串（I36 真机踩过）。本条所有对外的时间都是 **ISO8601 毫秒 + `Z`**（契约 §7.1）。
 *
 * 边界：本条不消费（I34/I43）、不执行唤醒（I44）、不建表（I42 已有 `wake_log`）、不改 `wake-loop.ts`、
 * 不装配模块（I46）。是**纯策略库**：给 I44/I46 用，未接线前不改变任何现有运行行为。
 */

import type { WakeLogRepository } from './wake-log.repository.js';

/* ───────────────────────────── 常量 ───────────────────────────── */

/** 首次退避：1s（够快，不至于让人以为没重试；又不至于把刚挂的依赖再打一次）。 */
export const DEFAULT_BACKOFF_BASE_MS = 1_000;
/** 指数因子：1s → 2s → 4s → 8s … */
export const DEFAULT_BACKOFF_FACTOR = 2;
/** 封顶 60s：再长就该由「每小时上限」和人工介入来管，而不是让队列挂着。 */
export const DEFAULT_BACKOFF_MAX_MS = 60_000;
/** 抖动幅度（±20%）：防「同批失败同一毫秒一起回来」。 */
export const DEFAULT_BACKOFF_JITTER = 0.2;
/** 默认最多试 5 次（含首次）：1s/2s/4s/8s 四段退避，第 5 次失败即死信。 */
export const DEFAULT_MAX_WAKE_ATTEMPTS = 5;
/** 默认每小时每组织最多 20 次唤醒：15s 一轮的 ticker 在最坏情况下也不该把模型打穿。 */
export const DEFAULT_MAX_WAKES_PER_HOUR = 20;
/** 窗口长度：1 小时（滚动窗口，不是自然小时——自然小时会在整点出现双倍突发）。 */
export const DEFAULT_WAKE_WINDOW_MS = 3_600_000;

/* ───────────────────────────── 时间归一 ───────────────────────────── */

/**
 * 任意时间表示 → 毫秒。`Date`（pg 运行时）与 ISO 字符串都吃；非法直接抛（不静默变 `NaN` 比较）。
 * 这是本条唯一允许读时间的地方，别处一律用它的结果。
 */
export function toEpoch(value: string | Date | number, field: string): number {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (Number.isNaN(ms)) throw new Error(`backoff：${field} 是非法 Date`);
    return ms;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`backoff：${field} 是非法数字（${String(value)}）`);
    return value;
  }
  const ms = new Date(value).getTime();
  if (Number.isNaN(ms)) throw new Error(`backoff：${field} 不是合法时刻（${String(value)}）`);
  return ms;
}

/** 毫秒 → ISO8601 毫秒 + `Z`（契约 §7.1 唯一允许的外形）。 */
export function toIsoString(ms: number, field = 'time'): string {
  if (!Number.isFinite(ms)) throw new Error(`backoff：${field} 不是合法毫秒（${String(ms)}）`);
  return new Date(ms).toISOString();
}

function iso(value: string | Date | number, field: string): string {
  return toIsoString(toEpoch(value, field), field);
}

/* ───────────────────────────── 退避 ───────────────────────────── */

export interface BackoffOptions {
  baseMs?: number;
  factor?: number;
  maxDelayMs?: number;
  /** ±比例；0 = 不抖动（只给测试用，生产别关）。 */
  jitter?: number;
  /** 抖动随机源（测试注入固定值）。 */
  random?: () => number;
}

export interface BackoffTiming {
  /** 第几次重试（1 起；1 = 首次失败后的那次）。 */
  attempt: number;
  delayMs: number;
  /** 下次该试的时刻（ISO8601 毫秒 + Z）。 */
  retryAt: string;
}

function assertBackoff(options: BackoffOptions): Required<Omit<BackoffOptions, 'random'>> {
  const baseMs = options.baseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const factor = options.factor ?? DEFAULT_BACKOFF_FACTOR;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_BACKOFF_MAX_MS;
  const jitter = options.jitter ?? DEFAULT_BACKOFF_JITTER;
  if (!Number.isInteger(baseMs) || baseMs < 1) throw new Error(`backoff：baseMs 必须是 >=1 的整数（实际 ${String(options.baseMs)}）`);
  if (!(factor > 1)) throw new Error(`backoff：factor 必须 >1（实际 ${String(options.factor)}）`);
  if (!Number.isInteger(maxDelayMs) || maxDelayMs < baseMs) {
    throw new Error(`backoff：maxDelayMs 必须 >= baseMs 的整数（实际 ${String(options.maxDelayMs)}）`);
  }
  if (!(jitter >= 0 && jitter < 1)) throw new Error(`backoff：jitter 必须在 [0,1)（实际 ${String(options.jitter)}）`);
  return { baseMs, factor, maxDelayMs, jitter };
}

/**
 * 第 `attempt` 次重试前该等多久（毫秒，整数）。
 * 抖动只**向下**收：`delay = 指数 * (1 - jitter/2 + random*jitter)`，永远不超过封顶值。
 */
export function backoffDelayMs(attempt: number, options: BackoffOptions = {}): number {
  const { baseMs, factor, maxDelayMs, jitter } = assertBackoff(options);
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error(`backoff：attempt 必须是 >=1 的整数（实际 ${String(attempt)}）`);
  }
  const exponential = baseMs * Math.pow(factor, attempt - 1);
  const random = options.random ?? Math.random;
  const jittered = exponential * (1 - jitter / 2 + random() * jitter);
  return Math.min(maxDelayMs, Math.max(1, Math.round(jittered)));
}

/** 退避 + 绝对时刻（两者一起给，调用方不用自己再算一遍时区）。 */
export function backoffTiming(attempt: number, now: Date | number | string = Date.now(), options: BackoffOptions = {}): BackoffTiming {
  const delayMs = backoffDelayMs(attempt, options);
  const base = toEpoch(now, 'now');
  return { attempt, delayMs, retryAt: toIsoString(base + delayMs, 'retryAt') };
}

/* ───────────────────────────── 重试决策 ───────────────────────────── */

/** 失败的性质：`permanent` 立刻死信；`transient` 走退避；`rate-limited` 只出现在上限闸，不走这里。 */
export type WakeFailureKind = 'transient' | 'permanent';

export interface RetryDecisionInput {
  /** 已经试过几次（含这次刚失败的）。1 = 第一次尝试失败。 */
  attemptsMade: number;
  /** 最多几次（含首次），默认 5。 */
  maxAttempts?: number;
  /** 失败方给的语义；缺省按 `transient`。`false` = 重试也不会好。 */
  retryable?: boolean;
  kind?: WakeFailureKind;
  now?: Date | number | string;
  backoff?: BackoffOptions;
}

export type RetryDecision =
  | ({ action: 'retry'; attemptsMade: number; maxAttempts: number } & BackoffTiming)
  | { action: 'dead'; attemptsMade: number; maxAttempts: number; reason: 'permanent' | 'exhausted'; deadAt: string };

/**
 * 该不该再试。三条短路，顺序不能换：
 *   ① `retryable === false` 或 `kind === 'permanent'` → dead(permanent)，**不看次数**；
 *   ② 次数到顶 → dead(exhausted)；
 *   ③ 其余 → retry，带退避。
 */
export function decideRetry(input: RetryDecisionInput): RetryDecision {
  const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_WAKE_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`backoff：maxAttempts 必须是 >=1 的整数（实际 ${String(input.maxAttempts)}）`);
  }
  if (!Number.isInteger(input.attemptsMade) || input.attemptsMade < 1) {
    throw new Error(`backoff：attemptsMade 必须是 >=1 的整数（实际 ${String(input.attemptsMade)}）`);
  }
  const now = input.now ?? Date.now();
  const deadAt = iso(now, 'deadAt');

  if (input.retryable === false || input.kind === 'permanent') {
    return { action: 'dead', attemptsMade: input.attemptsMade, maxAttempts, reason: 'permanent', deadAt };
  }
  if (input.attemptsMade >= maxAttempts) {
    return { action: 'dead', attemptsMade: input.attemptsMade, maxAttempts, reason: 'exhausted', deadAt };
  }
  return {
    action: 'retry',
    attemptsMade: input.attemptsMade,
    maxAttempts,
    ...backoffTiming(input.attemptsMade, now, input.backoff ?? {}),
  };
}

/* ───────────────────────────── 每小时上限 ───────────────────────────── */

/** 只取用 `listByOrg`（`WakeLogRepository` 天然满足；测试给假实现）。 */
export interface WakeHistoryPort {
  listByOrg(orgId: string, limit: number): Promise<Array<{ startedAt: string | Date }>>;
}

export interface HourlyLimitOptions {
  maxPerHour?: number;
  windowMs?: number;
  now?: () => Date | number;
}

export interface HourlyLimitDecision {
  allowed: boolean;
  /** 窗口内已用掉几次（当前这次尚未计入）。 */
  used: number;
  limit: number;
  /** 窗口内还剩几次（`allowed=false` 时为 0）。 */
  remaining: number;
  windowMs: number;
  /** 最早一条会滑出窗口的时刻（ISO）；`allowed=true` 时也表示「额度何时恢复」。 */
  resetAt: string;
  /** 被限流时建议的等待毫秒数（= `resetAt - now`，向上取整到至少 1s）；放行时为 0。 */
  retryAfterMs: number;
}

/**
 * 滚动一小时上限。**不写库、不加计数表**：直接把 `wake_log` 当账本读。
 *
 * 读法：`listByOrg(orgId, limit + 1)` 取最近 N+1 条（按 `started_at DESC`），数其中落在窗口内的条数。
 * 要多取一条是为了「刚好满额时也能看出还有没有更早的」——取 N 条会把「第 N+1 条刚好在窗口内」漏掉。
 */
export class HourlyWakeLimiter {
  readonly limit: number;
  readonly windowMs: number;
  private readonly now: () => Date | number;

  constructor(
    private readonly history: WakeHistoryPort,
    options: HourlyLimitOptions = {},
  ) {
    const limit = options.maxPerHour ?? DEFAULT_MAX_WAKES_PER_HOUR;
    const windowMs = options.windowMs ?? DEFAULT_WAKE_WINDOW_MS;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`wake-limit：maxPerHour 必须是 >=1 的整数（实际 ${String(options.maxPerHour)}）`);
    }
    if (!Number.isInteger(windowMs) || windowMs < 1_000) {
      throw new Error(`wake-limit：windowMs 必须是 >=1000 的整数（实际 ${String(options.windowMs)}）`);
    }
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = options.now ?? (() => Date.now());
  }

  async check(orgId: string): Promise<HourlyLimitDecision> {
    if (typeof orgId !== 'string' || orgId === '') {
      throw new Error('wake-limit：orgId 不能为空');
    }
    const nowMs = toEpoch(this.now(), 'now');
    const sinceMs = nowMs - this.windowMs;
    const rows = await this.history.listByOrg(orgId, this.limit + 1);
    const inWindow = rows
      .map((row) => toEpoch(row.startedAt, `wake_log.startedAt(${orgId})`))
      .filter((ms) => ms > sinceMs && ms <= nowMs)
      .sort((a, b) => a - b);

    const used = inWindow.length;
    const allowed = used < this.limit;
    // 窗口内最早的一条滑出窗口时，才会腾出一个名额
    const oldestInWindow = inWindow[0];
    const resetMs = oldestInWindow === undefined ? nowMs : oldestInWindow + this.windowMs;
    return {
      allowed,
      used,
      limit: this.limit,
      remaining: Math.max(0, this.limit - used),
      windowMs: this.windowMs,
      resetAt: toIsoString(resetMs, 'resetAt'),
      retryAfterMs: allowed ? 0 : Math.max(1_000, resetMs - nowMs),
    };
  }
}

/* ───────────────────────────── 死信 ───────────────────────────── */

/** 死信记录（结构化、时间全部 ISO；可直接进日志/审计/看板）。 */
export interface DeadLetter {
  orgId: string;
  triggerEventId: string;
  /** 一共试了几次（含首次）。 */
  attempts: number;
  reason: 'permanent' | 'exhausted';
  /** 最后一次失败的说明（人读）。 */
  lastError?: string;
  /** 该触发事件第一次被尝试的时刻（有账本时才有）。 */
  firstAttemptAt?: string;
  deadAt: string;
  /** 死信记账行（`wake_log.outcome='dead'`）的 `wake_id`；记账失败时为 null。 */
  wakeId: string | null;
  /** 记账是否真的落库（失败不抛，但必须让人知道没落）。 */
  persisted: boolean;
}

/** 死信出口（默认写日志；I46/I59 可换成审计或告警）。 */
export type DeadLetterSink = (record: DeadLetter) => void | Promise<void>;

/** 死信记账需要的 `wake_log` 最小面（`WakeLogRepository` 天然满足）。 */
export interface WakeLogDeadLetterPort {
  start(input: { orgId: string; triggerEventId: string }): Promise<{ wakeId: string }>;
  finish(wakeId: string, input: { outcome: 'dead' }): Promise<unknown>;
  listByTrigger?(orgId: string, triggerEventId: string): Promise<Array<{ startedAt: string | Date }>>;
}

export interface DeadLetterRecorderOptions {
  wakeLog: WakeLogDeadLetterPort;
  sink?: DeadLetterSink;
  now?: () => Date | number;
  /** 记账/出口自己炸了时的观测回调；不影响返回值。 */
  onError?: (error: Error, context: { orgId: string; triggerEventId: string }) => void;
}

/**
 * 死信记账器：**再写一条 `outcome='dead'` 的 `wake_log` 行**（不碰历史行——`finish` 是单向的，
 * 已经 `failed` 的行改不了，这正是「不加唯一约束、重试靠多行」的另一面）。
 *
 * 永不抛：死信本身已经是失败的终点，记账失败不能再把调用方拖死；`persisted=false` 让人知道没落库。
 */
export class DeadLetterRecorder {
  constructor(private readonly options: DeadLetterRecorderOptions) {}

  async record(input: {
    orgId: string;
    triggerEventId: string;
    attempts: number;
    reason: 'permanent' | 'exhausted';
    lastError?: string;
  }): Promise<DeadLetter> {
    const { orgId, triggerEventId } = input;
    if (typeof orgId !== 'string' || orgId === '') throw new Error('dead-letter：orgId 不能为空');
    if (typeof triggerEventId !== 'string' || triggerEventId === '') {
      throw new Error('dead-letter：triggerEventId 不能为空');
    }
    if (!Number.isInteger(input.attempts) || input.attempts < 1) {
      throw new Error(`dead-letter：attempts 必须是 >=1 的整数（实际 ${String(input.attempts)}）`);
    }
    const now = this.options.now ?? (() => Date.now());

    let firstAttemptAt: string | undefined;
    if (this.options.wakeLog.listByTrigger !== undefined) {
      try {
        const chain = await this.options.wakeLog.listByTrigger(orgId, triggerEventId);
        const first = chain[0];
        if (first !== undefined) firstAttemptAt = iso(first.startedAt, 'wake_log.startedAt');
      } catch (error) {
        this.notify(error, orgId, triggerEventId);
      }
    }

    let wakeId: string | null = null;
    let persisted = false;
    try {
      const started = await this.options.wakeLog.start({ orgId, triggerEventId });
      wakeId = started.wakeId;
      await this.options.wakeLog.finish(wakeId, { outcome: 'dead' });
      persisted = true;
    } catch (error) {
      this.notify(error, orgId, triggerEventId);
    }

    const record: DeadLetter = {
      orgId,
      triggerEventId,
      attempts: input.attempts,
      reason: input.reason,
      ...(input.lastError === undefined ? {} : { lastError: input.lastError }),
      ...(firstAttemptAt === undefined ? {} : { firstAttemptAt }),
      deadAt: iso(now(), 'deadAt'),
      wakeId,
      persisted,
    };

    if (this.options.sink !== undefined) {
      try {
        await this.options.sink(record);
      } catch (error) {
        this.notify(error, orgId, triggerEventId);
      }
    }
    return record;
  }

  private notify(error: unknown, orgId: string, triggerEventId: string): void {
    try {
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)), {
        orgId,
        triggerEventId,
      });
    } catch {
      // 观测自爆不影响死信结论
    }
  }
}

/**
 * 便捷装配：`wake_log` 仓储 → 上限闸 + 死信记账（I46 直接用）。
 * 传 `pg` 池只是为了让人一眼看出上限闸读的是同一张表，不额外建连接。
 */
export function createWakeGovernor(
  wakeLog: WakeLogRepository,
  options: {
    maxPerHour?: number;
    windowMs?: number;
    maxAttempts?: number;
    backoff?: BackoffOptions;
    sink?: DeadLetterSink;
    now?: () => Date | number;
    onError?: DeadLetterRecorderOptions['onError'];
  } = {},
): {
  limiter: HourlyWakeLimiter;
  deadLetters: DeadLetterRecorder;
  maxAttempts: number;
  backoff: BackoffOptions;
  /** 一次失败后该怎么走（把上限闸与退避串成一次调用）。 */
  afterFailure(input: {
    orgId: string;
    triggerEventId: string;
    attemptsMade: number;
    retryable?: boolean;
    lastError?: string;
  }): Promise<RetryDecision | { action: 'rate-limited'; limiter: HourlyLimitDecision }>;
} {
  const limiter = new HourlyWakeLimiter(wakeLog, {
    ...(options.maxPerHour === undefined ? {} : { maxPerHour: options.maxPerHour }),
    ...(options.windowMs === undefined ? {} : { windowMs: options.windowMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const deadLetters = new DeadLetterRecorder({
    wakeLog,
    ...(options.sink === undefined ? {} : { sink: options.sink }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_WAKE_ATTEMPTS;
  const backoff = options.backoff ?? {};

  return {
    limiter,
    deadLetters,
    maxAttempts,
    backoff,
    async afterFailure(input) {
      const decision = decideRetry({
        attemptsMade: input.attemptsMade,
        maxAttempts,
        ...(input.retryable === undefined ? {} : { retryable: input.retryable }),
        now: options.now === undefined ? Date.now() : options.now(),
        backoff,
      });
      if (decision.action === 'dead') {
        // 死信只在这里落一次：调用方拿 `decision` 回 term，不再自己记一遍
        await deadLetters.record({
          orgId: input.orgId,
          triggerEventId: input.triggerEventId,
          attempts: decision.attemptsMade,
          reason: decision.reason,
          ...(input.lastError === undefined ? {} : { lastError: input.lastError }),
        });
        return decision;
      }
      const limit = await limiter.check(input.orgId);
      if (!limit.allowed) return { action: 'rate-limited', limiter: limit };
      return decision;
    },
  };
}
