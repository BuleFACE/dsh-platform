/**
 * B29-I33 · 消费侧幂等表 `processed_event`（v2 §4.1 / R13）。
 *
 * 为什么必须有它：NATS 只保证「同一 Msg-Id 在 duplicate_window（2 分钟）内不重复落流」。
 * 一旦消费者 ack 超时、连接断开、consumer 重建，server 会**重投**同一条消息；更麻烦的是
 * ticker 两次扫到同一条到期日程会产出**两条不同 event_id** 却表达同一业务事实的事件（靠 `idempotency_key`
 * 才能认出来）。I31 的发布器只能挡住前者的一半，后者只能在这里挡。
 *
 * 三态设计（不是简单的「见过就跳过」）：
 *   - `processing`：某个消费者正在处理（持租约 `lease_until`）；
 *   - `done`：处理完成，永久去重锚点；
 *   - 行不存在：没处理过。
 *
 * 为什么要有租约：只有「见过就跳过」的话，消费者在 ack 前崩掉会留下一条永远 `processing` 的行，
 * 重投也被当成重复——**事件静默丢失**。租约到期后允许另一个消费者接手（`takeover=true`，
 * `attempts` 累加），既不丢事件，也不会两个消费者同时处理。
 *
 * 去重键两层：
 *   1. 主键 `(consumer, event_id)`：同一条消息重投；
 *   2. 唯一索引 `(consumer, idempotency_key) WHERE idempotency_key IS NOT NULL`：两条不同消息
 *      表达同一业务事实。**按 consumer 隔离**：不同消费者必须各自处理一遍（CQRS 多投影的常态）。
 *
 * DDL 载体：本条白名单只给这一个文件，故 `PROCESSED_EVENT_DDL` 常量是唯一权威，`org/migrations/*.sql`
 * 的对应文件随 I28/I60 整理 `org/migrations` 时补（与 I24 的 `TASK_DDL` 同一套办法）。
 */

import type { PgPoolLike } from '../../session/session-binding.js';

/** 消费侧幂等表 DDL（唯一权威；幂等可重跑）。 */
export const PROCESSED_EVENT_DDL = `-- B29-I33 · 消费侧幂等表（v2 §4.1 / R13）：挡住 NATS 重投与「不同 event_id、同一业务事实」。
-- 代码侧 PROCESSED_EVENT_DDL 常量（../dedupe.repository.ts）与本段逐字一致，测试设防漂移闸门。
CREATE TABLE IF NOT EXISTS processed_event (
  consumer         TEXT NOT NULL CHECK (consumer <> ''),
  event_id         TEXT NOT NULL CHECK (event_id <> ''),
  idempotency_key  TEXT,
  status           TEXT NOT NULL DEFAULT 'processing'
                   CHECK (status IN ('processing','done')),
  attempts         INTEGER NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  lease_until      TIMESTAMPTZ NOT NULL,
  processed_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id),
  CONSTRAINT chk_processed_done_at CHECK (status <> 'done' OR processed_at IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_processed_event_key
  ON processed_event (consumer, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_processed_event_done
  ON processed_event (status, processed_at);
`;

/** 默认租约：一次处理（含一次模型调用）不应超过 60s；超时即认为持有者已死。 */
export const DEFAULT_LEASE_MS = 60_000;

export const PROCESSED_EVENT_STATUSES = ['processing', 'done'] as const;
export type ProcessedEventStatus = (typeof PROCESSED_EVENT_STATUSES)[number];

export interface ProcessedEventRow {
  consumer: string;
  eventId: string;
  idempotencyKey: string | null;
  status: ProcessedEventStatus;
  attempts: number;
  leaseUntil: string;
  processedAt: string | null;
  createdAt: string;
}

export interface ClaimInput {
  consumer: string;
  eventId: string;
  /** 业务幂等键（I29 信封的 `idempotency_key`）；给了才参与第二层去重。 */
  idempotencyKey?: string;
  /** 租约长度（毫秒），默认 60s。 */
  leaseMs?: number;
  /** 判「租约是否过期」的时钟（测试用）。 */
  now?: Date;
}

export type ClaimResult =
  | { claimed: true; takeover: boolean; attempts: number; leaseUntil: string }
  | {
      claimed: false;
      reason: 'done' | 'in-flight' | 'duplicate-key';
      processedAt: string | null;
      eventId: string;
    };

const COLUMNS =
  'consumer, event_id, idempotency_key, status, attempts, lease_until, processed_at, created_at';

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function requireNonEmpty(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`processed_event.${label} 不能为空`);
  }
  return value.trim();
}

function normalizeLease(value: number | undefined): number {
  const lease = value ?? DEFAULT_LEASE_MS;
  if (!Number.isInteger(lease) || lease < 1) {
    throw new Error(`processed_event.leaseMs 必须是正整数（实际 ${String(value)}）`);
  }
  return lease;
}

