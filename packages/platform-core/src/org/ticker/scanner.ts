/**
 * B29-I36 · 到期扫描（v2 §4.4 / D-2）：schedules + task.due_at → `OrgEvent`。
 *
 * 这条是 D-2 自驱闭环的「引信」：ticker（I37）每 15s 调一次，把「到点了」翻成领域事件发进 `ORG_EVENTS`，
 * 后面的消费者（I34）+ 唤醒循环（I43）+ 唤醒执行（I44）才有活干。没有它，管家永远等不到醒。
 *
 * 四条硬口径：
 *   1. **同一到期项复用同一 `idempotency_key`**：`tick:<scheduleId>:<fireAt>` / `tick:<taskId>:<dueAt>`。
 *      `Nats-Msg-Id=event_id`（I31）只挡「同一条消息重投」；两次扫描扫出两条不同 `event_id` 的同一业务事实，
 *      只有 I33 的 `(consumer, idempotency_key)` 部分唯一索引挡得住——**键不稳定，去重就是摆设**。
 *   2. **排程的「抢占」在库里做**：`schedule.markFired` 是条件 UPDATE（`WHERE status='pending'`），
 *      两个扫描器同时打到同一条时只有一个命中；没抢到的静默跳过（`skipped: concurrent-claim`），
 *      不抛、不重试——它已经由别人处理了。
 *   3. **事件键取「本轮触发时刻」而不是「推进后的下一轮」**：重复排程每触发一次键都不同（`fireAt` 递增），
 *      一次性排程只有一次。取推送后的 `fireAt` 会让下一次触发与本次撞键，被 I33 当成重复吞掉。
 *   4. **任务不推进任何状态**：`task` 表没有「已提醒」列（I24 三态只有 created/in_progress/done），
 *      所以同一 `dueAt` 每轮都会再产出同一条键的事件——由 I33 去重吸收。这是刻意的：
 *      「到期提醒」是幂等事实，不该为了少发一条事件去改任务表结构。
 *
 * 边界：本条**不发布**（I37 调 I31 发）、不建流（I30）、不消费（I34/I43）、不做退避（I45）。
 * 纯扫描：只读两张表 + 对 `schedule` 做一次条件推进；返回结构化结果供 I37 断言与打日志。
 */

import { createHash } from 'node:crypto';
import type { OrgEvent } from '@dsh/shared';
import { validateOrgEvent } from '@dsh/shared';
import { nextFireAtFor, type Schedule, type ScheduleStatus } from '../schedule.repository.js';
import type { Task } from '../task.repository.js';
import type { OrgConfig } from '../org-config.repository.js';

/** 到期扫描的主体：`system:ticker`（不是某个管家，也不是用户）。 */
export const TICKER_PRINCIPAL = { type: 'system', id: 'ticker' } as const;

/** 默认单轮扫描上限（防一轮把 64 条 ack 窗口之外的东西全捞出来）。 */
export const DEFAULT_SCHEDULE_LIMIT = 50;
/** 默认每 org 的任务扫描上限。 */
export const DEFAULT_TASK_LIMIT_PER_ORG = 50;
/** 默认单轮扫描的 org 数上限。 */
export const DEFAULT_ORG_LIMIT = 100;

/** 排程到期事件的幂等键：`tick:<scheduleId>:<fireAt>`（fireAt = 本轮触发时刻，不是推进后的下一轮）。 */
export function scheduleTickKey(scheduleId: string, fireAt: string): string {
  return `tick:${scheduleId}:${fireAt}`;
}

/** 任务到期事件的幂等键：`tick:<taskId>:<dueAt>`。 */
export function taskTickKey(taskId: string, dueAt: string): string {
  return `tick:${taskId}:${dueAt}`;
}

/** 扫描依赖面（真仓储天然满足；测试给内存假实现）。 */
export interface DueScanPorts {
  schedules: Pick<ScheduleRepositoryLike, 'listDue' | 'markFired'>;
  tasks: Pick<TaskRepositoryLike, 'listDue'>;
  orgs: Pick<OrgRepositoryLike, 'list'>;
}

/** 只取用到的仓储方法（避免 import 具体类造成循环依赖，也让测试好替身）。 */
export interface ScheduleRepositoryLike {
  listDue(now: Date, limit: number): Promise<Schedule[]>;
  markFired(scheduleId: string, nextFireAt?: Date | null): Promise<Schedule>;
}
export interface TaskRepositoryLike {
  listDue(orgId: string, now: Date): Promise<Task[]>;
}
export interface OrgRepositoryLike {
  list(options?: { limit?: number }): Promise<OrgConfig[]>;
}

