import type { AutoscalerConfig, WarmPoolConfig } from '../config/types.js';
import type { AutoscalerStateRecord } from '../store/state-store.js';

/** 一轮对账观测到的水位快照（由 PoolService 从分配表/实例表汇总）。 */
export interface AutoscalerSnapshot {
  /** 当前 Deployment 副本数（观测值；0 表示尚未观测到）。 */
  replicas: number;
  /** 活跃会话数（已绑定实例）。 */
  active: number;
  /** 排队会话数。 */
  queued: number;
  /** 空闲可分配实例数。 */
  free: number;
}

export type AutoscalerAction = 'scale-up' | 'scale-down' | 'hold';

export interface AutoscalerDecision {
  action: AutoscalerAction;
  /** 决策后的期望副本数（夹紧在 [warmPool.min, warmPool.max]）。 */
  desiredReplicas: number;
  /** 决策原因（审计/状态复核用）。 */
  reason: string;
  /** 当前连续高压观测轮次。 */
  upStreak: number;
  /** 当前连续低压观测轮次。 */
  downStreak: number;
}

/** 持久化端口：冷却时刻/防抖代次跨重启保留，避免调度器冷启动后冷却与防抖失效。 */
export interface AutoscalerPersistence {
  getAutoscalerState(): AutoscalerStateRecord;
  upsertAutoscalerState(record: AutoscalerStateRecord): void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * 水位自动扩缩容决策引擎（项9）。
 *
 * 职责：纯决策，不直接调 k8s；PoolService 在对账循环里喂入快照，按阈值/冷却/防抖得出
 * 期望副本数，再由既有 ensureDeployment/scaleDeployment 落地。
 *
 * - 扩容触发：排队长度 ≥ scaleUpQueueThreshold，或需求（活跃+排队）超过当前副本，
 *   或活跃占比 ≥ scaleUpWatermark；连续 scaleUpStreak 轮高压且过扩容冷却后动作。
 * - 缩容触发：副本高于 min，活跃占比 ≤ scaleDownWatermark 且空闲实例足以覆盖存量会话；
 *   连续 scaleDownStreak 轮低压且过缩容冷却后动作。
 * - 防抖：反向压力出现即清零对应计数；冷却期内不重复同向动作。
 */
export class PoolAutoscaler {
  private readonly config: AutoscalerConfig;
  private readonly warmPool: WarmPoolConfig;
  private readonly persistence: AutoscalerPersistence;
  private readonly clock: () => number;

  constructor(deps: {
    config: AutoscalerConfig;
    warmPool: WarmPoolConfig;
    persistence: AutoscalerPersistence;
    clock?: () => number;
  }) {
    this.config = deps.config;
    this.warmPool = deps.warmPool;
    this.persistence = deps.persistence;
    this.clock = deps.clock ?? (() => Date.now());
  }

  /** 基线副本数：warmPool.size，夹紧在 [min, max]。 */
  private baseline(): number {
    return clamp(this.warmPool.size, this.warmPool.min, this.warmPool.max);
  }

  /** 当前持久化的期望副本数（首轮对账前/引擎禁用时兜底用）。 */
  desiredReplicas(): number {
    const state = this.persistence.getAutoscalerState();
    const replicas = state.replicas > 0 ? state.replicas : this.baseline();
    return clamp(replicas, this.warmPool.min, this.warmPool.max);
  }

