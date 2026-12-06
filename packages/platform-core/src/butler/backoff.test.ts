import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_MAX_MS,
  DEFAULT_MAX_WAKE_ATTEMPTS,
  DeadLetterRecorder,
  HourlyWakeLimiter,
  backoffDelayMs,
  backoffTiming,
  createWakeGovernor,
  decideRetry,
  toEpoch,
  toIsoString,
} from './backoff.js';

const NOW = new Date('2026-12-04T09:00:00.000Z');

describe('时间归一', () => {
  it('Date / ISO / 毫秒都吃，非法一律抛（不静默 NaN）', () => {
    expect(toEpoch(NOW, 't')).toBe(NOW.getTime());
    expect(toEpoch('2026-12-04T09:00:00.000Z', 't')).toBe(NOW.getTime());
    expect(toEpoch(NOW.getTime(), 't')).toBe(NOW.getTime());
    expect(() => toEpoch('昨天', 't')).toThrow(/不是合法时刻/);
    expect(() => toEpoch(new Date('x'), 't')).toThrow(/非法 Date/);
    expect(() => toEpoch(Number.NaN, 't')).toThrow(/非法数字/);
    expect(() => toIsoString(Number.NaN)).toThrow(/合法毫秒/);
  });

  it('输出的 ISO 永远是毫秒 + Z（不出现 Date.toString 的 GMT 形态）', () => {
    const out = toIsoString(NOW.getTime());
    expect(out).toBe('2026-12-04T09:00:00.000Z');
    expect(out).not.toMatch(/GMT|Invalid/);
  });
});

describe('backoffDelayMs', () => {
  it('指数增长、封顶（不抖动时精确值）', () => {
    const opts = { jitter: 0 };
    expect(backoffDelayMs(1, opts)).toBe(DEFAULT_BACKOFF_BASE_MS);
    expect(backoffDelayMs(2, opts)).toBe(2_000);
    expect(backoffDelayMs(3, opts)).toBe(4_000);
    expect(backoffDelayMs(4, opts)).toBe(8_000);
    expect(backoffDelayMs(10, opts)).toBe(DEFAULT_BACKOFF_MAX_MS);
  });

  it('抖动落在 ±jitter/2 内，且永不超过封顶', () => {
    for (const random of [0, 0.5, 0.999999]) {
      const d = backoffDelayMs(3, { jitter: 0.2, random: () => random });
      // 4000 * (0.9 ~ 1.1)
      expect(d).toBeGreaterThanOrEqual(3_600);
      expect(d).toBeLessThanOrEqual(4_400);
    }
    expect(backoffDelayMs(20, { jitter: 0.2, random: () => 1 }) ).toBeLessThanOrEqual(DEFAULT_BACKOFF_MAX_MS);
  });

  it('参数非法直接拒（baseMs/factor/maxDelayMs/jitter/attempt）', () => {
    expect(() => backoffDelayMs(1, { baseMs: 0 })).toThrow(/baseMs/);
    expect(() => backoffDelayMs(1, { factor: 1 })).toThrow(/factor/);
    expect(() => backoffDelayMs(1, { baseMs: 100, maxDelayMs: 50 })).toThrow(/maxDelayMs/);
    expect(() => backoffDelayMs(1, { jitter: 1 })).toThrow(/jitter/);
    expect(() => backoffDelayMs(0)).toThrow(/attempt/);
    expect(() => backoffDelayMs(1.5)).toThrow(/attempt/);
  });

  it('backoffTiming 给出绝对时刻（ISO），且 = now + delay', () => {
    const timing = backoffTiming(2, NOW, { jitter: 0 });
    expect(timing.delayMs).toBe(2_000);
    expect(timing.retryAt).toBe('2026-12-04T09:00:02.000Z');
  });
});

