/**
 * B33-L06 · 组织子上限护栏（契约 v2 §五 `AGENTD_MAX_INFLIGHT_PER_ORG`，默认 4）。
 *
 * 口径：
 * - 按信封 orgId 计数在飞命令（含审批等待）；
 * - 本组织在飞达上限时，新命令留流不 ACK / 不 NAK / 不 TERM，等服务端按 `ack_wait` 重投；
 * - 其他组织的命令不受影响；全局 `AGENTD_MAX_INFLIGHT` 兜底口径不变；
 * - 命令收尾（终态 / 不可重试失败 / 取消 / 可重试失败 NAK）后释放对应占用。
 *
 * 边界：本模块只做进程内计数，不建流、不发总线、不碰幂等 KV；跨实例容量核算归 I13 真机实测。
 */

/** 每组织在飞默认上限（env `AGENTD_MAX_INFLIGHT_PER_ORG`）。 */
export const DEFAULT_MAX_PER_ORG = 4;

/**
 * 组织在飞计数器。
 *
 * 实例内 `counts` 为 `orgId → 在飞数`；计数归零时清理桶键，避免长生命周期进程内组织键堆积。
 * `release` 为防御性实现：占用已清零时再次释放不产生负计数，也不抛错。
 */
export class OrgLimiter {
  private readonly limit: number;
  private readonly counts = new Map<string, number>();

  constructor(limit: number = DEFAULT_MAX_PER_ORG) {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new Error(`非法 per-org 上限: ${String(limit)}（须为正整数）`);
    }
    this.limit = limit;
  }

  /** 单组织在飞上限（配置口径，不随计数变化）。 */
  get maxPerOrg(): number {
    return this.limit;
  }

  /** 查询某组织当前在飞数（无记录返回 0）。 */
  count(orgId: string): number {
    return this.counts.get(orgId) ?? 0;
  }

  /**
   * 尝试占用一条在飞名额。
   * - 达上限：返回 `false`，不改动计数（调用方留流等重投）；
   * - 未满：计数 +1，返回 `true`。
   */
  tryAcquire(orgId: string): boolean {
    const current = this.count(orgId);
    if (current >= this.limit) return false;
    this.counts.set(orgId, current + 1);
    return true;
  }

  /** 释放一条占用；计数归零后清理桶键。占用不足时静默不回退为负。 */
  release(orgId: string): void {
    const current = this.count(orgId);
    if (current <= 0) return;
    const next = current - 1;
    if (next === 0) {
      this.counts.delete(orgId);
    } else {
      this.counts.set(orgId, next);
    }
  }

  /** 只读快照（排障 / 单测用）：组织 → 在飞数。 */
  snapshot(): ReadonlyMap<string, number> {
    return new Map(this.counts);
  }
}
