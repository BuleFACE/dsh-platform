/**
 * Canonical event 校验与约束（06 §2/§3/§7，WP-02）。
 *
 * 校验只读：返回问题列表，由工厂/调用方决定抛错或降级。所有大小阈值均为
 * 安全上限，不是目标值；超出时调用方必须改用 payloadRef 走受控存储。
 */

import {
  CANONICAL_EVENT_SCHEMA_VERSION,
  CANONICAL_EVENT_TYPES,
  SUPPORTED_SCHEMA_VERSIONS,
  type CanonicalEventDraft,
  type CanonicalEventEnvelope,
  type CanonicalEventInput,
  type CanonicalEventValidationIssue,
  type CausationType,
  type PrincipalType,
  type Sensitivity,
} from './types.js';
import { isUlid } from './ulid.js';

export const SENSITIVITIES: readonly Sensitivity[] = ['public', 'internal', 'sensitive', 'restricted'];
export const PRINCIPAL_TYPES: readonly PrincipalType[] = ['user', 'agent', 'service', 'system'];
export const CAUSATION_TYPES: readonly CausationType[] = ['event', 'command', 'user', 'system'];

/**
 * payloadInline 顶层键白名单。未列入的载荷（工具原始参数、完整 prompt、
 * 大结果等）必须走 payloadRef；嵌套对象只做 JSON 安全/大小校验，不限制业务键。
 */
export const PAYLOAD_KEY_WHITELIST = [
  'text',
  'messageId',
  'toolCallId',
  'toolName',
  'name',
  'arguments',
  'args',
  'input',
  'output',
  'result',
  'ok',
  'status',
  'summary',
  'content',
  'path',
  'errorCode',
  'message',
  'reason',
  'outcome',
  'interrupts',
  'state',
  'delta',
  'patch',
  'outputRef',
  'attemptId',
  'revision',
  'usage',
  'tokens',
  'model',
  'durationMs',
  'approvalId',
  'decision',
  'modifiedInput',
  'resume',
  'runState',
  'artifactId',
  'artifactRef',
  'ref',
  'hash',
  // engine-bridge 控制字段与截断元数据：控制字段用于 M2 映射，截断元数据
  // 用于说明 preview 不是完整载荷；二者都必须能直接通过 shared 校验。
  'code',
  'callId',
  'tool',
  'stderr',
  'index',
  'nativeType',
  'phase',
  'step',
  'turn',
  'cwd',
  'resumed',
  'truncated',
  'originalLength',
  'originalType',
  'preview',
  'unserializable',
] as const;

export const MAX_INLINE_PAYLOAD_BYTES = 16 * 1024;
export const MAX_PAYLOAD_STRING_BYTES = 8 * 1024;
export const MAX_PAYLOAD_DEPTH = 32;

const eventTypeSet = new Set<string>(CANONICAL_EVENT_TYPES);
const sensitivitySet = new Set<string>(SENSITIVITIES);
const principalTypeSet = new Set<string>(PRINCIPAL_TYPES);
const causationTypeSet = new Set<string>(CAUSATION_TYPES);
const payloadKeySet = new Set<string>(PAYLOAD_KEY_WHITELIST);
const credentialKeySet = new Set([
  'token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'secret',
  'clientsecret',
  'client_secret',
  'credential',
  'authorization',
  'cookie',
  'set-cookie',
  'apikey',
  'api_key',
  'password',
  'passwd',
  'privatekey',
  'private_key',
]);
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class CanonicalEventValidationError extends Error {
  readonly code = 'CANONICAL_EVENT_INVALID' as const;
  readonly issues: readonly CanonicalEventValidationIssue[];

  constructor(issues: readonly CanonicalEventValidationIssue[]) {
    super(`Invalid canonical event: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`);
    this.name = 'CanonicalEventValidationError';
    this.issues = issues;
  }
}

export interface ValidateCanonicalEventOptions {
  /** 是否要求 store 分配的 sequence/recordedAt 已存在（已落库事件）。 */
  readonly requireStoreFields?: boolean;
}

