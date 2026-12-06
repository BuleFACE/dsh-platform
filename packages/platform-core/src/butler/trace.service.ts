/**
 * B29-I49 · trace 聚合：`wake_log` × C7 事件 → 触发源 / 思考 / 动作 / 耗时。
 *
 * 定位：I48 的 `/v1/sessions/:id/trace` 只摊平 C7 投影（会话里发生了什么），它看不见
 * **"为什么会有这次会话"**——管家是被组织事件叫醒的，那一段在 `wake_log` 里。本条把两侧拼成
 * 一条时间线：唤醒段（谁触发、跑了多久、成没成）+ 会话段（思考/消息/工具调用）。
 *
 * 三条硬口径：
 *   1. **只读、不写**：本文件只 `SELECT`，不碰 `wake_log` 生命周期（start/finish 属 I44），
 *      不改表、不加索引（`session_id` 无索引，见 §三-3）。
 *   2. **同一次触发重试合成一段**：`wake_log` 刻意没有唯一约束（I45 会为同一 `trigger_event_id`
 *      再唤醒一次），所以聚合按 `trigger_event_id` 分组：`started_at` 取最早、`ended_at` 取最晚、
 *      次数如实标出。**不把重试画成两次唤醒**——对外看，"这次被叫醒"只有一次。
 *   3. **实施 I48 的 `TraceEnricher`**：返回 `{steps, trigger}`，失败/无数据时返回空对象，
 *      由 I48 决定回落基线（它已经写好 `degraded` 兜底，本文件不重复造兜底逻辑）。
 *
 * 边界：不解析事件语义（触发源只到 `event_id`，事件类型要等 I48 把 `OrgEvent` 灌进来）、
 * 不算 token/成本、不读审计。
 */

import type { Principal } from '@dsh/shared';
import type { PgPoolLike } from '../session/session-binding.js';
import type { C7RunStatus } from '../c7/c7.types.js';
import type { TraceEnricher, TraceStep, TraceTrigger } from '../c7/trace.controller.js';

/* ───────────────────────────── 端口 ───────────────────────────── */

/** `wake_log` 里聚合需要的最小列（与 I42 的 DDL 逐列对应）。 */
export interface WakeLogTraceRow {
  wakeId: string;
  orgId: string;
  triggerEventId: string;
  /** ISO 时间串（PG `timestamptz` 由驱动转好）。 */
  startedAt: string;
  endedAt: string | null;
  sessionId: string | null;
  outcome: 'running' | 'ok' | 'failed' | 'dead';
}

/** 读取端口：按会话取唤醒记录（新的在前）。测试给 fake，真机给 `PgWakeLogTraceQuery`。 */
export interface WakeLogTracePort {
  listBySession(input: { orgId: string; sessionId: string; limit: number }): Promise<WakeLogTraceRow[]>;
}

/** 默认实现：直接读 `wake_log`（不引 I42 仓储，因为它没有"按 session 查"的方法）。 */
export class PgWakeLogTraceQuery implements WakeLogTracePort {
  constructor(private readonly pool: PgPoolLike) {}

  async listBySession(input: { orgId: string; sessionId: string; limit: number }): Promise<WakeLogTraceRow[]> {
    const { rows } = await this.pool.query(
      `SELECT wake_id, org_id, trigger_event_id, started_at, ended_at, session_id, outcome
         FROM wake_log
        WHERE org_id = $1 AND session_id = $2
        ORDER BY started_at DESC
        LIMIT $3`,
      [input.orgId, input.sessionId, String(Math.max(1, Math.trunc(input.limit)))],
    );
    return rows.map(toRow);
  }
}

const WAKE_OUTCOMES = ['running', 'ok', 'failed', 'dead'] as const;

function toRow(row: Record<string, unknown>): WakeLogTraceRow {
  const outcome = row.outcome;
  if (typeof outcome !== 'string' || !(WAKE_OUTCOMES as readonly string[]).includes(outcome)) {
    throw new Error(`wake_log.outcome 非法：${String(outcome)}`);
  }
  const iso = (value: unknown): string | null => {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return value.toISOString();
    return String(value);
  };
  return {
    wakeId: String(row.wake_id),
    orgId: String(row.org_id),
    triggerEventId: String(row.trigger_event_id),
    startedAt: iso(row.started_at) ?? '',
    endedAt: iso(row.ended_at),
    sessionId: row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
    outcome: outcome as WakeLogTraceRow['outcome'],
  };
}

/* ───────────────────────────── 聚合结果 ───────────────────────────── */

/** 一段"被叫醒"：同一 `trigger_event_id` 的所有尝试合成一段。 */
export interface WakeSegment {
  triggerEventId: string;
  /** 最早一次 `started_at`（ISO）。 */
  startedAt: string;
  /** 最晚一次 `ended_at`；还有 `running` 时为空。 */
  endedAt: string | null;
  /** 尝试次数（I45 重试会 >1）。 */
  attempts: number;
  /** 末次结果（按 `started_at` 最后那条）。 */
  outcome: WakeLogTraceRow['outcome'];
  wakeId: string;
}

export interface TraceAggregate {
  trigger?: TraceTrigger;
  steps: TraceStep[];
  wakes: WakeSegment[];
  /** 唤醒段耗时合计（毫秒）；没有任何已结束的唤醒时省略。 */
  wakeMs?: number;
}

/** 一次最多往回看多少条唤醒记录（正常演示会话远小于此）。 */
export const TRACE_WAKE_LIMIT = 50;

/* ───────────────────────────── 实现 ───────────────────────────── */

function ms(iso: string | null): number | undefined {
  if (iso === null || iso === '') return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : undefined;
}

