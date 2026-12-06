/**
 * B29-I42 · butler 唤醒日志仓储（G2 / G3 / G6 的唯一凭据）。
 *
 * 为什么单独一张表：管家「不是被端点调用、而是自己醒的」，所以它必须留下**可倒查的痕迹**——
 * 谁触发的（trigger_event_id）、什么时候起（started_at）、什么时候落（ended_at）、唤醒里跑成了什么
 * （outcome）、落到了哪个会话（session_id）。没有这张表，G2「10s 内 outcome=ok」、G3「`dsh agent log`
 * 能看到管家动过」、G6「重启不丢不重」三条门都没有凭据。
 *
 * 边界：
 *   - 本文件只做 PG 读写 + 生命周期守卫（running → 终态单向，不可回退、不可二次 finish），
 *     **不负责去重**。同一 `trigger_event_id` 允许多条：I45 的退避重试会再次唤醒同一个触发事件，
 *     把「重试」写成唯一约束会把重试变成写入失败。防重复唤醒是 I43 串行队列的职责。
 *   - 不建 `butler.module.ts`（I46）、不建 `butler/migrations/migrate.ts`（I59 接线），
 *     本文件未接线前是纯库，不改变任何现有运行行为。
 */

import { generateUlid } from '@dsh/shared';
import type { PgPoolLike } from '../session/session-binding.js';

/** 唤醒结果取值。running 是初始态，其余三个为终态。 */
export const WAKE_LOG_OUTCOMES = ['running', 'ok', 'failed', 'dead'] as const;
export type WakeLogOutcome = (typeof WAKE_LOG_OUTCOMES)[number];

/** 终态集合：进入后不可再改（不给「failed 又改 ok」留口子）。 */
export const WAKE_LOG_TERMINAL_OUTCOMES = ['ok', 'failed', 'dead'] as const;
export type WakeLogTerminalOutcome = (typeof WAKE_LOG_TERMINAL_OUTCOMES)[number];

export function isWakeLogOutcome(value: unknown): value is WakeLogOutcome {
  return typeof value === 'string' && (WAKE_LOG_OUTCOMES as readonly string[]).includes(value);
}

export function isWakeLogTerminalOutcome(value: unknown): value is WakeLogTerminalOutcome {
  return (
    typeof value === 'string' && (WAKE_LOG_TERMINAL_OUTCOMES as readonly string[]).includes(value)
  );
}

export interface WakeLog {
  wakeId: string;
  orgId: string;
  triggerEventId: string;
  startedAt: string;
  endedAt: string | null;
  sessionId: string | null;
  outcome: WakeLogOutcome;
  /** 上游失败码 + message；成功或无上游细节时为 NULL。 */
  reason: string | null;
  /** 归属 agent id；未接通归属装配时为 NULL。 */
  agentId: string | null;
  /** 归属 preset id；未接通归属装配时为 NULL。 */
  presetId: string | null;
}

export interface WakeLogStartInput {
  orgId: string;
  triggerEventId: string;
  sessionId?: string | null;
}

export interface WakeLogFinishInput {
  outcome: WakeLogTerminalOutcome;
  sessionId?: string | null;
  /** 上游失败码 + message；不传 / null 时保留原值（start 落的行本就为 NULL）。 */
  reason?: string | null;
  /** 归属 agent id；不传 / null 时保留原值。 */
  agentId?: string | null;
  /** 归属 preset id；不传 / null 时保留原值。 */
  presetId?: string | null;
}

/**
 * DDL 唯一权威为 `migrations/001_wake_log.sql`；本常量与其逐字一致，
 * 测试读 .sql 与常量比对形成防漂移闸门（对齐 org / session 迁移惯例）。
 */
export const WAKE_LOG_DDL = `-- B29-I42 · butler 唤醒日志（G2 / G3 / G6 的唯一凭据）：管家每被唤起一次记一行。
-- 代码侧 WAKE_LOG_DDL 常量（../wake-log.repository.ts）与本文件逐字一致，测试设防漂移闸门。
-- 刻意不加唯一约束：I45 退避重试会让同一 trigger_event 产生多条记录；防重复唤醒由 I43 串行队列保证。
CREATE TABLE IF NOT EXISTS wake_log (
  wake_id          TEXT PRIMARY KEY,
  org_id           TEXT NOT NULL CHECK (org_id <> ''),
  trigger_event_id TEXT NOT NULL CHECK (trigger_event_id <> ''),
  started_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at         TIMESTAMPTZ,
  session_id       TEXT,
  outcome          TEXT NOT NULL DEFAULT 'running'
                   CHECK (outcome IN ('running','ok','failed','dead'))
);
CREATE INDEX IF NOT EXISTS idx_wake_log_org_started ON wake_log (org_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_wake_log_trigger     ON wake_log (trigger_event_id);
`;

