import type { CanonicalEventEnvelope, Principal, Sensitivity } from '../events/types.js';

/**
 * AG-UI 1.0 projection contract.
 *
 * AG-UI is the last-mile human interaction protocol, not the internal event
 * truth source. These types describe only what the projector is allowed to
 * emit; canonical events remain owned by `../events/types.ts`.
 */
export const AG_UI_PROTOCOL_VERSION = '1.0' as const;

export type AgUiJsonPrimitive = string | number | boolean | null;
export type AgUiJsonValue = AgUiJsonPrimitive | AgUiJsonValue[] | { [key: string]: AgUiJsonValue };
export type AgUiJsonObject = { [key: string]: AgUiJsonValue };

export type JsonPatchOperation =
  | { readonly op: 'add' | 'replace' | 'test'; readonly path: string; readonly value: AgUiJsonValue }
  | { readonly op: 'remove'; readonly path: string }
  | { readonly op: 'move' | 'copy'; readonly from: string; readonly path: string };

export type AgUiEventType =
  | 'RUN_STARTED'
  | 'RUN_FINISHED'
  | 'RUN_ERROR'
  | 'STEP_STARTED'
  | 'STEP_FINISHED'
  | 'TEXT_MESSAGE_START'
  | 'TEXT_MESSAGE_CONTENT'
  | 'TEXT_MESSAGE_END'
  | 'TOOL_CALL_START'
  | 'TOOL_CALL_ARGS'
  | 'TOOL_CALL_END'
  | 'TOOL_CALL_RESULT'
  | 'STATE_SNAPSHOT'
  | 'STATE_DELTA'
  | 'SUBAGENT_STARTED'
  | 'SUBAGENT_FINISHED'
  | 'SUBAGENT_ERROR'
  | 'CUSTOM';

/**
 * Every AG-UI event may carry these fields. The optional compatibility fields
 * below mirror the earlier in-repo projection shape. New code should use the
 * precise per-event fields; the SSE encoder should strip aliases that are not
 * part of the official wire schema.
 */
export interface AgUiEventBase {
  readonly type: AgUiEventType;
  readonly timestamp?: number;
  readonly runId?: string;
  readonly threadId?: string;
  readonly messageId?: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly toolCallName?: string;
  readonly stepName?: string;
  readonly name?: string;
  readonly message?: string;
  readonly code?: string;
  readonly content?: string;
  readonly delta?: unknown;
  readonly snapshot?: unknown;
  readonly result?: unknown;
  readonly outcome?: unknown;
  readonly subagentRunId?: string;
  readonly stepId?: string;
}

/** Events that can belong to a subagent's work carry `subagentRunId`. */
export interface AgUiAttributableEvent extends AgUiEventBase {
  readonly subagentRunId?: string;
}

export interface RunStartedEvent extends AgUiEventBase {
  readonly type: 'RUN_STARTED';
  readonly threadId: string;
  readonly runId: string;
  readonly protocolVersion?: string;
  readonly parentRunId?: string;
}

export interface RunFinishedSuccessOutcome {
  readonly type: 'success';
  readonly pendingToolCallIds?: readonly string[];
}

export interface RunFinishedInterruptOutcome {
  readonly type: 'interrupt';
  readonly interrupts: readonly Interrupt[];
}

export interface RunFinishedCancelledOutcome {
  readonly type: 'cancelled';
}

export type RunFinishedOutcome =
  | RunFinishedSuccessOutcome
  | RunFinishedInterruptOutcome
  | RunFinishedCancelledOutcome;

export interface RunFinishedEvent extends AgUiEventBase {
  readonly type: 'RUN_FINISHED';
  readonly threadId: string;
  readonly runId: string;
  readonly result?: AgUiJsonValue;
  readonly outcome?: RunFinishedOutcome;
}

export interface RunErrorEvent extends AgUiEventBase {
  readonly type: 'RUN_ERROR';
  readonly message: string;
  readonly code?: string;
}

export interface StepStartedEvent extends AgUiAttributableEvent {
  readonly type: 'STEP_STARTED';
  readonly stepName: string;
}

export interface StepFinishedEvent extends AgUiAttributableEvent {
  readonly type: 'STEP_FINISHED';
  readonly stepName: string;
}

export interface TextMessageStartEvent extends AgUiAttributableEvent {
  readonly type: 'TEXT_MESSAGE_START';
  readonly messageId: string;
  readonly role?: 'assistant' | 'user'; // 24 批 3-1 扩展（披露）：用户气泡经 TEXT_MESSAGE_START role=user 投影
  readonly name?: string;
}

export interface TextMessageContentEvent extends AgUiAttributableEvent {
  readonly type: 'TEXT_MESSAGE_CONTENT';
  readonly messageId: string;
  readonly delta: string;
  /** @deprecated Compatibility alias for the earlier in-repo shape. */
  readonly content?: string;
}

