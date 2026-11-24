import { describe, expect, it } from 'vitest';
import { PoolAutoscaler, type AutoscalerPersistence } from './autoscaler.js';
import type { AutoscalerStateRecord } from '../store/state-store.js';
import type { AutoscalerConfig } from '../config/types.js';
import { makeConfig } from '../test-helpers.js';

class MemPersistence implements AutoscalerPersistence {
  state: AutoscalerStateRecord = {
    replicas: 0,
    lastScaleUpAt: null,
    lastScaleDownAt: null,
    upStreak: 0,
    downStreak: 0,
  };

  getAutoscalerState(): AutoscalerStateRecord {
    return { ...this.state };
  }

  upsertAutoscalerState(record: AutoscalerStateRecord): void {
    this.state = { ...record };
  }
}

function buildAsc(
  overrides: Partial<AutoscalerConfig> = {},
  warmPoolOverrides: Record<string, number> = {},
  clock?: () => number,
) {
  const config = makeConfig();
  const autoscaler = { ...config.autoscaler, ...overrides };
  const warmPool = { ...config.warmPool, ...warmPoolOverrides };
  const persistence = new MemPersistence();
  const asc = new PoolAutoscaler({ config: autoscaler, warmPool, persistence, clock });
  return { asc, persistence, autoscaler, warmPool };
}

describe('项9：水位自动扩容', () => {
  it('排队长度达阈值 → 高压扩容，按步长提升副本数并覆盖需求', () => {
    const { asc, persistence } = buildAsc({}, { min: 2, size: 2, max: 8 });
    const d = asc.observe({ replicas: 2, active: 2, queued: 1, free: 0 });
    expect(d.action).toBe('scale-up');
    expect(d.desiredReplicas).toBe(4); // step=2；demand=3 被步长抬到 4
    expect(persistence.state.lastScaleUpAt).not.toBeNull();
  });

  it('活跃占比达扩容水位 → 高压扩容', () => {
    const { asc } = buildAsc({ scaleUpQueueThreshold: 99 }, { min: 2, size: 2, max: 8 });
    const d = asc.observe({ replicas: 4, active: 4, queued: 0, free: 0 });
    expect(d.action).toBe('scale-up');
    expect(d.desiredReplicas).toBe(6);
  });

  it('已达 max 上限：高压保持 hold，不再扩容', () => {
    const { asc } = buildAsc({}, { min: 2, size: 8, max: 8 });
    const d = asc.observe({ replicas: 8, active: 8, queued: 2, free: 0 });
    expect(d.action).toBe('hold');
    expect(d.desiredReplicas).toBe(8);
  });

  it('扩容冷却期内重复高压不二次扩容（冷却防抖）', () => {
    let now = 1_700_000_000_000;
    const clock = () => now;
    const { asc } = buildAsc({ scaleUpCooldownSeconds: 30 }, { min: 2, size: 2, max: 8 }, clock);

    const first = asc.observe({ replicas: 2, active: 2, queued: 1, free: 0 });
    expect(first.action).toBe('scale-up');

    now += 10_000; // 冷却 30s 内
    const second = asc.observe({ replicas: 4, active: 4, queued: 1, free: 0 });
    expect(second.action).toBe('hold');
    expect(second.desiredReplicas).toBe(4);
    expect(second.reason).toContain('冷却');

    now += 25_000; // 出冷却
    const third = asc.observe({ replicas: 4, active: 4, queued: 1, free: 0 });
    expect(third.action).toBe('scale-up');
    expect(third.desiredReplicas).toBe(6);
  });

  it('扩容防抖：scaleUpStreak=2 时需连续两轮高压才动作', () => {
    const { asc } = buildAsc({ scaleUpStreak: 2 }, { min: 2, size: 2, max: 8 });
    const d1 = asc.observe({ replicas: 2, active: 2, queued: 1, free: 0 });
    expect(d1.action).toBe('hold');
    expect(d1.upStreak).toBe(1);
    const d2 = asc.observe({ replicas: 2, active: 2, queued: 1, free: 0 });
    expect(d2.action).toBe('scale-up');
    expect(d2.upStreak).toBe(2);
  });
});

