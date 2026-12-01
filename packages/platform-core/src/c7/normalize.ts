import { createHash } from 'node:crypto';
import {
  CANONICAL_EVENT_TYPES,
  PAYLOAD_KEY_WHITELIST,
  SUPPORTED_SCHEMA_VERSIONS,
  isSecretKey,
  validateCanonicalEventInput,
  type CanonicalEventEnvelope,
  type CanonicalEventInput,
  type CanonicalEventType,
  type Principal,
  type PrincipalType,
  type Sensitivity,
} from '@dsh/shared';
import type {
  C7NormalizeResult,
  C7SourceContext,
  C7SourceMessage,
} from './c7.types.js';

const EVENT_TYPE_SET = new Set<string>(CANONICAL_EVENT_TYPES);
const PRINCIPAL_TYPES = new Set<string>(['user', 'agent', 'service', 'system']);
const SENSITIVITIES = new Set<string>(['public', 'internal', 'sensitive', 'restricted']);
const PAYLOAD_KEYS = new Set<string>([...PAYLOAD_KEY_WHITELIST, 'interruptId']);
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_IDENTIFIER_LENGTH = 256;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, max = MAX_IDENTIFIER_LENGTH): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function optionalString(value: unknown): string | undefined {
  return nonEmptyString(value) ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value));
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) <= 0x1f) return true;
  }
  return false;
}

function safeIdentifier(value: unknown, field: string): string {
  if (!nonEmptyString(value)) throw new Error(`${field} 缺失或长度非法`);
  if (hasControlCharacters(value)) throw new Error(`${field} 含控制字符`);
  return value;
}

function parsePrincipal(value: unknown): Principal | undefined {
  if (!isPlainObject(value)) return undefined;
  const type = value['type'];
  const id = value['id'];
  if (typeof type !== 'string' || !PRINCIPAL_TYPES.has(type) || !nonEmptyString(id)) return undefined;
  return { type: type as PrincipalType, id };
}

function principalHasCredentials(value: unknown): boolean {
  return isPlainObject(value) && Object.keys(value).some((key) => isSecretKey(key));
}

function parseSensitivity(value: unknown): Sensitivity | undefined {
  return typeof value === 'string' && SENSITIVITIES.has(value) ? (value as Sensitivity) : undefined;
}

/** 仅用于把 approvalId 变为不可逆 opaque id；不输出原值，也不作为安全边界。 */
export function opaqueInterruptId(sessionId: string, rawId: string): string {
  const digest = createHash('sha256').update(`${sessionId}\u0000${rawId}`, 'utf8').digest('hex');
  return `int_${digest.slice(0, 24)}`;
}

function sessionIdFromSubject(subject: string, prefix: string): string | undefined {
  const head = `${prefix}.`;
  const tail = '.event';
  if (!subject.startsWith(head) || !subject.endsWith(tail)) return undefined;
  const sessionId = subject.slice(head.length, subject.length - tail.length);
  return SESSION_ID_RE.test(sessionId) ? sessionId : undefined;
}

