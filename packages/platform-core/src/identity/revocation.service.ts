import { toIso } from '../common/time.js';
import { Injectable, Logger } from '@nestjs/common';
import type { PgPoolLike } from '../session/session-binding.js';

/**
 * B29-I12 · 吊销 epoch 查询 + 30s 缓存。
 *
 * 口径（v2 §4.1 / I09 的 `revocation_epoch`）：
 * - 每个 agent 有一条 epoch，**只增不减**；令牌里带签发时的 epoch（I11 的 `IssuedToken.epoch`）。
 * - 判定「令牌是否已失效」= `token.epoch < 当前 epoch`：库里没行 = 从未吊销过 = 当前 0，任何 epoch 都放行。
 *   （I09 的 DDL 注释说「无行 = epoch 1」，那是「默认基线」的写法；比较时按 0 处理才不会把
 *   I11 缺省签发的 `epoch=0` 令牌全部打成失效。此处与 DDL 注释的差异已在回执里登记。）
 * - 令牌 epoch **大于**当前值也拒：服务端 epoch 只增，令牌不该比库新；出现即说明库回滚或令牌被拼装。
 *
 * 为什么缓存 30s：鉴权路径每次请求都要问 epoch。一次 DB 往返换来的是每个令牌 30s 内最多错放一次
 * （吊销后最长 30s 生效），换来的是 PG 抖动不会把整条鉴权链路打挂。**写侧（吊销）必须主动失效缓存**，
 * 否则「刚吊销还在用」的窗口等于 TTL。
 */

/** 缓存 TTL：30s（v2 §4.1 定的「吊销最长 30s 生效」）。 */
export const REVOCATION_CACHE_TTL_MS = 30_000;
export const REVOCATION_SERVICE = 'REVOCATION_SERVICE';
export const REVOCATION_STORE = 'REVOCATION_STORE';

/** `revocation_epoch` 一行（`epoch` 已归一成 number）。 */
export interface RevocationEpoch {
  agentId: string;
  epoch: number;
  reason: string;
  updatedAt: string;
}

/** 存储端口：查询与递增。实现见 `PgRevocationStore`；测试用假实现即可。 */
export interface RevocationStore {
  getEpoch(agentId: string): Promise<RevocationEpoch | null>;
  /** 递增并返回新值；无行时插入 epoch=1。 */
  bumpEpoch(agentId: string, reason: string): Promise<RevocationEpoch>;
}

export type RevocationRejection = 'stale-epoch' | 'epoch-from-future';

export type RevocationCheck =
  | { ok: true; epoch: number; cached: boolean }
  | { ok: false; reason: RevocationRejection; epoch: number; tokenEpoch: number; cached: boolean };

/** 存储不可用：鉴权路径必须当作「拒绝」（fail-closed），而不是放行。 */
export class RevocationUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RevocationUnavailableError';
  }
}

interface CacheEntry {
  /** 当前 epoch；0 = 库里没有该 agent 的吊销记录。 */
  epoch: number;
  /** 过期时刻（ms）。 */
  expiresAt: number;
}

export interface RevocationServiceOptions {
  ttlMs?: number;
  /** 注入时钟（测试用）。 */
  now?: () => number;
}

@Injectable()
export class RevocationService {
  private readonly logger = new Logger(RevocationService.name);
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, CacheEntry>();
  /** 单飞：同一 agent 的并发查询只打一次库。 */
  private readonly inflight = new Map<string, Promise<number>>();

  constructor(
    private readonly store: RevocationStore,
    options: RevocationServiceOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? REVOCATION_CACHE_TTL_MS;
    if (!Number.isFinite(this.ttlMs) || this.ttlMs < 0) {
      throw new Error(`RevocationService：ttlMs 非法（${String(this.ttlMs)}）`);
    }
    this.now = options.now ?? Date.now;
  }