export interface ScanDueOptions {
  now?: Date;
  includeSchedules?: boolean;
  includeTasks?: boolean;
  scheduleLimit?: number;
  taskLimitPerOrg?: number;
  orgLimit?: number;
}

export interface ScannedSchedule {
  scheduleId: string;
  orgId: string;
  /** 本次触发时刻（= 事件幂等键的右半边）。 */
  fireAt: string;
  /** 推进后的下一轮；`null` 表示一次性排程已进 `fired` 终态。 */
  nextFireAt: string | null;
  status: ScheduleStatus;
  eventId: string;
}

export interface ScannedTask {
  taskId: string;
  orgId: string;
  dueAt: string;
  eventId: string;
}

export type ScanSkipReason = 'concurrent-claim' | 'bad-org-id' | 'invalid-event';

export interface ScanSkipped {
  kind: 'schedule' | 'task';
  id: string;
  orgId: string;
  reason: ScanSkipReason;
  detail?: string;
}

export interface ScanDueResult {
  scannedAt: string;
  /** 本轮产出的领域事件（I37 逐条 `publish`，失败重发同一 key 由 I33 去重）。 */
  events: OrgEvent[];
  schedules: ScannedSchedule[];
  tasks: ScannedTask[];
  skipped: ScanSkipped[];
}

const ORG_ID_FORBIDDEN = /[\s.]/;

/**
 * 时间归一：仓储的类型写的是 ISO 字符串，但 **pg 的 timestamptz 会解析成 `Date`**（真机实测：
 * `schedule.fire_at` 取回来是 `Date`，不是 string）。直接把 `Date` 拼进幂等键会得到
 * `Fri Dec 04 2026 04:25:46 GMT+0000 …` 这种**随进程时区变化**的串——两个副本拼出不同的键，
 * I33 就挡不住重复。所以进键/进事件前一律归一成 ISO。
 */
function toIso(value: string | Date | null | undefined, field: string): string {
  if (value === null || value === undefined) throw new Error(`ticker.scan：${field} 为空，无法生成到期键`);
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`ticker.scan：${field} 不是合法时刻（${String(value)}）`);
  return date.toISOString();
}

function positiveInt(value: number | undefined, fallback: number, field: string): number {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`ticker.scan：${field} 必须是正整数（实际 ${String(value)}）`);
  }
  return n;
}

/** 排程 → 到期事件（纯函数；`fireAt` 用本轮触发时刻）。 */
export function scheduleDueEvent(schedule: Pick<Schedule, 'scheduleId' | 'orgId' | 'ownerType' | 'ownerId' | 'title' | 'payload' | 'fireAt'>, occurredAt: string): OrgEvent {
  const fireAt = toIso(schedule.fireAt, 'schedule.fireAt');
  return {
    event_id: eventIdFor('org.schedule-due', schedule.scheduleId, occurredAt),
    type: 'org.schedule-due',
    org_id: schedule.orgId,
    domain: 'org',
    subject_ref: `schedule:${schedule.scheduleId}`,
    occurred_at: occurredAt,
    idempotency_key: scheduleTickKey(schedule.scheduleId, fireAt),
    principal: { ...TICKER_PRINCIPAL },
  };
}

/** 任务 → 到期事件（纯函数）。 */
export function taskDueEvent(task: Pick<Task, 'taskId' | 'orgId' | 'dueAt'>, occurredAt: string): OrgEvent {
  const dueAt = toIso(task.dueAt ?? occurredAt, 'task.dueAt');
  return {
    event_id: eventIdFor('task.due', task.taskId, dueAt),
    type: 'task.due',
    org_id: task.orgId,
    domain: 'task',
    subject_ref: `task:${task.taskId}`,
    occurred_at: occurredAt,
    idempotency_key: taskTickKey(task.taskId, dueAt),
    principal: { ...TICKER_PRINCIPAL },
  };
}

/**
 * 事件 id：**稳定**而不是随机。
 *
 * 随机 ULID 在「发布失败重试」时会造出第二条不同 `event_id`、同一 `idempotency_key` 的事件（I33 能挡，
 * 但 NATS 侧 `Msg-Id` 就白设了）。用 `tick` 前缀 + 主体 + 时刻做确定性 ULID 形状的 id，
 * 让「同一到期项」在事件层也是同一条消息——重发直接命中 `duplicate_window`。
 * 形状：`tick` + base32(sha256 前 20 位) 转成 26 字符 ULID 字符集。
 */
export function eventIdFor(kind: string, subjectId: string, at: string): string {
  return deterministicUlid(`${kind}|${subjectId}|${at}`);
}