describe('项9：水位自动缩容', () => {
  it('连续低压达防抖轮次且过冷却 → 按步长缩容，不低于 min', () => {
    const { asc, persistence } = buildAsc(
      { scaleDownStreak: 3, scaleDownCooldownSeconds: 0, scaleDownStep: 1 },
      { min: 2, size: 2, max: 8 },
    );
    persistence.state.replicas = 8;

    const d1 = asc.observe({ replicas: 8, active: 0, queued: 0, free: 8 });
    expect(d1.action).toBe('hold');
    expect(d1.downStreak).toBe(1);
    const d2 = asc.observe({ replicas: 8, active: 0, queued: 0, free: 8 });
    expect(d2.action).toBe('hold');
    expect(d2.downStreak).toBe(2);
    const d3 = asc.observe({ replicas: 8, active: 0, queued: 0, free: 8 });
    expect(d3.action).toBe('scale-down');
    expect(d3.desiredReplicas).toBe(7);
    expect(persistence.state.lastScaleDownAt).not.toBeNull();
  });

  it('缩容冷却期内低压不重复缩容', () => {
    let now = 1_700_000_000_000;
    const clock = () => now;
    const { asc } = buildAsc(
      { scaleDownStreak: 1, scaleDownCooldownSeconds: 120, scaleDownStep: 1 },
      { min: 2, size: 2, max: 8 },
      clock,
    );
    // 首轮直接缩到 7
    const first = asc.observe({ replicas: 8, active: 0, queued: 0, free: 8 });
    expect(first.action).toBe('scale-down');
    now += 60_000; // 冷却 120s 内
    const second = asc.observe({ replicas: 7, active: 0, queued: 0, free: 7 });
    expect(second.action).toBe('hold');
    expect(second.reason).toContain('冷却');
  });

  it('已达 min 下限：低压保持 hold，不再缩容', () => {
    const { asc } = buildAsc({ scaleDownStreak: 1 }, { min: 2, size: 2, max: 8 });
    const d = asc.observe({ replicas: 2, active: 0, queued: 0, free: 2 });
    expect(d.action).toBe('hold');
    expect(d.desiredReplicas).toBe(2);
  });

  it('水位中性：双向防抖计数清零，保持当前副本数', () => {
    const { asc, persistence } = buildAsc({ scaleDownStreak: 3 }, { min: 2, size: 2, max: 8 });
    persistence.state.replicas = 5;
    // 先攒两轮低压计数
    asc.observe({ replicas: 5, active: 1, queued: 0, free: 4 });
    // 再进入中性水位（占比 0.5，介于两水位之间）
    const d = asc.observe({ replicas: 5, active: 2, queued: 0, free: 3 });
    expect(d.action).toBe('hold');
    expect(d.downStreak).toBe(0);
    expect(d.desiredReplicas).toBe(5);
  });
});

describe('项9：持久化与禁用开关', () => {
  it('冷却时刻/防抖代次随持久化段保留，重启后不丢失', () => {
    const persistence = new MemPersistence();
    const cfg = makeConfig();
    const asc1 = new PoolAutoscaler({
      config: cfg.autoscaler,
      warmPool: cfg.warmPool,
      persistence,
    });
    asc1.observe({ replicas: 2, active: 2, queued: 1, free: 0 });
    expect(persistence.state.upStreak).toBe(1);
    expect(persistence.state.lastScaleUpAt).not.toBeNull();

    // 模拟调度器重启：新引擎复用同一持久化段
    const asc2 = new PoolAutoscaler({ config: cfg.autoscaler, warmPool: cfg.warmPool, persistence });
    expect(asc2.desiredReplicas()).toBe(4);
    const d = asc2.observe({ replicas: 4, active: 4, queued: 1, free: 0 });
    // 扩容冷却由持久化的 lastScaleUpAt 继续约束
    expect(d.reason).toContain('冷却');
  });

  it('autoscaler.enabled=false：副本固定为基线 size，不做扩缩', () => {
    const { asc } = buildAsc({ enabled: false }, { min: 2, size: 2, max: 8 });
    const d = asc.observe({ replicas: 2, active: 8, queued: 5, free: 0 });
    expect(d.action).toBe('hold');
    expect(d.desiredReplicas).toBe(2);
  });
});