  /**
   * 当前 epoch（0 = 从未吊销）。命中缓存直接返回；未命中查库并缓存 30s。
   * 存储失败不缓存、上抛 `RevocationUnavailableError`。
   */
  async epochOf(agentId: string): Promise<number> {
    this.requireAgentId(agentId);
    const hit = this.cache.get(agentId);
    if (hit && hit.expiresAt > this.now()) return hit.epoch;

    const pending = this.inflight.get(agentId);
    if (pending) return pending;

    const task = (async () => {
      try {
        const row = await this.store.getEpoch(agentId);
        const epoch = row?.epoch ?? 0;
        if (!Number.isSafeInteger(epoch) || epoch < 0) {
          throw new RevocationUnavailableError(
            `revocation_epoch 数据非法：${agentId} epoch=${String(row?.epoch)}`,
          );
        }
        this.cache.set(agentId, { epoch, expiresAt: this.now() + this.ttlMs });
        return epoch;
      } catch (error) {
        if (error instanceof RevocationUnavailableError) throw error;
        throw new RevocationUnavailableError(
          `吊销 epoch 查询失败（${agentId}）：${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      } finally {
        this.inflight.delete(agentId);
      }
    })();
    this.inflight.set(agentId, task);
    return task;
  }

  /**
   * 判定令牌 epoch 是否仍然有效。**不抛错**（除存储不可用），只回 `{ok:false, reason}`：
   * 鉴权路径把「库里查不到 / 查询失败」和「令牌过期」混成 500 会泄露存在性，也会让 PG 抖动变成登录风暴。
   */
  async check(agentId: string, tokenEpoch: number): Promise<RevocationCheck> {
    const wasCached = this.isCached(agentId);
    const current = await this.epochOf(agentId);
    const cached = wasCached && this.isCached(agentId);
    if (!Number.isSafeInteger(tokenEpoch) || tokenEpoch < 0) {
      // 令牌自身形状非法：按「已失效」拒，不额外造原因码（签名层已挡过一次，这里只兜脏 claim）
      return { ok: false, reason: 'stale-epoch', epoch: current, tokenEpoch, cached };
    }
    if (tokenEpoch < current) {
      return { ok: false, reason: 'stale-epoch', epoch: current, tokenEpoch, cached };
    }
    if (tokenEpoch > current) {
      return { ok: false, reason: 'epoch-from-future', epoch: current, tokenEpoch, cached };
    }
    return { ok: true, epoch: current, cached };
  }

  /** 递增 epoch 并**立即**失效缓存（吊销必须先于下一次鉴权生效）。 */
  async bump(agentId: string, reason = ''): Promise<RevocationEpoch> {
    this.requireAgentId(agentId);
    try {
      const row = await this.store.bumpEpoch(agentId, reason);
      this.cache.set(agentId, { epoch: row.epoch, expiresAt: this.now() + this.ttlMs });
      this.inflight.delete(agentId);
      this.logger.log(`吊销 epoch 递增：${agentId} → ${row.epoch}`);
      return row;
    } catch (error) {
      // 写失败必须让缓存作废：否则「以为吊销了」的旧 epoch 会被缓存继续放行
      this.cache.delete(agentId);
      throw new RevocationUnavailableError(
        `吊销 epoch 递增失败（${agentId}）：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  /** 主动失效（跨进程吊销、运维手工改库、测试用）；不传则清空整表缓存。 */
  invalidate(agentId?: string): void {
    if (agentId === undefined) {
      this.cache.clear();
      this.inflight.clear();
      return;
    }
    this.requireAgentId(agentId);
    this.cache.delete(agentId);
    this.inflight.delete(agentId);
  }

  /** 观测：缓存条数与某 agent 是否在有效期内（供健康检查/看板用）。 */
  stats(): { size: number; ttlMs: number } {
    this.pruneExpired();
    return { size: this.cache.size, ttlMs: this.ttlMs };
  }

  private isCached(agentId: string): boolean {
    const hit = this.cache.get(agentId);
    return hit !== undefined && hit.expiresAt > this.now();
  }

  private pruneExpired(): void {
    const at = this.now();
    for (const [key, entry] of this.cache) {
      if (entry.expiresAt <= at) this.cache.delete(key);
    }
  }

  private requireAgentId(agentId: string): void {
    if (typeof agentId !== 'string' || agentId === '') {
      throw new Error('RevocationService：agentId 不能为空');
    }
  }
}

/** Postgres 实现（`revocation_epoch`，I09 DDL）。无行 → `null`，由服务按 epoch 0 处理。 */
export class PgRevocationStore implements RevocationStore {
  constructor(private readonly pool: PgPoolLike) {}

  async getEpoch(agentId: string): Promise<RevocationEpoch | null> {
    const { rows } = await this.pool.query(
      'SELECT agent_id, epoch, reason, updated_at FROM revocation_epoch WHERE agent_id = $1',
      [agentId],
    );
    return rows.length === 0 ? null : mapEpoch(rows[0]);
  }

  async bumpEpoch(agentId: string, reason: string): Promise<RevocationEpoch> {
    const { rows } = await this.pool.query(
      `INSERT INTO revocation_epoch (agent_id, epoch, reason, updated_at)
       VALUES ($1, 1, $2, now())
       ON CONFLICT (agent_id) DO UPDATE
         SET epoch = revocation_epoch.epoch + 1,
             reason = EXCLUDED.reason,
             updated_at = now()
       RETURNING agent_id, epoch, reason, updated_at`,
      [agentId, reason],
    );
    if (rows.length === 0) throw new Error(`revocation_epoch 递增无返回行：${agentId}`);
    return mapEpoch(rows[0]);
  }
}

function mapEpoch(row: Record<string, unknown> | undefined): RevocationEpoch {
  if (row === undefined) throw new Error('revocation_epoch 查询返回空行');
  const epoch = Number(row.epoch);
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new Error(`revocation_epoch.epoch 非法：${String(row.epoch)}`);
  }
  return {
    agentId: String(row.agent_id),
    epoch,
    reason: String(row.reason ?? ''),
    updatedAt: toIso(row.updated_at, 'revocation_epoch.updated_at'),
  };
}