type CanonicalEventLike = CanonicalEventInput | CanonicalEventDraft | CanonicalEventEnvelope;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function isRfc3339(value: unknown): value is string {
  return typeof value === 'string' && RFC3339.test(value) && !Number.isNaN(Date.parse(value));
}

function requireString(value: unknown, path: string, issues: CanonicalEventValidationIssue[]): void {
  if (typeof value !== 'string' || value.trim() === '') {
    issues.push({ path, message: 'must be a non-empty string' });
  }
}

function requireOptionalString(value: unknown, path: string, issues: CanonicalEventValidationIssue[]): void {
  if (value !== undefined) requireString(value, path, issues);
}

function requireTimestamp(value: unknown, path: string, issues: CanonicalEventValidationIssue[]): void {
  if (!isRfc3339(value)) {
    issues.push({ path, message: 'must be an RFC3339 timestamp' });
  }
}

function requireNonNegativeInteger(value: unknown, path: string, issues: CanonicalEventValidationIssue[]): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    issues.push({ path, message: 'must be a non-negative safe integer' });
  }
}

function validateJsonValue(
  value: unknown,
  path: string,
  issues: CanonicalEventValidationIssue[],
  depth: number,
  ancestors: Set<object>,
): void {
  if (depth > MAX_PAYLOAD_DEPTH) {
    issues.push({ path, message: `payload depth exceeds ${MAX_PAYLOAD_DEPTH}` });
    return;
  }
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') {
    if (utf8Bytes(value) > MAX_PAYLOAD_STRING_BYTES) {
      issues.push({ path, message: `payload string exceeds ${MAX_PAYLOAD_STRING_BYTES} bytes` });
    }
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) issues.push({ path, message: 'payload number must be finite' });
    return;
  }
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    issues.push({ path, message: 'payload contains a non-JSON value' });
    return;
  }
  if (typeof value !== 'object') {
    issues.push({ path, message: 'payload contains a non-JSON value' });
    return;
  }
  if (ancestors.has(value)) {
    issues.push({ path, message: 'payload must not contain circular references' });
    return;
  }
  if (Array.isArray(value)) {
    ancestors.add(value);
    value.forEach((item, index) => validateJsonValue(item, `${path}[${index}]`, issues, depth + 1, ancestors));
    ancestors.delete(value);
    return;
  }
  if (!isPlainRecord(value)) {
    issues.push({ path, message: 'payload contains a non-JSON object' });
    return;
  }
  ancestors.add(value);
  for (const [key, item] of Object.entries(value)) {
    if (depth === 0 && !payloadKeySet.has(key)) {
      issues.push({ path: `${path}.${key}`, message: 'payload key is not whitelisted; use payloadRef for this payload' });
    }
    validateJsonValue(item, `${path}.${key}`, issues, depth + 1, ancestors);
  }
  ancestors.delete(value);
}

function validatePayloadInline(value: unknown, issues: CanonicalEventValidationIssue[]): void {
  if (!isPlainRecord(value)) {
    issues.push({ path: 'payloadInline', message: 'must be a JSON object' });
    return;
  }
  validateJsonValue(value, 'payloadInline', issues, 0, new Set<object>());
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    issues.push({ path: 'payloadInline', message: 'must be JSON-serializable; use payloadRef for unsupported payloads' });
    return;
  }
  if (utf8Bytes(serialized) > MAX_INLINE_PAYLOAD_BYTES) {
    issues.push({
      path: 'payloadInline',
      message: `inline payload exceeds ${MAX_INLINE_PAYLOAD_BYTES} bytes; use payloadRef for larger payloads`,
    });
  }
}