  /** 喂入一轮水位快照，返回决策；防抖计数与冷却时刻即时落持久化段。 */
  observe(snapshot: AutoscalerSnapshot): AutoscalerDecision {
    const cfg = this.config;
    const { min, max } = this.warmPool;
    const state = this.persistence.getAutoscalerState();
    const now = this.clock();

    const replicas = clamp(snapshot.replicas > 0 ? snapshot.replicas : state.replicas || this.baseline(), min, max);
    const { active, queued, free } = snapshot;
    const demand = active + queued;
    const ratio = replicas > 0 ? active / replicas : 1;

    const hold = (desired: number, reason: string, upStreak: number, downStreak: number): AutoscalerDecision => {
      this.persist({ replicas: desired, upStreak, downStreak });
      return { action: 'hold', desiredReplicas: desired, reason, upStreak, downStreak };
    };

    if (!cfg.enabled) {
      return hold(this.baseline(), 'autoscaler 已禁用，副本固定为基线 size', 0, 0);
    }

    const upPressure =
      queued >= cfg.scaleUpQueueThreshold || demand > replicas || ratio >= cfg.scaleUpWatermark;
    const downPressure =
      replicas > min && ratio <= cfg.scaleDownWatermark && free >= active;

    if (upPressure) {
      const upStreak = state.upStreak + 1;
      const downStreak = 0;
      const upCoolOk =
        state.lastScaleUpAt === null || now - state.lastScaleUpAt >= cfg.scaleUpCooldownSeconds * 1000;
      if (upStreak >= cfg.scaleUpStreak && upCoolOk && replicas < max) {
        const desired = clamp(Math.min(max, Math.max(replicas + cfg.scaleUpStep, demand)), min, max);
        this.persistence.upsertAutoscalerState({
          replicas: desired,
          lastScaleUpAt: now,
          lastScaleDownAt: state.lastScaleDownAt,
          upStreak,
          downStreak,
        });
        return {
          action: 'scale-up',
          desiredReplicas: desired,
          reason: `高压扩容: active=${active} queued=${queued} free=${free} replicas=${replicas} ratio=${ratio.toFixed(2)}`,
          upStreak,
          downStreak,
        };
      }
      const why = !upCoolOk
        ? `高压但处于扩容冷却期（剩余 ${Math.max(0, Math.ceil((cfg.scaleUpCooldownSeconds * 1000 - (now - (state.lastScaleUpAt ?? 0))) / 1000))}s）`
        : upStreak < cfg.scaleUpStreak
          ? `高压防抖中（${upStreak}/${cfg.scaleUpStreak} 轮）`
          : '已达副本上限 max，不再扩容';
      return hold(replicas, why, upStreak, downStreak);
    }

    if (downPressure) {
      const downStreak = state.downStreak + 1;
      const upStreak = 0;
      const downCoolOk =
        state.lastScaleDownAt === null || now - state.lastScaleDownAt >= cfg.scaleDownCooldownSeconds * 1000;
      if (downStreak >= cfg.scaleDownStreak && downCoolOk && replicas > min) {
        const desired = clamp(replicas - cfg.scaleDownStep, min, max);
        this.persistence.upsertAutoscalerState({
          replicas: desired,
          lastScaleDownAt: now,
          lastScaleUpAt: state.lastScaleUpAt,
          upStreak,
          downStreak,
        });
        return {
          action: 'scale-down',
          desiredReplicas: desired,
          reason: `低压缩容: active=${active} queued=${queued} free=${free} replicas=${replicas} ratio=${ratio.toFixed(2)}`,
          upStreak,
          downStreak,
        };
      }
      const why = !downCoolOk
        ? `低压但处于缩容冷却期（剩余 ${Math.max(0, Math.ceil((cfg.scaleDownCooldownSeconds * 1000 - (now - (state.lastScaleDownAt ?? 0))) / 1000))}s）`
        : downStreak < cfg.scaleDownStreak
          ? `低压防抖中（${downStreak}/${cfg.scaleDownStreak} 轮）`
          : '已达副本下限 min，不再缩容';
      return hold(replicas, why, upStreak, downStreak);
    }

    // 水位中性：双向防抖计数清零。
    return hold(replicas, '水位中性，保持当前副本数', 0, 0);
  }

  private persist(partial: { replicas: number; upStreak: number; downStreak: number }): void {
    const state = this.persistence.getAutoscalerState();
    this.persistence.upsertAutoscalerState({
      replicas: partial.replicas,
      lastScaleUpAt: state.lastScaleUpAt,
      lastScaleDownAt: state.lastScaleDownAt,
      upStreak: partial.upStreak,
      downStreak: partial.downStreak,
    });
  }
}
