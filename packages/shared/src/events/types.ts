/**
 * Canonical event envelope（06 §2/§3，WP-02）。
 *
 * 约定：
 * - `eventId` 由工厂生成 ULID，同时作为 NATS Msg-Id；
 * - `sequence` 与 `recordedAt` 由 store append 单写者分配，工厂不生成；
 * - `sourceSeq` 是引擎原生序号，只在调用方提供时原样保留，不推导、不伪造；
 * - `schemaVersion` 首版固定 `1.0`，未知版本由校验拒绝。
 */

export const CANONICAL_EVENT_SCHEMA_VERSION = '1.0' as const;
export const SUPPORTED_SCHEMA_VERSIONS = [CANONICAL_EVENT_SCHEMA_VERSION] as const;

/** canonical 事件最小集（06 §3）。 */
export const CANONICAL_EVENT_TYPES = [
  'run.started',
  'run.finished',
  'run.error',
  'run.cancel.requested',
  'run.cancel.accepted',
  'step.started',
  'step.finished',
  'text.delta',
  'thinking.delta',
  'user.message',
  'tool.call.started',
  'tool.call.finished',
  'approval.requested',
  'approval.resolved',
  'state.snapshot',
  'state.delta',
  'subagent.started',
  'subagent.completed',
  'command.accepted',
  'command.rejected',
  'artifact.created',
] as const;

export type CanonicalEventType = (typeof CANONICAL_EVENT_TYPES)[number];

export type PrincipalType = 'user' | 'agent' | 'service' | 'system';

/** 身份主体：只承载稳定标识，不携带 token/secret（06 §7）。 */
export interface Principal {
  readonly type: PrincipalType;
  readonly id: string;
}

export type Sensitivity = 'public' | 'internal' | 'sensitive' | 'restricted';

/** 未显式指定时 envelope 的敏感级；事件类型可按 06 §3 覆盖为更严级别。 */
export const DEFAULT_SENSITIVITY: Sensitivity = 'internal';

export type CausationType = 'event' | 'command' | 'user' | 'system';

/** 因果关联的强类型形状；envelope 内以 causationId/causationType 平铺承载。 */
export interface Causation {
  readonly causationId: string;
  readonly causationType: CausationType;
}

export interface CanonicalEventEnvelope {
  readonly eventId: string;
  readonly schemaVersion: typeof CANONICAL_EVENT_SCHEMA_VERSION;
  readonly type: CanonicalEventType;
  readonly occurredAt: string;
  /** S2/NATS 入库时间；工厂不生成。 */
  readonly recordedAt: string;
  readonly sessionId: string;
  readonly threadId?: string;
  readonly taskId?: string;
  readonly runId: string;
  readonly turnId?: string;
  readonly stepId?: string;
  readonly orgId?: string;
  readonly principal: Principal;
  /** store append 分配，同一 session 内从 0 连续；工厂不生成。 */
  readonly sequence: number;
  /** 引擎原生 session seq；只保留，不推导、不伪造。 */
  readonly sourceSeq?: number;
  /** DP-1：对象版本号（CAS 单调递增整数），与 objectRef 分离承载；缺失不伪造、不推导。 */
  readonly objectVersion?: number;
  /** DP-1：受控存储对象引用（大载荷走此引用而非 payloadInline）；缺失不伪造。 */
  readonly objectRef?: string;
  readonly traceId: string;
  readonly causationId?: string;
  readonly causationType?: CausationType;
  readonly subagentRunId?: string;
  readonly parentSessionId?: string;
  readonly rootSessionId?: string;
  readonly sensitivity: Sensitivity;
  readonly payloadRef?: string;
  readonly payloadInline?: Record<string, unknown>;
  readonly idempotencyKey?: string;
  readonly producer: string;
  readonly writerEpoch: number;
  readonly prevEventHash?: string;
}

/**
 * 工厂入参：store 分配的 sequence/recordedAt 与工厂生成的
 * eventId/schemaVersion 均不在入参中；sensitivity 缺省按类型取默认值。
 */
export interface CanonicalEventInput {
  readonly type: CanonicalEventType;
  readonly occurredAt: string;
  readonly sessionId: string;
  readonly threadId?: string;
  readonly taskId?: string;
  readonly runId: string;
  readonly turnId?: string;
  readonly stepId?: string;
  readonly orgId?: string;
  readonly principal: Principal;
  readonly sourceSeq?: number;
  readonly objectVersion?: number;
  readonly objectRef?: string;
  readonly traceId: string;
  readonly causationId?: string;
  readonly causationType?: CausationType;
  readonly subagentRunId?: string;
  readonly parentSessionId?: string;
  readonly rootSessionId?: string;
  readonly sensitivity?: Sensitivity;
  readonly payloadRef?: string;
  readonly payloadInline?: Record<string, unknown>;
  readonly idempotencyKey?: string;
  readonly producer: string;
  readonly writerEpoch: number;
  readonly prevEventHash?: string;
}

/** 工厂产物：尚无 store 分配的 sequence/recordedAt。 */
export type CanonicalEventDraft = Omit<CanonicalEventEnvelope, 'sequence' | 'recordedAt'>;

export interface CanonicalEventValidationIssue {
  readonly path: string;
  readonly message: string;
}