/** 把 M1 的 tool/input/callId 等字段映射到 shared 投影读取的字段。 */
function mapPayload(eventType: CanonicalEventType, rawPayload: Record<string, unknown>, sessionId: string, eventId: string): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  switch (eventType) {
    case 'user.message': {
      // 24 批 3-1：用户文本入历史（AG-UI TEXT_MESSAGE_START role=user，text 随 START 携带）
      payload['messageId'] = `user-${String(rawPayload['turnId'] ?? 'na')}`;
      payload['role'] = 'user';
      payload['text'] = String(rawPayload['text'] ?? '');
      return payload;
    }
    case 'run.started':
      // resumed/cwd 属于引擎内部提示，不进入用户可见投影。
      return payload;

    case 'run.finished': {
      const outcome = mapRunOutcome(rawPayload, sessionId, eventId);
      if (outcome !== undefined) payload['outcome'] = outcome;
      return payload;
    }

    case 'run.error': {
      const message = nonEmptyString(rawPayload['message']) ? rawPayload['message'] : undefined;
      const code = nonEmptyString(rawPayload['code']) ? rawPayload['code'] : undefined;
      if (message !== undefined) payload['message'] = message;
      if (code !== undefined) payload['errorCode'] = code;
      return payload;
    }

    case 'run.cancel.requested':
    case 'run.cancel.accepted': {
      const reason = nonEmptyString(rawPayload['reason']) ? rawPayload['reason'] : undefined;
      if (reason !== undefined) payload['reason'] = reason;
      return payload;
    }

    case 'step.started':
    case 'step.finished': {
      const name = nonEmptyString(rawPayload['step']) ? rawPayload['step'] : undefined;
      if (name !== undefined) payload['name'] = name;
      return payload;
    }

    case 'text.delta':
    case 'thinking.delta': {
      const text = typeof rawPayload['text'] === 'string' ? rawPayload['text'] : undefined;
      if (text !== undefined) payload['text'] = text;
      return payload;
    }

    case 'tool.call.started': {
      const callId = nonEmptyString(rawPayload['callId']) ? rawPayload['callId'] : undefined;
      const tool = nonEmptyString(rawPayload['tool']) ? rawPayload['tool'] : undefined;
      if (callId !== undefined) payload['toolCallId'] = callId;
      if (tool !== undefined) payload['toolName'] = tool;
      const input = rawPayload['input'];
      if (isPlainObject(input)) payload['arguments'] = input;
      return payload;
    }

    case 'tool.call.finished': {
      const callId = nonEmptyString(rawPayload['callId']) ? rawPayload['callId'] : undefined;
      if (callId !== undefined) payload['toolCallId'] = callId;
      const result = rawPayload['result'];
      if (result !== undefined) payload['result'] = result;
      const status = nonEmptyString(rawPayload['status']) ? rawPayload['status'] : undefined;
      if (status !== undefined) payload['status'] = status;
      return payload;
    }

    case 'approval.requested': {
      const interrupts = mapApprovalInterrupts(rawPayload, sessionId, eventId);
      payload['interrupts'] = interrupts;
      return payload;
    }

    case 'approval.resolved': {
      const rawId =
        optionalString(rawPayload['interruptId']) ??
        optionalString(rawPayload['approvalId']) ??
        eventId;
      // projector 不会输出 approval.resolved；该字段仅供 C7 snapshot 移除 pending。
      payload['interruptId'] = opaqueInterruptId(sessionId, rawId);
      return payload;
    }

    case 'subagent.started': {
      const name = nonEmptyString(rawPayload['name']) ? rawPayload['name'] : undefined;
      if (name !== undefined) payload['name'] = name;
      const description = nonEmptyString(rawPayload['description'], 1_024) ? rawPayload['description'] : undefined;
      if (description !== undefined) payload['description'] = description;
      return payload;
    }

    case 'subagent.completed': {
      const status = nonEmptyString(rawPayload['status']) ? rawPayload['status'] : undefined;
      if (status !== undefined) payload['status'] = status;
      const result = rawPayload['result'];
      if (result !== undefined) payload['result'] = result;
      const summary = nonEmptyString(rawPayload['summary'], 2_048) ? rawPayload['summary'] : undefined;
      if (summary !== undefined) payload['summary'] = summary;
      return payload;
    }

    case 'artifact.created': {
      for (const key of ['artifactId', 'artifactRef', 'ref', 'hash'] as const) {
        const value = nonEmptyString(rawPayload[key], 2_048) ? rawPayload[key] : undefined;
        if (value !== undefined) payload[key] = value;
      }
      const status = nonEmptyString(rawPayload['status']) ? rawPayload['status'] : undefined;
      if (status !== undefined) payload['status'] = status;
      return payload;
    }

    case 'command.accepted':
    case 'command.rejected': {
      const commandId = nonEmptyString(rawPayload['commandId']) ? rawPayload['commandId'] : undefined;
      if (commandId !== undefined) payload['commandId'] = commandId;
      const reason = nonEmptyString(rawPayload['reason']) ? rawPayload['reason'] : undefined;
      if (reason !== undefined) payload['reason'] = reason;
      return payload;
    }

    case 'state.snapshot':
    case 'state.delta':
      return payload;

    default:
      return payload;
  }
}

function mapRunOutcome(
  payload: Record<string, unknown>,
  sessionId: string,
  eventId: string,
): Record<string, unknown> | string | undefined {
  const raw = payload['outcome'] ?? payload['status'];
  if (isPlainObject(raw)) {
    const type = raw['type'];
    if (type === 'success' || type === 'cancelled') return type;
    if (type === 'interrupt') {
      const interrupts = mapApprovalInterrupts(
        { interrupts: raw['interrupts'] ?? payload['interrupts'] },
        sessionId,
        eventId,
      );
      return { type: 'interrupt', interrupts };
    }
    // 未知对象形态不能默认成功；交给上层 fail-closed。
    return undefined;
  }
  if (typeof raw === 'string') {
    if (raw === 'completed' || raw === 'finished' || raw === 'success') return 'success';
    if (raw === 'cancelled' || raw === 'canceled') return 'cancelled';
    if (raw === 'interrupted' || raw === 'interrupt') {
      const interrupts = mapApprovalInterrupts(payload, sessionId, eventId);
      return { type: 'interrupt', interrupts };
    }
    return undefined;
  }
  return undefined;
}