/**
 * 002 迁移 DDL（I46 扩列）：`reason`（上游失败码 + message）、`agent_id` / `preset_id`（归属回填）。
 * 与 `migrations/002_wake_log_reason.sql` 逐字一致，测试读 .sql 与常量比对形成防漂移闸门。
 * 001 已在老库应用、不会重跑：本表不重建，只以幂等 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` 补三列。
 */
export const WAKE_LOG_REASON_DDL = `-- B30-I46 · wake_log 扩列：reason（上游失败码 + message）、agent_id / preset_id（归属回填）。
-- 代码侧 WAKE_LOG_REASON_DDL 常量（../wake-log.repository.ts）与本文件逐字一致，测试设防漂移闸门。
-- 001 已在老库应用、不会重跑：本表不重建，只以幂等 ALTER 补三列（IF NOT EXISTS）。
ALTER TABLE wake_log ADD COLUMN IF NOT EXISTS reason TEXT;
ALTER TABLE wake_log ADD COLUMN IF NOT EXISTS agent_id TEXT;
ALTER TABLE wake_log ADD COLUMN IF NOT EXISTS preset_id TEXT;
`;

const WAKE_LOG_COLUMNS =
  'wake_id, org_id, trigger_event_id, started_at, ended_at, session_id, outcome, reason, agent_id, preset_id';

function mapRow(row: Record<string, unknown> | undefined): WakeLog {
  if (row === undefined) throw new Error('wake_log 查询返回空行');
  if (!isWakeLogOutcome(row.outcome)) {
    throw new Error(`wake_log 结果非法：${String(row.outcome)}`);
  }
  return {
    wakeId: String(row.wake_id),
    orgId: String(row.org_id),
    triggerEventId: String(row.trigger_event_id),
    startedAt: String(row.started_at),
    endedAt: row.ended_at === null || row.ended_at === undefined ? null : String(row.ended_at),
    sessionId:
      row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
    outcome: row.outcome,
    reason: row.reason === null || row.reason === undefined ? null : String(row.reason),
    agentId: row.agent_id === null || row.agent_id === undefined ? null : String(row.agent_id),
    presetId: row.preset_id === null || row.preset_id === undefined ? null : String(row.preset_id),
  };
}

/** 唤醒日志仓储（platform-core 独占写）。 */
export class WakeLogRepository {
  constructor(private readonly pool: PgPoolLike) {}

  /** 开始一次唤醒：`wake_id = wk_ + ULID`，outcome 固定 running、ended_at 为空。 */
  async start(input: WakeLogStartInput): Promise<WakeLog> {
    if (typeof input.orgId !== 'string' || input.orgId === '') {
      throw new Error('wake_log.start 失败：orgId 不能为空');
    }
    if (typeof input.triggerEventId !== 'string' || input.triggerEventId === '') {
      throw new Error('wake_log.start 失败：triggerEventId 不能为空');
    }
    const wakeId = `wk_${generateUlid()}`;
    const { rows } = await this.pool.query(
      `INSERT INTO wake_log (wake_id, org_id, trigger_event_id, session_id, outcome)
       VALUES ($1, $2, $3, $4, 'running')
       RETURNING ${WAKE_LOG_COLUMNS}`,
      [wakeId, input.orgId, input.triggerEventId, input.sessionId ?? null],
    );
    return mapRow(rows[0]);
  }