function validatePrincipal(value: unknown, issues: CanonicalEventValidationIssue[]): void {
  if (!isPlainRecord(value)) {
    issues.push({ path: 'principal', message: 'must be an object' });
    return;
  }
  if (typeof value.type !== 'string' || !principalTypeSet.has(value.type)) {
    issues.push({ path: 'principal.type', message: 'unknown principal type' });
  }
  requireString(value.id, 'principal.id', issues);
  for (const key of Object.keys(value)) {
    if (credentialKeySet.has(key.toLowerCase())) {
      issues.push({ path: `principal.${key}`, message: 'principal must not carry credentials' });
    }
  }
}

function validateCommon(
  input: CanonicalEventLike,
  issues: CanonicalEventValidationIssue[],
  requireSensitivity: boolean,
): void {
  if (!isPlainRecord(input)) {
    issues.push({ path: '$', message: 'canonical event must be an object' });
    return;
  }
  requireString(input.type, 'type', issues);
  if (typeof input.type === 'string' && !eventTypeSet.has(input.type)) {
    issues.push({ path: 'type', message: 'unknown canonical event type' });
  }
  requireTimestamp(input.occurredAt, 'occurredAt', issues);
  requireString(input.sessionId, 'sessionId', issues);
  requireString(input.runId, 'runId', issues);
  requireString(input.traceId, 'traceId', issues);
  requireString(input.producer, 'producer', issues);
  requireNonNegativeInteger(input.writerEpoch, 'writerEpoch', issues);

  validatePrincipal(input.principal, issues);

  if (input.sensitivity === undefined) {
    if (requireSensitivity) {
      issues.push({ path: 'sensitivity', message: 'must be one of public/internal/sensitive/restricted' });
    }
  } else if (!sensitivitySet.has(input.sensitivity)) {
    issues.push({ path: 'sensitivity', message: 'must be one of public/internal/sensitive/restricted' });
  }

  requireOptionalString(input.threadId, 'threadId', issues);
  requireOptionalString(input.taskId, 'taskId', issues);
  requireOptionalString(input.turnId, 'turnId', issues);
  requireOptionalString(input.stepId, 'stepId', issues);
  requireOptionalString(input.orgId, 'orgId', issues);
  requireOptionalString(input.subagentRunId, 'subagentRunId', issues);
  requireOptionalString(input.parentSessionId, 'parentSessionId', issues);
  requireOptionalString(input.rootSessionId, 'rootSessionId', issues);
  requireOptionalString(input.idempotencyKey, 'idempotencyKey', issues);
  requireOptionalString(input.prevEventHash, 'prevEventHash', issues);

  if (input.sourceSeq !== undefined) requireNonNegativeInteger(input.sourceSeq, 'sourceSeq', issues);

  // DP-1：objectVersion 为非负安全整数，objectRef 为可选非空字符串；缺失不伪造、不推导。
  if (input.objectVersion !== undefined) requireNonNegativeInteger(input.objectVersion, 'objectVersion', issues);
  requireOptionalString(input.objectRef, 'objectRef', issues);

  requireOptionalString(input.causationId, 'causationId', issues);
  if (input.causationType !== undefined) {
    if (typeof input.causationType !== 'string' || !causationTypeSet.has(input.causationType)) {
      issues.push({ path: 'causationType', message: 'unknown causation type' });
    }
    if (input.causationId === undefined) {
      issues.push({ path: 'causationId', message: 'required when causationType is present' });
    }
  }

  if (input.payloadRef !== undefined) requireString(input.payloadRef, 'payloadRef', issues);
  if (input.payloadInline !== undefined) validatePayloadInline(input.payloadInline, issues);
  if (input.payloadRef !== undefined && input.payloadInline !== undefined) {
    issues.push({ path: 'payloadInline', message: 'payloadRef and payloadInline are mutually exclusive' });
  }
}

/** 校验工厂入参（无 eventId/schemaVersion/sequence/recordedAt）。 */
export function validateCanonicalEventInput(input: CanonicalEventInput): CanonicalEventValidationIssue[] {
  const issues: CanonicalEventValidationIssue[] = [];
  validateCommon(input, issues, false);
  const schemaVersion = (input as CanonicalEventInput & { schemaVersion?: unknown }).schemaVersion;
  if (schemaVersion !== undefined && schemaVersion !== CANONICAL_EVENT_SCHEMA_VERSION) {
    issues.push({ path: 'schemaVersion', message: `unsupported schema version: ${String(schemaVersion)}` });
  }
  return issues;
}