export interface TextMessageEndEvent extends AgUiAttributableEvent {
  readonly type: 'TEXT_MESSAGE_END';
  readonly messageId: string;
}

export interface ToolCallStartEvent extends AgUiAttributableEvent {
  readonly type: 'TOOL_CALL_START';
  readonly toolCallId: string;
  readonly toolCallName: string;
  readonly parentMessageId?: string;
  /** @deprecated Compatibility alias for the earlier in-repo shape. */
  readonly toolName?: string;
}

export interface ToolCallArgsEvent extends AgUiAttributableEvent {
  readonly type: 'TOOL_CALL_ARGS';
  readonly toolCallId: string;
  readonly delta: string;
}

export interface ToolCallEndEvent extends AgUiAttributableEvent {
  readonly type: 'TOOL_CALL_END';
  readonly toolCallId: string;
}

export interface ToolCallResultEvent extends AgUiAttributableEvent {
  readonly type: 'TOOL_CALL_RESULT';
  readonly messageId: string;
  readonly toolCallId: string;
  readonly content: string;
  readonly role?: 'tool';
}

export interface StateSnapshotEvent extends AgUiAttributableEvent {
  readonly type: 'STATE_SNAPSHOT';
  readonly snapshot: AgUiJsonValue;
}

export interface StateDeltaEvent extends AgUiAttributableEvent {
  readonly type: 'STATE_DELTA';
  readonly delta: readonly JsonPatchOperation[];
}

export interface SubagentStartedEvent extends AgUiEventBase {
  readonly type: 'SUBAGENT_STARTED';
  readonly subagentRunId: string;
  readonly name: string;
  readonly description?: string;
  readonly parentSubagentRunId?: string;
  readonly parentToolCallId?: string;
  readonly parentMessageId?: string;
}

export interface SubagentSuccessOutcome {
  readonly type: 'success';
}

export interface SubagentSuspendedOutcome {
  readonly type: 'suspended';
  readonly interruptIds?: readonly string[];
}

export type SubagentFinishedOutcome = SubagentSuccessOutcome | SubagentSuspendedOutcome;

export interface SubagentFinishedEvent extends AgUiEventBase {
  readonly type: 'SUBAGENT_FINISHED';
  readonly subagentRunId: string;
  readonly result?: AgUiJsonValue;
  readonly outcome?: SubagentFinishedOutcome;
}

export interface SubagentErrorEvent extends AgUiEventBase {
  readonly type: 'SUBAGENT_ERROR';
  readonly subagentRunId: string;
  readonly message: string;
  readonly code?: string;
}

export interface CustomEvent extends AgUiEventBase {
  readonly type: 'CUSTOM';
  readonly name: string;
  readonly value: AgUiJsonValue;
}

export type AgUiEvent =
  | RunStartedEvent
  | RunFinishedEvent
  | RunErrorEvent
  | StepStartedEvent
  | StepFinishedEvent
  | TextMessageStartEvent
  | TextMessageContentEvent
  | TextMessageEndEvent
  | ToolCallStartEvent
  | ToolCallArgsEvent
  | ToolCallEndEvent
  | ToolCallResultEvent
  | StateSnapshotEvent
  | StateDeltaEvent
  | SubagentStartedEvent
  | SubagentFinishedEvent
  | SubagentErrorEvent
  | CustomEvent;

export interface Interrupt {
  readonly id: string;
  readonly reason: string;
  readonly message: string;
  readonly toolCallId?: string;
  readonly responseSchema?: AgUiJsonObject;
  readonly expiresAt?: string;
  readonly subagentRunId?: string;
}

export interface ResumeEntry {
  readonly interruptId: string;
  readonly status: 'resolved' | 'cancelled';
  readonly payload?: AgUiJsonValue;
  readonly metadata?: AgUiJsonObject;
}

export interface AgUiViewer {
  readonly orgId?: string;
  readonly principal: Principal;
}

export interface AgUiProjectionPolicy {
  /** Projection can only tighten sensitivity, never relax it. Restricted always denied. */
  readonly maxSensitivity?: Sensitivity;
  /** Default false. Thinking is dropped unless explicitly opted in and marked non-restricted. */
  readonly includeThinking?: boolean;
  /** Default false. When true, missing orgId is admitted; this weakens tenant isolation. */
  readonly allowMissingOrgId?: boolean;
  /** Default true. When false, viewer/event principals may be anonymous. */
  readonly requirePrincipal?: boolean;
  /** Default true. system/service actors may cross the principal check, never the org check. */
  readonly allowSystemPrincipal?: boolean;
  /** Undefined means all tool names are allowed; a list becomes an allowlist. */
  readonly allowedToolNames?: readonly string[];
  /** Undefined means all tool arguments are omitted unless a per-tool list exists. */
  readonly defaultAllowedArgumentKeys?: readonly string[];
  readonly allowedArgumentKeysByTool?: Readonly<Record<string, readonly string[]>>;
  readonly redactedArgumentKeys?: readonly string[];
  readonly maxArgumentChars?: number;
  readonly maxResultChars?: number;
  readonly maxTextChars?: number;
  readonly strictCommands?: boolean;
}