function mapApprovalInterrupts(
  payload: Record<string, unknown>,
  sessionId: string,
  eventId: string,
): Array<Record<string, unknown>> {
  const rawInterrupts = Array.isArray(payload['interrupts']) ? payload['interrupts'] : undefined;
  if (rawInterrupts !== undefined && rawInterrupts.length > 0) {
    return rawInterrupts.slice(0, 64).map((item, index) => {
      const record = isPlainObject(item) ? item : {};
      const rawId =
        optionalString(record['id']) ??
        optionalString(record['approvalId']) ??
        `${eventId}:${index}`;
      const interrupt: Record<string, unknown> = {
        id: opaqueInterruptId(sessionId, rawId),
        reason: nonEmptyString(record['reason'], 256) ? record['reason'] : 'approval_required',
        message: nonEmptyString(record['message'], 2_048) ? record['message'] : 'approval required',
      };
      const toolCallId = optionalString(record['toolCallId']);
      if (toolCallId !== undefined) interrupt['toolCallId'] = toolCallId;
      const expiresAt = optionalString(record['expiresAt']);
      if (expiresAt !== undefined) interrupt['expiresAt'] = expiresAt;
      return interrupt;
    });
  }

  const rawId = optionalString(payload['approvalId']) ?? eventId;
  const interrupt: Record<string, unknown> = {
    id: opaqueInterruptId(sessionId, rawId),
    reason: nonEmptyString(payload['reason'], 256) ? payload['reason'] : 'approval_required',
    message: nonEmptyString(payload['message'], 2_048) ? payload['message'] : 'approval required',
  };
  const toolCallId = optionalString(payload['toolCallId']);
  if (toolCallId !== undefined) interrupt['toolCallId'] = toolCallId;
  const expiresAt = optionalString(payload['expiresAt']);
  if (expiresAt !== undefined) interrupt['expiresAt'] = expiresAt;
  return [interrupt];
}

function filterPayloadKeys(payload: Record<string, unknown>): Record<string, unknown> {
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (PAYLOAD_KEYS.has(key)) filtered[key] = value;
  }
  return filtered;
}

interface NormalizeDiagnostics {
  sessionId?: string;
  sequence?: number;
}