describe('decideRetry', () => {
  it('可重试且没到顶 → retry，带退避', () => {
    const decision = decideRetry({ attemptsMade: 2, now: NOW, backoff: { jitter: 0 } });
    expect(decision).toMatchObject({ action: 'retry', attemptsMade: 2, maxAttempts: DEFAULT_MAX_WAKE_ATTEMPTS, delayMs: 2_000 });
    if (decision.action === 'retry') expect(decision.retryAt).toBe('2026-12-04T09:00:02.000Z');
  });

  it('retryable:false → 立刻 dead(permanent)，不看次数', () => {
    expect(decideRetry({ attemptsMade: 1, retryable: false, now: NOW })).toEqual({
      action: 'dead',
      attemptsMade: 1,
      maxAttempts: DEFAULT_MAX_WAKE_ATTEMPTS,
      reason: 'permanent',
      deadAt: '2026-12-04T09:00:00.000Z',
    });
  });

  it('kind:permanent 同 retryable:false', () => {
    expect(decideRetry({ attemptsMade: 1, kind: 'permanent', now: NOW }).action).toBe('dead');
  });

  it('次数到顶 → dead(exhausted)', () => {
    const decision = decideRetry({ attemptsMade: 5, maxAttempts: 5, now: NOW });
    expect(decision).toMatchObject({ action: 'dead', reason: 'exhausted', attemptsMade: 5 });
  });

  it('maxAttempts / attemptsMade 非法 → 抛', () => {
    expect(() => decideRetry({ attemptsMade: 0 })).toThrow(/attemptsMade/);
    expect(() => decideRetry({ attemptsMade: 1, maxAttempts: 0 })).toThrow(/maxAttempts/);
  });
});

describe('HourlyWakeLimiter', () => {
  function limiterOf(rows: Array<{ startedAt: string | Date }>, options: { maxPerHour?: number; now?: Date; windowMs?: number; calls?: number[][] } = {}) {
    const calls: number[][] = [];
    const limiter = new HourlyWakeLimiter(
      {
        async listByOrg(orgId, limit) {
          calls.push([orgId.length, limit]);
          return rows;
        },
      },
      {
        ...(options.maxPerHour === undefined ? {} : { maxPerHour: options.maxPerHour }),
        ...(options.windowMs === undefined ? {} : { windowMs: options.windowMs }),
        now: () => (options.now ?? NOW).getTime(),
      },
    );
    return { limiter, calls };
  }

  it('窗口内没记录 → 放行，remaining = limit', async () => {
    const { limiter } = limiterOf([], { maxPerHour: 3 });
    const decision = await limiter.check('org-a');
    expect(decision).toMatchObject({ allowed: true, used: 0, remaining: 3, limit: 3, retryAfterMs: 0 });
    expect(decision.resetAt).toBe(NOW.toISOString());
  });

  it('取 limit+1 条（取满额时也能看出第 N+1 条是否在窗口内）', async () => {
    const { limiter, calls } = limiterOf([], { maxPerHour: 3 });
    await limiter.check('org-a');
    expect(calls[0]).toEqual([5, 4]);
  });

  it('满额 → 限流，retryAfterMs = 最早一条滑出窗口的剩余时间', async () => {
    const rows = [
      { startedAt: new Date(NOW.getTime() - 10 * 60_000).toISOString() }, // 10 分钟前（最早）
      { startedAt: new Date(NOW.getTime() - 5 * 60_000) }, // pg 会给 Date
      { startedAt: new Date(NOW.getTime() - 1 * 60_000).toISOString() },
    ];
    const { limiter } = limiterOf(rows, { maxPerHour: 3 });
    const decision = await limiter.check('org-a');
    expect(decision.allowed).toBe(false);
    expect(decision.used).toBe(3);
    expect(decision.remaining).toBe(0);
    expect(decision.resetAt).toBe(new Date(NOW.getTime() - 10 * 60_000 + 3_600_000).toISOString());
    expect(decision.retryAfterMs).toBe(50 * 60_000);
  });

  it('窗口外的旧记录不计数（滚动窗口，不是「今天一共」）', async () => {
    const rows = [
      { startedAt: new Date(NOW.getTime() - 61 * 60_000) },
      { startedAt: new Date(NOW.getTime() - 59 * 60_000) },
    ];
    const { limiter } = limiterOf(rows, { maxPerHour: 2 });
    const decision = await limiter.check('org-a');
    expect(decision.used).toBe(1);
    expect(decision.allowed).toBe(true);
  });

  it('时间戳非法 → 抛（不静默当 0 次）', async () => {
    const { limiter } = limiterOf([{ startedAt: 'not-a-time' }]);
    await expect(limiter.check('org-a')).rejects.toThrow(/不是合法时刻/);
  });

  it('orgId 为空 / maxPerHour 或 windowMs 非法 → 抛', async () => {
    const { limiter } = limiterOf([]);
    await expect(limiter.check('')).rejects.toThrow(/orgId/);
    expect(() => new HourlyWakeLimiter({ async listByOrg() { return []; } }, { maxPerHour: 0 })).toThrow(/maxPerHour/);
    expect(() => new HourlyWakeLimiter({ async listByOrg() { return []; } }, { windowMs: 999 })).toThrow(/windowMs/);
  });
});

