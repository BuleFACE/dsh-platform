/**
 * B29-I26 · org 日程仓储（v2 §4.4 + ticker）。
 *
 * 用途：管家"给自己排下次唤醒"就是往 `schedule` 写一行；I36 的扫描器每 15s 扫到期项 → 发 `OrgEvent`，
 * **不直接调智能体**（I43 串行队列才决定谁去醒）。I39 的 `schedule.create` 工具也落在这张表上。
 *
 * 为什么不做 cron：B29 最小集只有"到点一次"和"每 N 秒一次"两种诉求，`repeat_every_seconds`
 * 足够表达（每天 = 86400）。cron 解析要引依赖、要处理时区、要处理夏令时，现在做是给自己挖坑；
 * 真要 cron 表达式，是加一列 + 加一个解析器，不改这张表的语义。
 *
 * 三态与"到点之后"：
 *   - `pending`：还没到点（或重复排程的下一轮）；`fire_at` 是下次该触发的时刻。
 *   - `fired`：**一次性**排程已触发，终态。
 *   - `cancelled`：取消，终态。
 *   重复排程触发后**不置 fired**，而是把 `fire_at` 推到下一轮、`status` 保持 pending、写 `last_fired_at`
 *   —— 这正是 `markFired(id, nextFireAt)` 的语义。若把重复排程也置 fired，第二次就永远不会触发。
 *
 * 边界：本文件只做 PG 读写 + 状态守卫；扫描与发事件（I36）、定时循环与手动触发端点（I37）、
 * 工具面（I39）、模块装配（I28）都不在这里。未接线前是纯库。
 */

import { toIso } from '../common/time.js';
import { generateUlid } from '@dsh/shared';
import type { PgPoolLike } from '../session/session-binding.js';

/** 日程状态三态。 */
export const SCHEDULE_STATUSES = ['pending', 'fired', 'cancelled'] as const;
export type ScheduleStatus = (typeof SCHEDULE_STATUSES)[number];

/** 日程归属主体类型。 */
export const SCHEDULE_OWNER_TYPES = ['agent', 'user', 'system'] as const;
export type ScheduleOwnerType = (typeof SCHEDULE_OWNER_TYPES)[number];

/** 重复间隔下限（秒）：低于 60s 的重复排程会让 ticker（15s 一轮）变成忙循环。 */
export const MIN_REPEAT_SECONDS = 60;

export function isScheduleStatus(value: unknown): value is ScheduleStatus {
  return typeof value === 'string' && (SCHEDULE_STATUSES as readonly string[]).includes(value);
}

export function isScheduleOwnerType(value: unknown): value is ScheduleOwnerType {
  return typeof value === 'string' && (SCHEDULE_OWNER_TYPES as readonly string[]).includes(value);
}

export interface Schedule {
  scheduleId: string;
  orgId: string;
  ownerType: ScheduleOwnerType;
  ownerId: string;
  title: string;
  payload: Record<string, unknown>;
  /** 下次该触发的时刻（ISO）。 */
  fireAt: string;
  /** null = 一次性。 */
  repeatEverySeconds: number | null;
  status: ScheduleStatus;
  lastFiredAt: string | null;
  createdAt: string;
}

export interface ScheduleCreateInput {
  orgId: string;
  ownerType: ScheduleOwnerType;
  ownerId: string;
  title?: string;
  payload?: Record<string, unknown>;
  fireAt: Date;
  repeatEverySeconds?: number | null;
}

/**
 * DDL 唯一权威为 `migrations/004_schedule.sql`；本常量与其逐字一致，
 * 测试读 .sql 与常量比对形成防漂移闸门。
 */
export const SCHEDULE_DDL = `-- B29-I26 · org 日程表（v2 §4.4 + ticker）：管家「给自己排下次唤醒」就是往这里写一行。
-- 代码侧 SCHEDULE_DDL 常量（../schedule.repository.ts）与本文件逐字一致，测试设防漂移闸门。
-- 刻意不做 cron：B29 最小集只需要「到点触发一次 / 每 N 秒重复」，用 repeat_every_seconds 表达，
-- 不引 cron 解析依赖（离线包里少一个依赖少一个坑）。真需要 cron 表达式时是在这之上再加列，不是改语义。
CREATE TABLE IF NOT EXISTS schedule (
  schedule_id          TEXT PRIMARY KEY,
  org_id               TEXT NOT NULL CHECK (org_id <> ''),
  owner_type           TEXT NOT NULL CHECK (owner_type IN ('agent','user','system')),
  owner_id             TEXT NOT NULL CHECK (owner_id <> ''),
  title                TEXT NOT NULL DEFAULT '',
  payload              JSONB NOT NULL DEFAULT '{}'::jsonb,
  fire_at              TIMESTAMPTZ NOT NULL,
  repeat_every_seconds INTEGER CHECK (repeat_every_seconds IS NULL OR repeat_every_seconds >= 60),
  status               TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending','fired','cancelled')),
  last_fired_at        TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_schedule_fired_at CHECK (status <> 'fired' OR last_fired_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_schedule_due     ON schedule (status, fire_at);
CREATE INDEX IF NOT EXISTS idx_schedule_org     ON schedule (org_id, status);
`;