function mapRow(row: Record<string, unknown> | undefined): ProcessedEventRow {
  if (row === undefined) throw new Error('processed_event 查询返回空行');
  const status = row.status;
  if (status !== 'processing' && status !== 'done') {
    throw new Error(`processed_event 状态非法：${String(status)}`);
  }
  return {
    consumer: String(row.consumer),
    eventId: String(row.event_id),
    idempotencyKey: row.idempotency_key === null || row.idempotency_key === undefined
      ? null
      : String(row.idempotency_key),
    status,
    attempts: Number(row.attempts),
    leaseUntil: iso(row.lease_until) ?? '',
    processedAt: iso(row.processed_at),
    createdAt: iso(row.created_at) ?? '',
  };
}

export class ProcessedEventRepository {
  constructor(private readonly pool: PgPoolLike) {}

  /**
   * 申请处理权。三种结果：
   *   - `claimed:true`：行是新建的（`takeover:false`）或接手了过期租约（`takeover:true`），**该由你处理**；
   *   - `claimed:false, reason:'done'`：处理过，跳过；
   *   - `claimed:false, reason:'in-flight'`：别人正在处理（租约未过期），跳过；
   *   - `claimed:false, reason:'duplicate-key'`：同 `idempotency_key` 的另一条消息已处理完，跳过。
   */
  async claim(input: ClaimInput): Promise<ClaimResult> {
    const consumer = requireNonEmpty(input.consumer, 'consumer');
    const eventId = requireNonEmpty(input.eventId, 'eventId');
    const idempotencyKey =
      typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim() !== ''
        ? input.idempotencyKey.trim()
        : undefined;
    const leaseMs = normalizeLease(input.leaseMs);
    const now = input.now ?? new Date();

    // 第一层：同 event_id 重投。先插入争取所有权。
    // 注意 `ON CONFLICT DO NOTHING` **不带列**：两个唯一约束（主键 + idempotency_key 的部分唯一索引）
    // 都要被吞掉；若只写 `ON CONFLICT (consumer, event_id)`，撞上幂等键唯一索引会直接抛 23505，
    // 把「同一业务事实的第二条消息」变成一条没人接的异常。
    const inserted = await this.pool.query(
      `INSERT INTO processed_event (consumer, event_id, idempotency_key, status, attempts, lease_until)
       VALUES ($1, $2, $3, 'processing', 1, $4)
       ON CONFLICT DO NOTHING
       RETURNING ${COLUMNS}`,
      [consumer, eventId, idempotencyKey ?? null, new Date(now.getTime() + leaseMs).toISOString()],
    );
    if (inserted.rows.length > 0) {
      const row = mapRow(inserted.rows[0]);
      return { claimed: true, takeover: false, attempts: row.attempts, leaseUntil: row.leaseUntil };
    }

    // 第二层：同 idempotency_key 的另一条消息（event_id 不同）。唯一索引会把它挡成「已存在」。
    // 这里不区分「是哪个唯一约束冲突的」，直接按业务键查一次，命中且 done 就回 duplicate-key。
    if (idempotencyKey !== undefined) {
      const sameKey = await this.pool.query(
        `SELECT ${COLUMNS} FROM processed_event
          WHERE consumer = $1 AND idempotency_key = $2
          ORDER BY created_at ASC LIMIT 1`,
        [consumer, idempotencyKey],
      );
      if (sameKey.rows.length > 0) {
        const row = mapRow(sameKey.rows[0]);
        if (row.eventId !== eventId) {
          if (row.status === 'done') {
            return { claimed: false, reason: 'duplicate-key', processedAt: row.processedAt, eventId: row.eventId };
          }
          // 同一业务键的另一条消息还在处理：等同 in-flight，不去抢（避免双跑）
          return { claimed: false, reason: 'in-flight', processedAt: row.processedAt, eventId: row.eventId };
        }
      }
    }

    const existing = await this.pool.query(
      `SELECT ${COLUMNS} FROM processed_event WHERE consumer = $1 AND event_id = $2`,
      [consumer, eventId],
    );
    if (existing.rows.length === 0) {
      // 插入没成功、按 event_id 又查不到：只可能是 idempotency_key 撞上了别的 event_id 且刚被清理，
      // 视作由别人持有，安全侧回 in-flight 让上层稍后重投。
      return { claimed: false, reason: 'in-flight', processedAt: null, eventId };
    }
    const row = mapRow(existing.rows[0]);
    if (row.status === 'done') {
      return { claimed: false, reason: 'done', processedAt: row.processedAt, eventId: row.eventId };
    }

    // 处理中：租约过期才允许接手（条件 UPDATE 保证只有一个接手者）
    const takeover = await this.pool.query(
      `UPDATE processed_event
          SET lease_until = $3, attempts = attempts + 1
        WHERE consumer = $1 AND event_id = $2 AND status = 'processing' AND lease_until <= $4
        RETURNING ${COLUMNS}`,
      [consumer, eventId, new Date(now.getTime() + leaseMs).toISOString(), now.toISOString()],
    );
    if (takeover.rows.length > 0) {
      const taken = mapRow(takeover.rows[0]);
      return { claimed: true, takeover: true, attempts: taken.attempts, leaseUntil: taken.leaseUntil };
    }
    return { claimed: false, reason: 'in-flight', processedAt: null, eventId };
  }