describe('DeadLetterRecorder', () => {
  interface Written {
    started: Array<{ orgId: string; triggerEventId: string }>;
    finished: Array<{ wakeId: string; outcome: string }>;
  }

  function recorderOf(options: {
    chain?: Array<{ startedAt: string | Date }>;
    failStart?: boolean;
    sinkThrows?: boolean;
  } = {}) {
    const written: Written = { started: [], finished: [] };
    const sinks: unknown[] = [];
    const errors: string[] = [];
    const recorder = new DeadLetterRecorder({
      wakeLog: {
        async start(input) {
          written.started.push(input);
          if (options.failStart === true) throw new Error('库挂了');
          return { wakeId: 'wk_test' };
        },
        async finish(wakeId, input) {
          written.finished.push({ wakeId, outcome: input.outcome });
          return {};
        },
        async listByTrigger() {
          return options.chain ?? [];
        },
      },
      sink: (record) => {
        sinks.push(record);
        if (options.sinkThrows === true) throw new Error('告警通道挂了');
      },
      now: () => NOW.getTime(),
      onError: (error) => errors.push(error.message),
    });
    return { recorder, written, sinks, errors };
  }

  it('写一条 outcome=dead 的新行（不改历史行），并回结构化死信', async () => {
    const { recorder, written, sinks } = recorderOf({
      chain: [{ startedAt: new Date(NOW.getTime() - 120_000) }, { startedAt: new Date(NOW.getTime() - 60_000) }],
    });
    const record = await recorder.record({
      orgId: 'org-a',
      triggerEventId: '01JABCDEFGHJKMNPQRSTVWXYZ0',
      attempts: 5,
      reason: 'exhausted',
      lastError: '模型超时',
    });
    expect(written.started).toEqual([{ orgId: 'org-a', triggerEventId: '01JABCDEFGHJKMNPQRSTVWXYZ0' }]);
    expect(written.finished).toEqual([{ wakeId: 'wk_test', outcome: 'dead' }]);
    expect(record).toEqual({
      orgId: 'org-a',
      triggerEventId: '01JABCDEFGHJKMNPQRSTVWXYZ0',
      attempts: 5,
      reason: 'exhausted',
      lastError: '模型超时',
      firstAttemptAt: '2026-12-04T08:58:00.000Z',
      deadAt: '2026-12-04T09:00:00.000Z',
      wakeId: 'wk_test',
      persisted: true,
    });
    expect(sinks).toEqual([record]);
  });

  it('记账失败也不抛：persisted=false、wakeId=null，出口仍收到记录', async () => {
    const { recorder, sinks, errors } = recorderOf({ failStart: true });
    const record = await recorder.record({ orgId: 'org-a', triggerEventId: 'e1', attempts: 2, reason: 'permanent' });
    expect(record.persisted).toBe(false);
    expect(record.wakeId).toBeNull();
    expect(sinks).toHaveLength(1);
    expect(errors.join('')).toContain('库挂了');
  });

  it('出口自己炸了也不影响返回值', async () => {
    const { recorder, errors } = recorderOf({ sinkThrows: true });
    const record = await recorder.record({ orgId: 'org-a', triggerEventId: 'e1', attempts: 1, reason: 'permanent' });
    expect(record.persisted).toBe(true);
    expect(errors.join('')).toContain('告警通道挂了');
  });

  it('参数校验：orgId/triggerEventId/attempts', async () => {
    const { recorder } = recorderOf();
    await expect(recorder.record({ orgId: '', triggerEventId: 'e', attempts: 1, reason: 'permanent' })).rejects.toThrow(/orgId/);
    await expect(recorder.record({ orgId: 'o', triggerEventId: '', attempts: 1, reason: 'permanent' })).rejects.toThrow(/triggerEventId/);
    await expect(recorder.record({ orgId: 'o', triggerEventId: 'e', attempts: 0, reason: 'permanent' })).rejects.toThrow(/attempts/);
  });
});