  /**
   * 收尾：只允许 running → ok|failed|dead，同时写 ended_at 并（可选）回填 session_id。
   *
   * 用条件 UPDATE（`WHERE wake_id=$1 AND outcome='running'`）卡并发：两个 worker 同时收尾同一个
   * wake_id 时，第二个命中 0 行——不会被静默覆盖成"最后写的赢"。命中 0 行后再查一次以区分
   * 「不存在」与「已终态」，两种都抛错但错误文案不同，日志里能分清是脏数据还是重试。
   */
  async finish(wakeId: string, input: WakeLogFinishInput): Promise<WakeLog> {
    if (typeof wakeId !== 'string' || wakeId === '') {
      throw new Error('wake_log.finish 失败：wakeId 不能为空');
    }
    if (!isWakeLogTerminalOutcome(input.outcome)) {
      throw new Error(
        `wake_log.finish 非法结果：${String(input.outcome)}（只允许 ok/failed/dead，running 只能由 start 产生）`,
      );
    }
    const { rows } = await this.pool.query(
      `UPDATE wake_log
          SET outcome = $2,
              ended_at = now(),
              session_id = COALESCE($3, session_id),
              reason = COALESCE($4, reason),
              agent_id = COALESCE($5, agent_id),
              preset_id = COALESCE($6, preset_id)
        WHERE wake_id = $1 AND outcome = 'running'
        RETURNING ${WAKE_LOG_COLUMNS}`,
      [
        wakeId,
        input.outcome,
        input.sessionId ?? null,
        input.reason ?? null,
        input.agentId ?? null,
        input.presetId ?? null,
      ],
    );
    if (rows.length > 0) return mapRow(rows[0]);

    const existing = await this.get(wakeId);
    if (existing === null) {
      throw new Error(`wake_log.finish 失败：唤醒记录不存在 ${wakeId}`);
    }
    throw new Error(
      `wake_log.finish 失败：${wakeId} 已是终态 ${existing.outcome}，不允许二次收尾`,
    );
  }

  async get(wakeId: string): Promise<WakeLog | null> {
    const { rows } = await this.pool.query(
      `SELECT ${WAKE_LOG_COLUMNS} FROM wake_log WHERE wake_id = $1`,
      [wakeId],
    );
    return rows.length === 0 ? null : mapRow(rows[0]);
  }

  /**
   * 按组织倒查最近 N 次唤醒（`dsh agent log` 的数据源）。
   * 排序 `started_at DESC, wake_id DESC`：同一毫秒内多次唤醒也稳定，翻页不会重复/漏行。
   */
  async listByOrg(orgId: string, limit = 20): Promise<WakeLog[]> {
    if (typeof orgId !== 'string' || orgId === '') {
      throw new Error('wake_log.listByOrg 失败：orgId 不能为空');
    }
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error(`wake_log.listByOrg 失败：limit 必须是正整数，实际 ${String(limit)}`);
    }
    const { rows } = await this.pool.query(
      `SELECT ${WAKE_LOG_COLUMNS} FROM wake_log
        WHERE org_id = $1
        ORDER BY started_at DESC, wake_id DESC
        LIMIT $2`,
      [orgId, limit],
    );
    return rows.map((row) => mapRow(row));
  }

  /** 同一触发事件的唤醒条数（>1 即说明发生过退避重试，I45 用它判断是否还能再试）。 */
  async countByTrigger(orgId: string, triggerEventId: string): Promise<number> {
    if (typeof orgId !== 'string' || orgId === '') {
      throw new Error('wake_log.countByTrigger 失败：orgId 不能为空');
    }
    if (typeof triggerEventId !== 'string' || triggerEventId === '') {
      throw new Error('wake_log.countByTrigger 失败：triggerEventId 不能为空');
    }
    const { rows } = await this.pool.query(
      `SELECT count(*)::int AS total FROM wake_log WHERE org_id = $1 AND trigger_event_id = $2`,
      [orgId, triggerEventId],
    );
    const row = rows[0];
    if (row === undefined) return 0;
    const total = row.total;
    if (typeof total === 'number') return total;
    const parsed = Number(total);
    if (!Number.isFinite(parsed)) {
      throw new Error(`wake_log.countByTrigger 返回非数字：${String(total)}`);
    }
    return parsed;
  }

  /** 同一触发事件的全部唤醒（按时间正序，便于看「第 1 次 failed、第 2 次 ok」的重试链）。 */
  async listByTrigger(orgId: string, triggerEventId: string): Promise<WakeLog[]> {
    if (typeof orgId !== 'string' || orgId === '') {
      throw new Error('wake_log.listByTrigger 失败：orgId 不能为空');
    }
    if (typeof triggerEventId !== 'string' || triggerEventId === '') {
      throw new Error('wake_log.listByTrigger 失败：triggerEventId 不能为空');
    }
    const { rows } = await this.pool.query(
      `SELECT ${WAKE_LOG_COLUMNS} FROM wake_log
        WHERE org_id = $1 AND trigger_event_id = $2
        ORDER BY started_at ASC, wake_id ASC`,
      [orgId, triggerEventId],
    );
    return rows.map((row) => mapRow(row));
  }
}

/** DI 注入 token（I46 装配时用，本文件不建模块）。 */
export const WAKE_LOG_REPOSITORY = 'WAKE_LOG_REPOSITORY';