const SCHEDULE_COLUMNS =
  'schedule_id, org_id, owner_type, owner_id, title, payload, fire_at, repeat_every_seconds, status, last_fired_at, created_at';

function mapRow(row: Record<string, unknown> | undefined): Schedule {
  if (row === undefined) throw new Error('schedule 查询返回空行');
  if (!isScheduleStatus(row.status)) throw new Error(`schedule 状态非法：${String(row.status)}`);
  if (!isScheduleOwnerType(row.owner_type)) {
    throw new Error(`schedule 归属类型非法：${String(row.owner_type)}`);
  }
  const payload = row.payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('schedule payload 不是对象');
  }
  const repeat = row.repeat_every_seconds;
  return {
    scheduleId: String(row.schedule_id),
    orgId: String(row.org_id),
    ownerType: row.owner_type,
    ownerId: String(row.owner_id),
    title: String(row.title ?? ''),
    payload: payload as Record<string, unknown>,
    fireAt: String(row.fire_at),
    repeatEverySeconds:
      repeat === null || repeat === undefined ? null : Number(repeat),
    status: row.status,
    lastFiredAt:
      row.last_fired_at === null || row.last_fired_at === undefined
        ? null
        : String(row.last_fired_at),
    createdAt: toIso(row.created_at, 'schedule.created_at'),
  };
}

export class ScheduleRepository {
  constructor(private readonly pool: PgPoolLike) {}

  /** 新建日程：`schedule_id = sch_ + ULID`，起始 pending。 */
  async create(input: ScheduleCreateInput): Promise<Schedule> {
    if (typeof input.orgId !== 'string' || input.orgId === '') {
      throw new Error('schedule.create 失败：orgId 不能为空');
    }
    if (!isScheduleOwnerType(input.ownerType)) {
      throw new Error(`schedule.create 非法 ownerType：${String(input.ownerType)}`);
    }
    if (typeof input.ownerId !== 'string' || input.ownerId === '') {
      throw new Error('schedule.create 失败：ownerId 不能为空');
    }
    if (!(input.fireAt instanceof Date) || Number.isNaN(input.fireAt.getTime())) {
      throw new Error('schedule.create 失败：fireAt 必须是合法 Date');
    }
    const repeat = input.repeatEverySeconds ?? null;
    if (repeat !== null) {
      if (!Number.isInteger(repeat) || repeat < MIN_REPEAT_SECONDS) {
        throw new Error(
          `schedule.create 失败：repeatEverySeconds 必须 >= ${MIN_REPEAT_SECONDS}（实际 ${String(repeat)}）`,
        );
      }
    }
    const payload = input.payload ?? {};
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('schedule.create 失败：payload 必须是对象');
    }

