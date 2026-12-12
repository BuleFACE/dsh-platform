/** 审计事件契约：platform/assistant/user/project 四库统一作用域 */

import type { PrincipalType } from '@dsh/shared';

export type AuditScope = 'platform' | 'assistant' | 'user' | 'project';
export type AuditStatus = 'success' | 'failure' | 'unknown';

/**
 * B29-I07：审计主体口径（与事件信封 `Principal` 同一套类型，不另发明一套字符串）。
 *
 * 为什么主体只活在 payload 里：`audit_events` 表**不动结构**（本条白名单不含 migrations）。
 * 表里已有的 `actor` 一列仍是「谁做的」的检索键；主体三元组（type/id + 执行器 + 工作区）
 * 落 `payload.principal`，既能被 JSONB 查询，也不给老数据加迁移负担。
 */
export const AUDIT_ACTOR_TYPES = ['user', 'agent', 'service', 'system'] as const;
export type AuditActorType = PrincipalType;

/** payload 里承载主体的键名（唯一口径，别在别处手写字符串）。 */
export const AUDIT_PRINCIPAL_PAYLOAD_KEY = 'principal';

/** 审计主体（payload 内形状）：`type` + `id` 必有，执行器/工作区可选。 */
export interface AuditPrincipalRecord {
  type: AuditActorType;
  id: string;
  /** 执行器逻辑 id（local / pc:… / pod:… / butler:…）。 */
  executorId?: string;
  /** 工作区 id（legacy = 未绑定）。 */
  homeId?: string;
}

export function isAuditActorType(value: unknown): value is AuditActorType {
  return typeof value === 'string' && (AUDIT_ACTOR_TYPES as readonly string[]).includes(value);
}

/**
 * 主体 → 审计 actor 串：`agent:agt_x` / `user:u-1` / `system:platform`。
 *
 * 为什么统一加前缀：老代码里 `actor` 既有裸 uid（`u-1`）又有裸角色串（`platform`），
 * 查询侧没法区分「叫 platform 的用户」和「平台自己」。前缀化之后 `actor` 自解释，
 * 且仍然是**一个** TEXT 列，不动表结构。id 为空时退化成 `unknown`，绝不产出 `agent:` 这种半截串。
 */
export function formatAuditActor(principal: Pick<AuditPrincipalRecord, 'type' | 'id'>): string {
  const type = isAuditActorType(principal.type) ? principal.type : 'system';
  const id = typeof principal.id === 'string' ? principal.id.trim() : '';
  return `${type}:${id === '' ? 'unknown' : id}`;
}

/**
 * actor 串 → 主体：只认 `<type>:<id>` 且 type 在集合内。
 * 返回 null = 这是老口径（裸 uid / `platform` / 其它），由 `principalFromActor` 兜。
 */
export function parseAuditActor(actor: string): { type: AuditActorType; id: string } | null {
  if (typeof actor !== 'string') return null;
  const index = actor.indexOf(':');
  if (index <= 0 || index === actor.length - 1) return null;
  const type = actor.slice(0, index);
  const id = actor.slice(index + 1).trim();
  if (!isAuditActorType(type) || id === '') return null;
  return { type, id };
}

/**
 * 老 `actor` 的兼容归一：
 *   - 已是 `<type>:<id>` → 原样解析；
 *   - `platform` → `system:platform`（平台自身，不是某个用户）；
 *   - 其它裸串（老口径的 uid）→ `user:<裸串>`。
 * 空串/null → `system:unknown`（审计宁可标「不知道」，也不要让 actor 为空行）。
 */
export function principalFromActor(actor: string | undefined | null): { type: AuditActorType; id: string } {
  const raw = typeof actor === 'string' ? actor.trim() : '';
  if (raw === '') return { type: 'system', id: 'unknown' };
  const parsed = parseAuditActor(raw);
  if (parsed !== null) return parsed;
  if (raw === 'platform') return { type: 'system', id: 'platform' };
  return { type: 'user', id: raw };
}

export interface AuditEventInput {
  /** 审计 actor 串（`<type>:<id>`，如 `agent:agt_x`）。缺省时由 `principal` 或 `payload.principal` 推导。 */
  actor?: string;
  /**
   * B29-I07：本次操作的**主体**。给出时服务端用它推导 `actor`，并落 `payload.principal`。
   * 这是「管家/agent 代为操作」场景的正确入口——`actor` 该是 `agent:agt_x`，不是被代理的用户。
   */
  principal?: AuditPrincipalRecord;
  scope: AuditScope;
  action: string;
  resourceType?: string;
  resourceId?: string;
  requestId?: string;
  sessionId?: string;
  status: AuditStatus;
  latencyMs?: number;
  /**
   * B35-I05：本条审计所属的组织节点 id，落 `audit_events.org_id`。
   *
   * **只认调用方显式给的值**：服务端不从 `payload` / 配置 / actor 反推组织——
   * 与 `auth.controller` 的 `ORG_AMBIGUOUS` / `ORG_MISMATCH` 同一口径（不替调用方猜组织）。
   * 没给就写 `NULL`，历史行同样留空不回填，绝不写 `default`/`unknown` 这类占位假值。
   */
  orgId?: string;
  payload?: Record<string, unknown>;
  /** ISO8601；缺省由服务端填充 */
  ts?: string;
}

export interface AuditEventRecord extends Required<Pick<AuditEventInput, 'actor' | 'scope' | 'action' | 'status'>> {
  id: string;
  ts: string;
  resourceType?: string;
  resourceId?: string;
  requestId?: string;
  sessionId?: string;
  latencyMs?: number;
  /** B35-I05：组织维度（`org_id` 列）；历史行无此值，故可选。 */
  orgId?: string;
  payload?: Record<string, unknown>;
}

export interface AuditQuery {
  from?: string;
  to?: string;
  actor?: string;
  action?: string;
  sessionId?: string;
  resourceType?: string;
  /** B35-I05：按组织维度过滤（精确匹配；不传则不过滤）。 */
  orgId?: string;
  page?: number;
  pageSize?: number;
}

export interface AuditPage {
  items: AuditEventRecord[];
  total: number;
  page: number;
  pageSize: number;
}