function normalizeInternal(
  message: C7SourceMessage,
  context: C7SourceContext,
  warnings: string[],
  diagnostics: NormalizeDiagnostics,
): C7NormalizeResult {
  const fail = (reason: string): C7NormalizeResult => ({
    ok: false,
    reason,
    warnings,
    ...(diagnostics.sessionId !== undefined ? { sessionId: diagnostics.sessionId } : {}),
    ...(diagnostics.sequence !== undefined ? { sequence: diagnostics.sequence } : {}),
  });

  let raw: Record<string, unknown>;
  if (typeof message.data === 'string') {
    try {
      const parsed: unknown = JSON.parse(message.data);
      if (!isPlainObject(parsed)) return fail('message-payload-not-object');
      raw = parsed;
    } catch {
      return fail('message-json-invalid');
    }
  } else if (isPlainObject(message.data)) {
    raw = message.data;
  } else {
    return fail('message-payload-not-object');
  }

  const bodySessionId = optionalString(raw['sessionId']);
  if (bodySessionId !== undefined) diagnostics.sessionId = bodySessionId;
  const maybeSequence = optionalNumber(raw['sequence']);
  if (maybeSequence !== undefined && Number.isInteger(maybeSequence) && maybeSequence >= 0) {
    diagnostics.sequence = maybeSequence;
  }

  // 生产路径必须能从 subject 尾部 `.event` 解析出 sessionId，并与事件体完全一致；
  // subject 支持点号 sessionId（如 tenant.session.1），不能退化为 `*` 匹配。
  const hasSubject = typeof message.subject === 'string' && message.subject.length > 0;
  const subjectSessionId = hasSubject
    ? sessionIdFromSubject(message.subject, context.subjectPrefix)
    : undefined;
  if (hasSubject && subjectSessionId === undefined) return fail('invalid-subject');
  if (subjectSessionId !== undefined) diagnostics.sessionId = subjectSessionId;
  if (
    bodySessionId !== undefined &&
    subjectSessionId !== undefined &&
    bodySessionId !== subjectSessionId
  ) {
    return fail('session-id-subject-mismatch');
  }
  // 单测/直接调用允许省略 subject；生产 NATS 消息始终带 subject。
  const rawSessionId = subjectSessionId ?? bodySessionId;
  if (rawSessionId === undefined) return fail('missing-session-id');
  const sessionId = safeIdentifier(rawSessionId, 'sessionId');

  const type = raw['type'];
  if (typeof type !== 'string' || !EVENT_TYPE_SET.has(type)) return fail('unsupported-event-type');
  const eventType = type as CanonicalEventType;

  const eventId = safeIdentifier(raw['eventId'], 'eventId');
  const runId = safeIdentifier(raw['runId'], 'runId');
  const traceId = safeIdentifier(raw['traceId'], 'traceId');
  const producer = safeIdentifier(raw['producer'], 'producer');

  if (principalHasCredentials(raw['principal'])) return fail('principal-credentials-forbidden');
  const principal = parsePrincipal(raw['principal']);
  if (principal === undefined) return fail('missing-principal');

  const writerEpoch = raw['writerEpoch'];
  if (writerEpoch === undefined) return fail('missing-writer-epoch');
  if (typeof writerEpoch !== 'number' || !Number.isInteger(writerEpoch) || writerEpoch < 0) {
    return fail('invalid-writer-epoch');
  }

  const sequence = optionalNumber(raw['sequence']);
  if (sequence === undefined || !Number.isInteger(sequence) || sequence < 0) return fail('invalid-sequence');

  const rawOrgId = optionalString(raw['orgId']);
  if (rawOrgId !== undefined && context.trustedOrgId && rawOrgId !== context.trustedOrgId) {
    return fail('org-id-conflict');
  }
  const orgId = rawOrgId ?? context.trustedOrgId;
  if (!nonEmptyString(orgId)) return fail('missing-trusted-org');

  const sensitivity = parseSensitivity(raw['sensitivity']);
  if (sensitivity === undefined) return fail('missing-sensitivity');

  const occurredAt = isIsoDate(raw['occurredAt']) ? raw['occurredAt'] : undefined;
  if (occurredAt === undefined) return fail('invalid-occurred-at');

  const recordedAt =
    (isIsoDate(raw['recordedAt']) ? raw['recordedAt'] : undefined) ??
    (isIsoDate(context.recordedAtFallback) ? context.recordedAtFallback : undefined) ??
    (isIsoDate(message.receivedAt) ? message.receivedAt : undefined);
  if (recordedAt === undefined) return fail('missing-recorded-at');
  if (!isIsoDate(raw['recordedAt'])) warnings.push('recorded-at-from-nats-or-ingest-time');

  const schemaVersion = raw['schemaVersion'];
  if (schemaVersion !== undefined && !SUPPORTED_SCHEMA_VERSIONS.includes(schemaVersion as '1.0')) {
    return fail('unsupported-schema-version');
  }
  if (schemaVersion === undefined) warnings.push('schema-version-defaulted');

  const rawPayload = isPlainObject(raw['payloadInline'])
    ? raw['payloadInline']
    : isPlainObject(raw['payload'])
      ? raw['payload']
      : undefined;
  if (rawPayload === undefined) return fail('missing-payload');

  const mapped = filterPayloadKeys(mapPayload(eventType, rawPayload, sessionId, eventId));
  if ((eventType === 'text.delta' || eventType === 'thinking.delta') && typeof mapped['text'] !== 'string') {
    return fail('missing-text-delta');
  }
  if (eventType === 'run.started' && Object.keys(mapped).length > 0) {
    warnings.push('run-started-payload-trimmed');
  }
  if (eventType === 'run.finished' && mapped['outcome'] === undefined) {
    return fail('unsupported-run-outcome');
  }
  if (eventType === 'tool.call.started' && typeof mapped['toolName'] !== 'string') {
    return fail('missing-tool-name');
  }
  if (eventType === 'tool.call.finished' && typeof mapped['toolCallId'] !== 'string') {
    return fail('missing-tool-call-id');
  }
  if (eventType === 'state.snapshot' || eventType === 'state.delta') {
    warnings.push('canonical-state-event-not-projected');
  }

  const envelope: CanonicalEventEnvelope = {
    eventId,
    schemaVersion: '1.0',
    type: eventType,
    occurredAt,
    recordedAt,
    sessionId,
    ...(optionalString(raw['threadId']) !== undefined ? { threadId: optionalString(raw['threadId'])! } : {}),
    ...(optionalString(raw['taskId']) !== undefined ? { taskId: optionalString(raw['taskId'])! } : {}),
    runId,
    ...(optionalString(raw['turnId']) !== undefined ? { turnId: optionalString(raw['turnId'])! } : {}),
    ...(optionalString(raw['stepId']) !== undefined ? { stepId: optionalString(raw['stepId'])! } : {}),
    orgId,
    principal,
    sequence,
    ...(optionalNumber(raw['sourceSeq']) !== undefined ? { sourceSeq: optionalNumber(raw['sourceSeq'])! } : {}),
    traceId,
    ...(optionalString(raw['causationId']) !== undefined ? { causationId: optionalString(raw['causationId'])! } : {}),
    ...(optionalString(raw['causationType']) !== undefined
      ? { causationType: raw['causationType'] as CanonicalEventEnvelope['causationType'] }
      : {}),
    ...(optionalString(raw['subagentRunId']) !== undefined
      ? { subagentRunId: optionalString(raw['subagentRunId'])! }
      : {}),
    ...(optionalString(raw['parentSessionId']) !== undefined
      ? { parentSessionId: optionalString(raw['parentSessionId'])! }
      : {}),
    ...(optionalString(raw['rootSessionId']) !== undefined
      ? { rootSessionId: optionalString(raw['rootSessionId'])! }
      : {}),
    sensitivity,
    ...(optionalString(raw['idempotencyKey']) !== undefined
      ? { idempotencyKey: optionalString(raw['idempotencyKey'])! }
      : {}),
    ...(optionalString(raw['payloadRef']) !== undefined ? { payloadRef: optionalString(raw['payloadRef'])! } : {}),
    producer,
    writerEpoch,
    ...(Object.keys(mapped).length > 0 ? { payloadInline: mapped } : {}),
  };

  // 复用 shared 的 payload 大小/深度/JSON 安全/principal 凭据/字段约束。
  // eventId 仍是 M1 的 evt_<uuid>，不能直接套用 shared envelope 的 ULID 校验；
  // sequence/recordedAt 由 store 管理，payloadInline 使用过滤后的白名单副本。
  const validationPayload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(mapped)) {
    if (key !== 'interruptId') validationPayload[key] = value;
  }
  const inputFields: Record<string, unknown> = { ...envelope };
  delete inputFields['eventId'];
  delete inputFields['schemaVersion'];
  delete inputFields['sequence'];
  delete inputFields['recordedAt'];
  delete inputFields['payloadInline'];
  const validationIssues = validateCanonicalEventInput({
    ...inputFields,
    ...(Object.keys(validationPayload).length > 0 ? { payloadInline: validationPayload } : {}),
  } as unknown as CanonicalEventInput);
  if (validationIssues.length > 0) {
    return fail(`shared-invalid:${validationIssues[0]!.path}`);
  }

  // 不保留原始消息：原始 payload 可能含 secret、prompt 或超大对象。
  return { ok: true, value: { event: envelope, warnings } };
}

/**
 * M1 NATS 消息 → shared CanonicalEventEnvelope。
 *
 * 原则：
 * - 已有字段原样保留（eventId 不做 ULID/UUID 重写，避免破坏幂等）；
 * - 缺失字段不伪造：principal/orgId/sensitivity/writerEpoch 缺失或冲突一律 fail-closed；
 * - subject 必须可解析且与事件体 sessionId 完全一致；不构造匿名/默认身份；
 * - M1 payload 显式映射到 shared 投影读取的字段，并按 shared 约束校验；
 * - 不保留原始消息，任何异常都转为 ok:false，绝不让单条毒消息打挂 source。
 */
export function normalizeCanonicalEvent(
  message: C7SourceMessage,
  context: C7SourceContext,
): C7NormalizeResult {
  const warnings: string[] = [];
  const diagnostics: NormalizeDiagnostics = {};
  try {
    return normalizeInternal(message, context, warnings, diagnostics);
  } catch {
    return {
      ok: false,
      reason: 'normalize-exception',
      warnings,
      ...(diagnostics.sessionId !== undefined ? { sessionId: diagnostics.sessionId } : {}),
      ...(diagnostics.sequence !== undefined ? { sequence: diagnostics.sequence } : {}),
    };
  }
}