describe('createWakeGovernor', () => {
  function governorOf(rows: Array<{ startedAt: string | Date }>, options: { maxPerHour?: number; maxAttempts?: number } = {}) {
    const written: Array<{ wakeId: string; outcome: string }> = [];
    const governor = createWakeGovernor(
      {
        async start() {
          return { wakeId: 'wk_gov' };
        },
        async finish(wakeId: string, input: { outcome: 'dead' }) {
          written.push({ wakeId, outcome: input.outcome });
          return {};
        },
        async listByTrigger() {
          return rows;
        },
        async listByOrg() {
          return rows;
        },
      } as never,
      {
        ...(options.maxPerHour === undefined ? {} : { maxPerHour: options.maxPerHour }),
        ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
        backoff: { jitter: 0 },
        now: () => NOW.getTime(),
      },
    );
    return { governor, written };
  }

  it('没到顶 + 额度够 → retry', async () => {
    const { governor } = governorOf([], { maxPerHour: 5 });
    const decision = await governor.afterFailure({ orgId: 'org-a', triggerEventId: 'e1', attemptsMade: 1 });
    expect(decision).toMatchObject({ action: 'retry', delayMs: 1_000 });
  });

  it('到顶 → dead 且**同一调用里落死信**（只落一次）', async () => {
    const { governor, written } = governorOf([], { maxAttempts: 2 });
    const decision = await governor.afterFailure({ orgId: 'org-a', triggerEventId: 'e1', attemptsMade: 2, lastError: 'boom' });
    expect(decision).toMatchObject({ action: 'dead', reason: 'exhausted' });
    expect(written).toEqual([{ wakeId: 'wk_gov', outcome: 'dead' }]);
  });

  it('retryable:false → dead(permanent) 也落死信', async () => {
    const { governor, written } = governorOf([]);
    const decision = await governor.afterFailure({ orgId: 'org-a', triggerEventId: 'e1', attemptsMade: 1, retryable: false });
    expect(decision).toMatchObject({ action: 'dead', reason: 'permanent' });
    expect(written).toHaveLength(1);
  });

  it('额度用尽 → rate-limited（带 retryAfterMs），且不落死信', async () => {
    const rows = [
      { startedAt: new Date(NOW.getTime() - 30 * 60_000) },
      { startedAt: new Date(NOW.getTime() - 20 * 60_000) },
    ];
    const { governor, written } = governorOf(rows, { maxPerHour: 2 });
    const decision = await governor.afterFailure({ orgId: 'org-a', triggerEventId: 'e1', attemptsMade: 1 });
    expect(decision.action).toBe('rate-limited');
    if (decision.action === 'rate-limited') {
      expect(decision.limiter.allowed).toBe(false);
      expect(decision.limiter.retryAfterMs).toBe(30 * 60_000);
    }
    expect(written).toHaveLength(0);
  });
});