    const scheduleId = `sch_${generateUlid()}`;
    const { rows } = await this.pool.query(
      `INSERT INTO schedule (schedule_id, org_id, owner_type, owner_id, title, payload, fire_at, repeat_every_seconds)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
       RETURNING ${SCHEDULE_COLUMNS}`,
      [
        scheduleId,
        input.orgId,
        input.ownerType,
        input.ownerId,
        input.title ?? '',
        JSON.stringify(payload),
        input.fireAt.toISOString(),
        repeat,
      ],
    );
    return mapRow(rows[0]);
  }

  async get(scheduleId: string): Promise<Schedule | null> {
    const { rows } = await this.pool.query(
      `SELECT ${SCHEDULE_COLUMNS} FROM schedule WHERE schedule_id = $1`,
      [scheduleId],
    );
    return rows.length === 0 ? null : mapRow(rows[0]);
  }

  /**
   * 扫到期项（I36 直调）：`pending` 且 `fire_at <= now`，按 `fire_at` 升序、`schedule_id` 兜底稳定。
   * 只取 pending —— `fired`/`cancelled` 是终态，扫描器不该再看到它们。
   */
  async listDue(now: Date = new Date(), limit = 50): Promise<Schedule[]> {
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
      throw new Error('schedule.listDue 失败：now 必须是合法 Date');
    }
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error(`schedule.listDue 失败：limit 必须是正整数（实际 ${String(limit)}）`);
    }
    const { rows } = await this.pool.query(
      `SELECT ${SCHEDULE_COLUMNS} FROM schedule
        WHERE status = 'pending' AND fire_at <= $1
        ORDER BY fire_at ASC, schedule_id ASC
        LIMIT $2`,
      [now.toISOString(), limit],
    );
    return rows.map((row) => mapRow(row));
  }

  /**
   * 触发收尾。
   *   - `nextFireAt` 缺省：一次性排程 → `status='fired'`（终态）。
   *   - 给了 `nextFireAt`：重复排程 → `fire_at` 推到下一轮、`status` 保持 `pending`、写 `last_fired_at`。
   *
   * 条件 UPDATE（`WHERE schedule_id=$1 AND status='pending'`）卡并发：扫描器与手动触发同时打到
   * 同一条时，第二个命中 0 行 → 抛错，不会把同一次触发发两遍事件。
   */
  async markFired(scheduleId: string, nextFireAt?: Date | null): Promise<Schedule> {
    if (typeof scheduleId !== 'string' || scheduleId === '') {
      throw new Error('schedule.markFired 失败：scheduleId 不能为空');
    }
    if (nextFireAt !== undefined && nextFireAt !== null) {
      if (!(nextFireAt instanceof Date) || Number.isNaN(nextFireAt.getTime())) {
        throw new Error('schedule.markFired 失败：nextFireAt 必须是合法 Date');
      }
    }
    const next = nextFireAt ?? null;
    const sql =
      next === null
        ? `UPDATE schedule
              SET status = 'fired', last_fired_at = now()
            WHERE schedule_id = $1 AND status = 'pending'
            RETURNING ${SCHEDULE_COLUMNS}`
        : `UPDATE schedule
              SET fire_at = $2, last_fired_at = now()
            WHERE schedule_id = $1 AND status = 'pending'
            RETURNING ${SCHEDULE_COLUMNS}`;
    const params = next === null ? [scheduleId] : [scheduleId, next.toISOString()];
    const { rows } = await this.pool.query(sql, params);
    if (rows.length === 0) {
      const existing = await this.get(scheduleId);
      if (existing === null) {
        throw new Error(`schedule.markFired 失败：日程不存在 ${scheduleId}`);
      }
      throw new Error(
        `schedule.markFired 失败：${scheduleId} 已是 ${existing.status}，不能重复触发`,
      );
    }
    return mapRow(rows[0]);
  }

  /** 取消：只允许 pending → cancelled。已触发/已取消再取消抛错。 */
  async cancel(scheduleId: string): Promise<Schedule> {
    const { rows } = await this.pool.query(
      `UPDATE schedule
          SET status = 'cancelled'
        WHERE schedule_id = $1 AND status = 'pending'
        RETURNING ${SCHEDULE_COLUMNS}`,
      [scheduleId],
    );
    if (rows.length === 0) {
      const existing = await this.get(scheduleId);
      if (existing === null) {
        throw new Error(`schedule.cancel 失败：日程不存在 ${scheduleId}`);
      }
      throw new Error(`schedule.cancel 失败：${scheduleId} 已是 ${existing.status}，不能取消`);
    }
    return mapRow(rows[0]);
  }

  /** 按组织列日程（默认全状态；`dsh org config` 与工具面要看 pending 与已触发）。 */
  async listByOrg(
    orgId: string,
    opts?: { status?: ScheduleStatus; limit?: number },
  ): Promise<Schedule[]> {
    if (typeof orgId !== 'string' || orgId === '') {
      throw new Error('schedule.listByOrg 失败：orgId 不能为空');
    }
    const limit = opts?.limit ?? 100;
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error(`schedule.listByOrg 失败：limit 必须是正整数（实际 ${String(limit)}）`);
    }
    const status = opts?.status;
    if (status !== undefined && !isScheduleStatus(status)) {
      throw new Error(`schedule.listByOrg 失败：status 非法（${String(status)}）`);
    }
    const where = status === undefined ? 'WHERE org_id = $1' : 'WHERE org_id = $1 AND status = $2';
    const params = status === undefined ? [orgId, limit] : [orgId, status, limit];
    const limitParam = status === undefined ? '$2' : '$3';
    const { rows } = await this.pool.query(
      `SELECT ${SCHEDULE_COLUMNS} FROM schedule ${where}
        ORDER BY fire_at ASC, schedule_id ASC
        LIMIT ${limitParam}`,
      params,
    );
    return rows.map((row) => mapRow(row));
  }
}

/** DI 注入 token（I28 装配用）。 */
export const SCHEDULE_REPOSITORY = 'SCHEDULE_REPOSITORY';

/**
 * 计算重复排程的下一轮时刻。
 * 刻意用「上一轮 + N 秒」而不是「now + N 秒」：前者不会因为 ticker 晚醒而把排程越推越晚
 * （15s 一轮的抖动不该累积成 1 小时）。
 */
export function nextFireAtFor(schedule: Pick<Schedule, 'fireAt' | 'repeatEverySeconds'>, from?: Date): Date | null {
  if (schedule.repeatEverySeconds === null) return null;
  const base = from ?? new Date(schedule.fireAt);
  return new Date(base.getTime() + schedule.repeatEverySeconds * 1000);
}