  /** 处理成功：置 `done` 并把业务键钉住（后续同键消息直接判重复）。 */
  async complete(input: { consumer: string; eventId: string; now?: Date }): Promise<boolean> {
    const consumer = requireNonEmpty(input.consumer, 'consumer');
    const eventId = requireNonEmpty(input.eventId, 'eventId');
    const at = (input.now ?? new Date()).toISOString();
    const { rows } = await this.pool.query(
      `UPDATE processed_event
          SET status = 'done', processed_at = $3
        WHERE consumer = $1 AND event_id = $2
        RETURNING ${COLUMNS}`,
      [consumer, eventId, at],
    );
    return rows.length > 0;
  }

  /**
   * 处理失败：删掉占位，让 NATS 重投后能立刻重试（而不是等租约过期）。
   * 只删 `processing` 的行——`done` 是永久锚点，失败路径不许碰。
   */
  async release(input: { consumer: string; eventId: string }): Promise<boolean> {
    const consumer = requireNonEmpty(input.consumer, 'consumer');
    const eventId = requireNonEmpty(input.eventId, 'eventId');
    const { rows } = await this.pool.query(
      `DELETE FROM processed_event
        WHERE consumer = $1 AND event_id = $2 AND status = 'processing'
        RETURNING event_id`,
      [consumer, eventId],
    );
    return rows.length > 0;
  }

  /** 只读判定（给「重放前先问问」的场景；正常消费走 `claim`）。 */
  async isProcessed(input: { consumer: string; eventId?: string; idempotencyKey?: string }): Promise<boolean> {
    const consumer = requireNonEmpty(input.consumer, 'consumer');
    const eventId = typeof input.eventId === 'string' && input.eventId !== '' ? input.eventId : undefined;
    const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey !== '' ? input.idempotencyKey : undefined;
    if (eventId === undefined && key === undefined) {
      throw new Error('processed_event.isProcessed：eventId 与 idempotencyKey 至少给一个');
    }
    const where: string[] = ['consumer = $1', "status = 'done'"];
    const params: unknown[] = [consumer];
    if (eventId !== undefined) {
      params.push(eventId);
      where.push(`event_id = $${params.length}`);
    } else {
      params.push(key);
      where.push(`idempotency_key = $${params.length}`);
    }
    const { rows } = await this.pool.query(
      `SELECT 1 FROM processed_event WHERE ${where.join(' AND ')} LIMIT 1`,
      params,
    );
    return rows.length > 0;
  }

  /** 单条读取（排障用）。 */
  async get(consumer: string, eventId: string): Promise<ProcessedEventRow | null> {
    requireNonEmpty(consumer, 'consumer');
    requireNonEmpty(eventId, 'eventId');
    const { rows } = await this.pool.query(
      `SELECT ${COLUMNS} FROM processed_event WHERE consumer = $1 AND event_id = $2`,
      [consumer, eventId],
    );
    return rows.length === 0 ? null : mapRow(rows[0]);
  }

  /**
   * 清理 `done` 超过保留期的行。**只删 done**：`processing` 行要么在跑、要么在等租约接手，
   * 删了会让重投重新跑一遍（重复执行比多留一行更危险）。
   * 保留期必须明显大于 NATS 的 `max_age`（7 天）——否则流里还在的消息会被当成没处理过。
   */
  async prune(input: { olderThanDays: number; now?: Date }): Promise<number> {
    if (!Number.isInteger(input.olderThanDays) || input.olderThanDays <= 0) {
      throw new Error(`processed_event.prune：olderThanDays 必须是正整数（实际 ${String(input.olderThanDays)}）`);
    }
    const { rows } = await this.pool.query(
      `DELETE FROM processed_event
        WHERE status = 'done' AND processed_at < $1
        RETURNING event_id`,
      [new Date((input.now ?? new Date()).getTime() - input.olderThanDays * 86_400_000).toISOString()],
    );
    return rows.length;
  }

  /** 观测：按 consumer 统计三态（健康检查/看板用）。 */
  async stats(consumer: string): Promise<{ processing: number; done: number; oldestLease: string | null }> {
    requireNonEmpty(consumer, 'consumer');
    const { rows } = await this.pool.query(
      `SELECT status, COUNT(*)::int AS n, MIN(lease_until) AS oldest_lease
         FROM processed_event WHERE consumer = $1 GROUP BY status`,
      [consumer],
    );
    let processing = 0;
    let done = 0;
    let oldestLease: string | null = null;
    for (const row of rows) {
      if (row.status === 'processing') {
        processing = Number(row.n);
        oldestLease = iso(row.oldest_lease);
      } else if (row.status === 'done') {
        done = Number(row.n);
      }
    }
    return { processing, done, oldestLease };
  }
}

/** DI 注入 token（I35 装配用）。 */
export const PROCESSED_EVENT_REPOSITORY = 'PROCESSED_EVENT_REPOSITORY';
