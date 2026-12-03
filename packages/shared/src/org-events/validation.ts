/**
 * 组织事件校验与 NATS subject 推导（v2 §4.1）。
 *
 * 校验只返回结构化结果，不抛异常；`buildNatsSubject` 是内部契约，对非法输入直接抛。
 * 与 canonical 校验（`../events/validation.ts`）平行，不共享其闭集与必填约束。
 */

import { ORG_EVENT_DOMAINS, type OrgEvent, type OrgEventDomain } from './org-event.js';
import { PRINCIPAL_TYPES } from '../events/validation.js';
import type { Principal, PrincipalType } from '../events/types.js';
import { isUlid } from '../events/ulid.js';

/** 校验失败原因码。 */
export type OrgEventValidationError =
  | 'empty_field'
  | 'unknown_domain'
  | 'bad_type'
  | 'domain_type_mismatch'
  | 'bad_org_id'
  | 'bad_ulid'
  | 'bad_time'
  | 'unknown_principal_type'
  | 'bad_subject_ref';

export type OrgEventValidationResult =
  | { ok: true; value: OrgEvent }
  | { ok: false; reason: OrgEventValidationError; detail?: string };

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/** type 形态：两段小写标识，段间点号；标识允许字母/数字/连字符/下划线。 */
const TYPE_SHAPE = /^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$/;
const WHITESPACE = /\s/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * 校验组织事件。任一必填字段为空、任一形态/枚举不合规即返回对应 reason；
 * 校验通过时返回归一化后的 `OrgEvent`（可选字段原样保留）。
 */
export function validateOrgEvent(input: unknown): OrgEventValidationResult {
  if (!isPlainRecord(input)) {
    return { ok: false, reason: 'empty_field', detail: 'org event must be a plain object' };
  }
  const record = input as Record<string, unknown>;

  // 1. 必填非空：event_id / org_id / type / subject_ref / occurred_at / principal.id
  const required: ReadonlyArray<readonly [string, unknown]> = [
    ['event_id', record.event_id],
    ['org_id', record.org_id],
    ['type', record.type],
    ['subject_ref', record.subject_ref],
    ['occurred_at', record.occurred_at],
  ];
  for (const [field, value] of required) {
    if (!nonEmptyString(value)) {
      return { ok: false, reason: 'empty_field', detail: `${field} must be a non-empty string` };
    }
  }
  if (!isPlainRecord(record.principal) || !nonEmptyString(record.principal.id)) {
    return { ok: false, reason: 'empty_field', detail: 'principal.id must be a non-empty string' };
  }

  // 2. domain 必须落在闭集内。
  const domain = record.domain;
  if (typeof domain !== 'string' || !(ORG_EVENT_DOMAINS as readonly string[]).includes(domain)) {
    return {
      ok: false,
      reason: 'unknown_domain',
      detail: `domain must be one of ${ORG_EVENT_DOMAINS.join('/')}`,
    };
  }

  // 3. type 必须符合 <domain>.<name> 形态。
  const type = record.type as string;
  if (!TYPE_SHAPE.test(type)) {
    return { ok: false, reason: 'bad_type', detail: 'type must have the shape <domain>.<name>' };
  }

  // 4. type 前缀必须与 domain 一致。
  const prefix = type.slice(0, type.indexOf('.'));
  if (prefix !== domain) {
    return {
      ok: false,
      reason: 'domain_type_mismatch',
      detail: `type prefix '${prefix}' does not match domain '${domain}'`,
    };
  }

  // 5. org_id 拼进 NATS subject，不允许点号/空白。
  const orgId = record.org_id as string;
  if (orgId.includes('.') || WHITESPACE.test(orgId)) {
    return { ok: false, reason: 'bad_org_id', detail: 'org_id must not contain dots or whitespace' };
  }

  // 6. event_id 必须是 ULID。
  if (!isUlid(record.event_id as string)) {
    return { ok: false, reason: 'bad_ulid', detail: 'event_id must be a ULID' };
  }

  // 7. occurred_at 必须是合法 ISO8601 字符串。
  const occurredAt = record.occurred_at as string;
  if (!RFC3339.test(occurredAt) || Number.isNaN(Date.parse(occurredAt))) {
    return { ok: false, reason: 'bad_time', detail: 'occurred_at must be an ISO8601 timestamp string' };
  }

  // 8. principal.type 必须是身份主体闭集之一。
  const principal = record.principal as Record<string, unknown>;
  if (typeof principal.type !== 'string' || !(PRINCIPAL_TYPES as readonly string[]).includes(principal.type)) {
    return {
      ok: false,
      reason: 'unknown_principal_type',
      detail: `principal.type must be one of ${PRINCIPAL_TYPES.join('/')}`,
    };
  }

  // 9. subject_ref 非空且不含空白（主体引用，不等同 NATS subject）。
  const subjectRef = record.subject_ref as string;
  if (WHITESPACE.test(subjectRef)) {
    return { ok: false, reason: 'bad_subject_ref', detail: 'subject_ref must not contain whitespace' };
  }

  // 可选字段：出现即必须是非空字符串。
  if (record.idempotency_key !== undefined && !nonEmptyString(record.idempotency_key)) {
    return { ok: false, reason: 'empty_field', detail: 'idempotency_key must be a non-empty string when present' };
  }
  if (record.causation_id !== undefined && !nonEmptyString(record.causation_id)) {
    return { ok: false, reason: 'empty_field', detail: 'causation_id must be a non-empty string when present' };
  }

  const value: OrgEvent = {
    event_id: record.event_id as string,
    type,
    org_id: orgId,
    domain: domain as OrgEventDomain,
    subject_ref: subjectRef,
    occurred_at: occurredAt,
    principal: { type: principal.type as PrincipalType, id: principal.id as string } satisfies Principal,
    ...(record.idempotency_key !== undefined ? { idempotency_key: record.idempotency_key as string } : {}),
    ...(record.causation_id !== undefined ? { causation_id: record.causation_id as string } : {}),
  };

  return { ok: true, value };
}

/**
 * 由已校验事件推导 NATS subject。
 *
 * 定稿规则：`dsh.org.<org_id>.<domain>.<name>`，其中 `name` = `type` 去掉 `<domain>.`
 * 前缀；domain 段独立承载，type 前缀不在 subject 中重复出现（避免 `business.business`
 * 这类重复段）。例如 `org_id=org-a, domain=business, type=business.project-risk`
 * → `dsh.org.org-a.business.project-risk`。
 *
 * 本函数是内部契约：入参必须是通过校验的 `OrgEvent`，否则直接抛 `TypeError`，
 * 不走 `validateOrgEvent` 的返回结构。
 */
export function buildNatsSubject(event: OrgEvent): string {
  if (!isPlainRecord(event) || !nonEmptyString(event.org_id) || !nonEmptyString(event.type)) {
    throw new TypeError('buildNatsSubject requires a valid OrgEvent');
  }
  const dot = event.type.indexOf('.');
  if (dot <= 0) throw new TypeError('invalid event.type: expected <domain>.<name>');
  const name = event.type.slice(dot + 1);
  if (name === '') throw new TypeError('invalid event.type: empty event name');
  return `dsh.org.${event.org_id}.${event.domain}.${name}`;
}