const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function deterministicUlid(seed: string): string {
  const hex = createHash('sha256').update(seed, 'utf8').digest('hex');
  let out = '';
  for (let i = 0; i < hex.length && out.length < 26; i += 2) {
    const byte = parseInt(hex.slice(i, i + 2), 16);
    out += ULID_ALPHABET[byte % 32];
    out += ULID_ALPHABET[Math.floor(byte / 8) % 32];
  }
  return out.slice(0, 26).padEnd(26, '0');
}

/**
 * 到期扫描器。
 *
 * 顺序：先排程（有副作用：推进 fire_at/status），再任务（只读）。同一轮里排程事件排在任务事件之前，
 * 便于 I37 的日志一眼读懂「这一轮是排程醒了还是任务到期」。
 */
export class DueScanner {
  constructor(
    private readonly ports: DueScanPorts,
    private readonly options: { now?: () => Date } = {},
  ) {}

  async scan(options: ScanDueOptions = {}): Promise<ScanDueResult> {
    const now = options.now ?? this.options.now?.() ?? new Date();
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
      throw new Error('ticker.scan：now 必须是合法 Date');
    }
    const scheduleLimit = positiveInt(options.scheduleLimit, DEFAULT_SCHEDULE_LIMIT, 'scheduleLimit');
    const taskLimitPerOrg = positiveInt(options.taskLimitPerOrg, DEFAULT_TASK_LIMIT_PER_ORG, 'taskLimitPerOrg');
    const orgLimit = positiveInt(options.orgLimit, DEFAULT_ORG_LIMIT, 'orgLimit');
    const includeSchedules = options.includeSchedules ?? true;
    const includeTasks = options.includeTasks ?? true;
    const occurredAt = now.toISOString();

    const events: OrgEvent[] = [];
    const schedules: ScannedSchedule[] = [];
    const tasks: ScannedTask[] = [];
    const skipped: ScanSkipped[] = [];

    if (includeSchedules) {
      const due = await this.ports.schedules.listDue(now, scheduleLimit);
      for (const schedule of due) {
        if (ORG_ID_FORBIDDEN.test(schedule.orgId)) {
          skipped.push({
            kind: 'schedule',
            id: schedule.scheduleId,
            orgId: schedule.orgId,
            reason: 'bad-org-id',
            detail: 'orgId 含空白或点号，拼不进 NATS subject',
          });
          continue;
        }
        const event = scheduleDueEvent(schedule, occurredAt);
        const validated = validateOrgEvent(event);
        if (!validated.ok) {
          skipped.push({
            kind: 'schedule',
            id: schedule.scheduleId,
            orgId: schedule.orgId,
            reason: 'invalid-event',
            detail: validated.reason,
          });
          continue;
        }

        // 先抢占（条件 UPDATE）再产出事件：抢不到说明别人已处理，本轮不出事件
        const next = nextFireAtFor(schedule, now);
        let fired: Schedule;
        try {
          fired = await this.ports.schedules.markFired(schedule.scheduleId, next);
        } catch (error) {
          skipped.push({
            kind: 'schedule',
            id: schedule.scheduleId,
            orgId: schedule.orgId,
            reason: 'concurrent-claim',
            detail: error instanceof Error ? error.message : String(error),
          });
          continue;
        }

        events.push(validated.value);
        schedules.push({
          scheduleId: schedule.scheduleId,
          orgId: schedule.orgId,
          fireAt: toIso(schedule.fireAt, 'schedule.fireAt'),
          nextFireAt: next === null ? null : next.toISOString(),
          status: fired.status,
          eventId: validated.value.event_id,
        });
      }
    }

    if (includeTasks) {
      const orgs = await this.ports.orgs.list({ limit: orgLimit });
      for (const org of orgs) {
        if (ORG_ID_FORBIDDEN.test(org.orgId)) {
          skipped.push({
            kind: 'task',
            id: '-',
            orgId: org.orgId,
            reason: 'bad-org-id',
            detail: 'orgId 含空白或点号，整组织跳过',
          });
          continue;
        }
        const dueTasks = await this.ports.tasks.listDue(org.orgId, now);
        for (const task of dueTasks.slice(0, taskLimitPerOrg)) {
          const event = taskDueEvent(task, occurredAt);
          const validated = validateOrgEvent(event);
          if (!validated.ok) {
            skipped.push({
              kind: 'task',
              id: task.taskId,
              orgId: task.orgId,
              reason: 'invalid-event',
              detail: validated.reason,
            });
            continue;
          }
          events.push(validated.value);
          tasks.push({
            taskId: task.taskId,
            orgId: task.orgId,
            dueAt: toIso(task.dueAt ?? occurredAt, 'task.dueAt'),
            eventId: validated.value.event_id,
          });
        }
      }
    }

    return { scannedAt: occurredAt, events, schedules, tasks, skipped };
  }
}