/** `wake_log.outcome` → 时间线状态（对外只有 C7 那六个状态可表达）。 */
function statusOf(outcome: WakeLogTraceRow['outcome']): C7RunStatus {
  if (outcome === 'ok') return 'completed';
  if (outcome === 'running') return 'running';
  return 'failed';
}

/** 按 `trigger_event_id` 把多条尝试合成一段（started 最早、ended 最晚、末次结果为准）。 */
export function toWakeSegments(rows: readonly WakeLogTraceRow[]): WakeSegment[] {
  const byTrigger = new Map<string, WakeLogTraceRow[]>();
  for (const row of rows) {
    const list = byTrigger.get(row.triggerEventId);
    if (list === undefined) byTrigger.set(row.triggerEventId, [row]);
    else list.push(row);
  }
  const segments: WakeSegment[] = [];
  for (const [triggerEventId, list] of byTrigger) {
    const sorted = [...list].sort((a, b) => (ms(a.startedAt) ?? 0) - (ms(b.startedAt) ?? 0));
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    if (first === undefined || last === undefined) continue;
    const ends = sorted.map((r) => ms(r.endedAt)).filter((v): v is number => v !== undefined);
    segments.push({
      triggerEventId,
      startedAt: first.startedAt,
      endedAt: ends.length === 0 ? null : new Date(Math.max(...ends)).toISOString(),
      attempts: sorted.length,
      outcome: last.outcome,
      wakeId: last.wakeId,
    });
  }
  return segments.sort((a, b) => (ms(a.startedAt) ?? 0) - (ms(b.startedAt) ?? 0));
}

/** 唤醒段 → 时间线步（每段一步，带耗时；重试次数写进标题）。 */
function wakeSteps(segments: readonly WakeSegment[]): TraceStep[] {
  return segments.map((segment, index) => {
    const at = ms(segment.startedAt);
    const end = ms(segment.endedAt);
    const retry = segment.attempts > 1 ? `（重试 ${String(segment.attempts - 1)} 次）` : '';
    const step: TraceStep = {
      index,
      kind: 'status',
      title: `唤醒 · ${segment.triggerEventId}${retry}`,
      status: statusOf(segment.outcome),
      ...(at === undefined ? {} : { at }),
      ...(at === undefined || end === undefined || end < at ? {} : { durationMs: end - at }),
    };
    return step;
  });
}

/** 两段时间线合并：全都有时间戳就按时间排，否则"唤醒段在前、会话段在后"（稳定、不猜）。 */
function mergeTimeline(wake: readonly TraceStep[], session: readonly TraceStep[]): TraceStep[] {
  const allHaveTime = [...wake, ...session].every((s) => s.at !== undefined);
  const merged = allHaveTime
    ? [...wake, ...session].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    : [...wake, ...session];
  return merged.map((step, index) => ({ ...step, index }));
}

/**
 * trace 聚合服务：实现 I48 的 `TraceEnricher`。
 *
 * 装配（I46/I35）时给一个 `WakeLogTracePort`（真机是 `new PgWakeLogTraceQuery(pool)`）即可；
 * 不给端口就无法聚合，构造期直接抛（不给"静默空聚合"留口子）。
 */
export class TraceService implements TraceEnricher {
  constructor(private readonly deps: { wakeLogs: WakeLogTracePort; limit?: number }) {
    if (deps.wakeLogs === undefined) throw new Error('TraceService：缺 wakeLogs 端口');
  }

  async enrich(input: {
    sessionId: string;
    orgId: string;
    viewer: Principal;
    steps: readonly TraceStep[];
    wakeId?: string;
  }): Promise<{ steps?: TraceStep[]; trigger?: TraceTrigger }> {
    const aggregate = await this.aggregate({
      sessionId: input.sessionId,
      orgId: input.orgId,
      steps: input.steps,
    });
    // 没有任何唤醒记录 = 这条会话不是管家叫醒的（或 wake_log 还没落），**不接管**基线：
    // 回空对象，让 I48 原样用自己的投影（否则会把基线的 steps 再包一层、序号也重排）。
    if (aggregate.wakes.length === 0) return {};
    return {
      steps: aggregate.steps,
      ...(aggregate.trigger === undefined ? {} : { trigger: aggregate.trigger }),
    };
  }

  /** 显式聚合口：`enrich` 之外的调用方（排障页、CLI）要拿 `wakes`/`wakeMs` 时用它。 */
  async aggregate(input: {
    sessionId: string;
    orgId: string;
    steps: readonly TraceStep[];
  }): Promise<TraceAggregate> {
    const rows = await this.deps.wakeLogs.listBySession({
      orgId: input.orgId,
      sessionId: input.sessionId,
      limit: this.deps.limit ?? TRACE_WAKE_LIMIT,
    });
    const wakes = toWakeSegments(rows);
    if (wakes.length === 0) return { steps: [...input.steps], wakes: [] };

    const steps = mergeTimeline(wakeSteps(wakes), input.steps);
    const durations = wakes
      .map((w) => {
        const at = ms(w.startedAt);
        const end = ms(w.endedAt);
        return at === undefined || end === undefined || end < at ? undefined : end - at;
      })
      .filter((v): v is number => v !== undefined);

    const latest = wakes[wakes.length - 1];
    const trigger: TraceTrigger | undefined =
      latest === undefined
        ? undefined
        : {
            source: 'org-event',
            eventId: latest.triggerEventId,
            wakeId: latest.wakeId,
            at: latest.startedAt,
          };

    return {
      steps,
      wakes,
      ...(trigger === undefined ? {} : { trigger }),
      ...(durations.length === 0 ? {} : { wakeMs: durations.reduce((a, b) => a + b, 0) }),
    };
  }
}
