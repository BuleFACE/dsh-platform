import {
  CANONICAL_EVENT_SCHEMA_VERSION,
  DEFAULT_SENSITIVITY,
  type CanonicalEventDraft,
  type CanonicalEventEnvelope,
  type CanonicalEventInput,
  type CanonicalEventType,
  type Sensitivity,
} from './types.js';
import { generateUlid } from './ulid.js';
import {
  CanonicalEventValidationError,
  validateCanonicalEventDraft,
  validateCanonicalEventInput,
  validateCanonicalEventEnvelope,
} from './validation.js';

/**
 * 06 §3 的默认敏感级。未显式传入 sensitivity 时使用；
 * 未列入的类型（理论上会被类型/校验拦住）回落 internal。
 */
const DEFAULT_SENSITIVITY_BY_TYPE: Readonly<Record<CanonicalEventType, Sensitivity>> = {
  'run.started': 'internal',
  'run.finished': 'internal',
  'run.error': 'sensitive',
  'run.cancel.requested': 'internal',
  'run.cancel.accepted': 'internal',
  'step.started': 'internal',
  'step.finished': 'internal',
  'text.delta': 'sensitive',
  'thinking.delta': 'restricted',
  'user.message': 'sensitive',
  'tool.call.started': 'sensitive',
  'tool.call.finished': 'sensitive',
  'approval.requested': 'sensitive',
  'approval.resolved': 'sensitive',
  'state.snapshot': 'internal',
  'state.delta': 'internal',
  'subagent.started': 'internal',
  'subagent.completed': 'sensitive',
  'command.accepted': 'internal',
  'command.rejected': 'internal',
  'artifact.created': 'sensitive',
};

export function defaultSensitivity(type: CanonicalEventType): Sensitivity {
  return DEFAULT_SENSITIVITY_BY_TYPE[type] ?? DEFAULT_SENSITIVITY;
}

/**
 * 创建 canonical event draft（06 §2）。
 *
 * - 生成唯一 ULID `eventId`；`schemaVersion` 固定 `1.0`；
 * - `sequence`/`recordedAt` 由 store append 分配，本函数不生成、也不透传调用方
 *   运行时塞入的同名字段；
 * - `sourceSeq` 只在调用方显式提供时原样保留，绝不推导或伪造；
 * - 入参不合法（未知 type/schema、payload 超限等）抛 CanonicalEventValidationError。
 */
export function createCanonicalEvent(input: CanonicalEventInput, now: number = Date.now()): CanonicalEventDraft {
  const sensitivity = input.sensitivity ?? defaultSensitivity(input.type);
  const normalized: CanonicalEventInput & { sensitivity: Sensitivity } = {
    ...input,
    sensitivity,
  };
  const issues = validateCanonicalEventInput(normalized);
  if (issues.length > 0) throw new CanonicalEventValidationError(issues);

  // 显式逐字段构造：避免把运行时注入的 sequence/recordedAt 带进 draft，
  // 也避免 Principal 上的凭据字段被展开复制。
  const draft: CanonicalEventDraft = {
    eventId: generateUlid(now),
    schemaVersion: CANONICAL_EVENT_SCHEMA_VERSION,
    type: input.type,
    occurredAt: input.occurredAt,
    sessionId: input.sessionId,
    ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
    ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
    runId: input.runId,
    ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
    ...(input.stepId !== undefined ? { stepId: input.stepId } : {}),
    ...(input.orgId !== undefined ? { orgId: input.orgId } : {}),
    principal: { type: input.principal.type, id: input.principal.id },
    ...(input.sourceSeq !== undefined ? { sourceSeq: input.sourceSeq } : {}),
    ...(input.objectVersion !== undefined ? { objectVersion: input.objectVersion } : {}),
    ...(input.objectRef !== undefined ? { objectRef: input.objectRef } : {}),
    traceId: input.traceId,
    ...(input.causationId !== undefined ? { causationId: input.causationId } : {}),
    ...(input.causationType !== undefined ? { causationType: input.causationType } : {}),
    ...(input.subagentRunId !== undefined ? { subagentRunId: input.subagentRunId } : {}),
    ...(input.parentSessionId !== undefined ? { parentSessionId: input.parentSessionId } : {}),
    ...(input.rootSessionId !== undefined ? { rootSessionId: input.rootSessionId } : {}),
    sensitivity,
    ...(input.payloadRef !== undefined ? { payloadRef: input.payloadRef } : {}),
    ...(input.payloadInline !== undefined ? { payloadInline: input.payloadInline } : {}),
    ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
    producer: input.producer,
    writerEpoch: input.writerEpoch,
    ...(input.prevEventHash !== undefined ? { prevEventHash: input.prevEventHash } : {}),
  };

  const draftIssues = validateCanonicalEventDraft(draft);
  if (draftIssues.length > 0) throw new CanonicalEventValidationError(draftIssues);
  return draft;
}

/**
 * 由 store 单写者补齐 sequence/recordedAt，产出可落库 envelope。
 * 重复 finalize 不会改变 draft；调用方负责同一 session 的 sequence 连续分配。
 */
export function finalizeCanonicalEvent(
  draft: CanonicalEventDraft,
  sequence: number,
  recordedAt: string = new Date().toISOString(),
): CanonicalEventEnvelope {
  const draftIssues = validateCanonicalEventDraft(draft);
  if (draftIssues.length > 0) throw new CanonicalEventValidationError(draftIssues);

  const envelope: CanonicalEventEnvelope = {
    ...draft,
    sequence,
    recordedAt,
  };
  const issues = validateCanonicalEventEnvelope(envelope);
  if (issues.length > 0) throw new CanonicalEventValidationError(issues);
  return envelope;
}
