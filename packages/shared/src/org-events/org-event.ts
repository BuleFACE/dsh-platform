/**
 * 组织事件域信封（v2 §4.1）。
 *
 * 边界声明：本模块是与 canonical run 域信封（`../events/**`）隔离的一套独立类型。
 * canonical 事件类型是闭集（21 个 run 域类型），且强制 sessionId/runId/traceId/
 * producer/writerEpoch；`org.morning` 这类组织域事件不满足该约束，不能复用 canonical
 * 信封，也不应把它扩进 canonical 闭集。本模块只复用两件只读构件：
 * - `Principal` / `PrincipalType`（身份主体形状，领域中立）；
 * - ULID 生成与判定实现（`../events/ulid.js`）。
 *
 * 字段命名沿用 v2 §4.1 的 snake_case，与 canonical 的 camelCase 刻意区分，避免混用。
 */

import type { Principal } from '../events/types.js';

/** 组织事件域闭集。 */
export const ORG_EVENT_DOMAINS = ['business', 'org', 'task'] as const;

export type OrgEventDomain = (typeof ORG_EVENT_DOMAINS)[number];

/**
 * 组织事件信封：表达“谁在哪个组织产生了什么领域事件”。
 * 不含 canonical 的 session/run/trace/producer/writerEpoch 等运行域必填字段。
 */
export interface OrgEvent {
  /** ULID；判定复用 `../events/ulid.js` 的 `isUlid`。 */
  readonly event_id: string;
  /** 形态 `<domain>.<name>`，如 `business.project-risk`、`org.morning`、`task.created`。 */
  readonly type: string;
  /** 组织标识：非空、不含空白与点号（它要拼进 NATS subject）。 */
  readonly org_id: string;
  readonly domain: OrgEventDomain;
  /**
   * 主体引用（如 `task:tsk_xxx`、`session:s-1`、`org:org-a`）；只做格式校验。
   * 注意：这是业务主体引用，不是 NATS subject。
   */
  readonly subject_ref: string;
  /** ISO8601 字符串；不承载 Date 对象。 */
  readonly occurred_at: string;
  /** 可选：消费侧按它去重（R13）。 */
  readonly idempotency_key?: string;
  readonly causation_id?: string;
  readonly principal: Principal;
}