export interface AgUiProjectionOptions {
  readonly viewer: AgUiViewer;
  readonly allowThinking?: boolean;
  readonly policy?: AgUiProjectionPolicy;
  readonly commandIngress?: AgUiCommandIngress;
}

export type AgUiDropReason =
  | 'thinking-disabled'
  | 'cross-org'
  | 'principal-mismatch'
  | 'missing-principal'
  | 'missing-org'
  | 'restricted'
  | 'sensitivity-exceeded'
  | 'unsupported'
  | 'payload-ref'
  | 'invalid-event'
  | 'invalid-payload'
  | 'duplicate';

export interface AgUiDroppedEvent {
  readonly eventId: string;
  readonly reason: AgUiDropReason;
}

export interface AgUiProjectionResult {
  readonly events: readonly AgUiEvent[];
  readonly dropped: readonly AgUiDroppedEvent[];
}

export interface AgUiRunInput {
  readonly threadId?: string;
  readonly runId?: string;
  readonly input: unknown;
  readonly idempotencyKey?: string;
  readonly traceId?: string;
}

export interface AgUiResumeInput {
  readonly runId: string;
  readonly threadId?: string;
  readonly approvalId: string;
  readonly decision: 'approve' | 'reject' | 'modify';
  readonly modifiedInput?: unknown;
  readonly resume?: readonly ResumeEntry[];
  readonly idempotencyKey?: string;
  readonly traceId?: string;
}

export interface AgUiCancelInput {
  readonly runId: string;
  readonly reason?: string;
  readonly idempotencyKey?: string;
  readonly traceId?: string;
}

export type AgUiRunCommand = AgUiRunInput | AgUiResumeInput | AgUiCancelInput;

export interface CanonicalCommandDraft {
  readonly commandId: string;
  readonly type: 'command.accepted' | 'command.rejected';
  readonly runId: string;
  readonly threadId?: string;
  readonly traceId: string;
  readonly idempotencyKey?: string;
  readonly reason?: string;
}

export type AgUiCommandMapping =
  | { readonly status: 'accepted'; readonly command: CanonicalCommandDraft }
  | { readonly status: 'unsupported'; readonly reason: 'ENGINE_CONTROL_NOT_AVAILABLE' };

export interface AgUiCommandIngressResult {
  readonly status: 'accepted' | 'pending' | 'unsupported' | 'rejected';
  readonly commandId?: string;
  readonly reason?: string;
}

export interface AgUiCommandIngress {
  submit(command: AgUiRunCommand, context: { readonly viewer: AgUiViewer }): AgUiCommandIngressResult;
}

export interface AgUiCommandBoundaryResult extends AgUiCommandIngressResult {
  readonly commandType: 'run' | 'resume' | 'cancel';
}

export type AgUiProjectionErrorCode =
  | 'CROSS_ORG'
  | 'CROSS_PRINCIPAL'
  | 'MISSING_PRINCIPAL'
  | 'MISSING_ORG'
  | 'RESTRICTED'
  | 'SENSITIVITY_EXCEEDED'
  | 'INVALID_EVENT'
  | 'INVALID_PAYLOAD'
  | 'INVALID_STATE'
  | 'INVALID_COMMAND'
  | 'COMMAND_INGRESS_UNAVAILABLE'
  | 'COMMAND_INGRESS_FAILED'
  | 'UNSUPPORTED_EVENT';

export interface AgUiProjectionErrorOptions {
  readonly eventId?: string;
}

export class AgUiProjectionError extends Error {
  readonly code: AgUiProjectionErrorCode;
  readonly eventId?: string;

  constructor(code: AgUiProjectionErrorCode, message: string, options: AgUiProjectionErrorOptions = {}) {
    super(message);
    this.name = 'AgUiProjectionError';
    this.code = code;
    if (options.eventId !== undefined) this.eventId = options.eventId;
  }
}

export function projectEventBase(event: CanonicalEventEnvelope): Pick<AgUiEventBase, 'timestamp' | 'subagentRunId'> {
  const timestamp = Date.parse(event.occurredAt);
  return {
    ...(Number.isFinite(timestamp) ? { timestamp } : {}),
    ...(event.subagentRunId !== undefined ? { subagentRunId: event.subagentRunId } : {}),
  };
}

export function isJsonObject(value: unknown): value is AgUiJsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