function validateMetadata(value: unknown, issues: CanonicalEventValidationIssue[]): void {
  const candidate = value as Partial<CanonicalEventEnvelope>;
  requireString(candidate.eventId, 'eventId', issues);
  if (typeof candidate.eventId === 'string' && !isUlid(candidate.eventId) && !UUID.test(candidate.eventId)) {
    issues.push({ path: 'eventId', message: 'must be a ULID or UUID' });
  }
  if (!SUPPORTED_SCHEMA_VERSIONS.includes(candidate.schemaVersion as (typeof SUPPORTED_SCHEMA_VERSIONS)[number])) {
    issues.push({ path: 'schemaVersion', message: `unsupported schema version: ${String(candidate.schemaVersion)}` });
  }
}

/** 校验工厂产物（有 eventId/schemaVersion，无 store 字段）。 */
export function validateCanonicalEventDraft(draft: CanonicalEventDraft): CanonicalEventValidationIssue[] {
  const issues: CanonicalEventValidationIssue[] = [];
  validateCommon(draft, issues, true);
  validateMetadata(draft, issues);
  return issues;
}

/** 校验已落库 envelope（eventId/schemaVersion/sequence/recordedAt 全必填）。 */
export function validateCanonicalEventEnvelope(input: CanonicalEventEnvelope): CanonicalEventValidationIssue[] {
  const issues: CanonicalEventValidationIssue[] = [];
  validateCommon(input, issues, true);
  validateMetadata(input, issues);
  requireTimestamp(input.recordedAt, 'recordedAt', issues);
  requireNonNegativeInteger(input.sequence, 'sequence', issues);
  return issues;
}

/**
 * 按事件阶段校验：入参、工厂 draft 或已落库 envelope 均可。
 * 默认不要求 store 字段；传 `{ requireStoreFields: true }` 时按落库 envelope 严格校验。
 */
export function validateCanonicalEvent(
  input: CanonicalEventLike,
  options: ValidateCanonicalEventOptions = {},
): CanonicalEventValidationIssue[] {
  const candidate = input as Partial<CanonicalEventEnvelope>;
  const issues: CanonicalEventValidationIssue[] = [];
  const hasMetadata = candidate.eventId !== undefined || candidate.schemaVersion !== undefined;
  const hasStoreFields = candidate.sequence !== undefined || candidate.recordedAt !== undefined;
  const staged = hasMetadata || hasStoreFields || options.requireStoreFields === true;
  validateCommon(input, issues, staged);

  if (staged) {
    validateMetadata(input, issues);
  }

  // sequence 与 recordedAt 必须成对由 store 分配：出现任一字段即按落库阶段要求另一个。
  const requireStoreFields = options.requireStoreFields === true || hasStoreFields;
  if (candidate.recordedAt !== undefined) {
    requireTimestamp(candidate.recordedAt, 'recordedAt', issues);
  } else if (requireStoreFields) {
    issues.push({ path: 'recordedAt', message: 'must be assigned by the event store' });
  }

  if (candidate.sequence !== undefined) {
    requireNonNegativeInteger(candidate.sequence, 'sequence', issues);
  } else if (requireStoreFields) {
    issues.push({ path: 'sequence', message: 'must be assigned by the event store' });
  }

  return issues;
}

/** 严格校验已落库 envelope，失败抛 CanonicalEventValidationError。 */
export function assertCanonicalEvent(input: CanonicalEventLike): asserts input is CanonicalEventEnvelope {
  const issues = validateCanonicalEvent(input, { requireStoreFields: true });
  if (issues.length > 0) throw new CanonicalEventValidationError(issues);
}
