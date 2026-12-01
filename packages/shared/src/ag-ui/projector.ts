import type { CanonicalEventEnvelope } from '../events/types.js';
import {
  DEFAULT_MAX_TEXT_CHARS,
  authorizeProjection,
  isThinkingEvent,
  isToolNameAllowed,
  redactAgUiText,
  sanitizeAgUiPayload,
  sanitizeAgUiText,
  sanitizeToolArguments,
  sanitizeToolResult,
  toJsonValue,
} from './security.js';
import {
  AG_UI_PROTOCOL_VERSION,
  AgUiProjectionError,
  isJsonObject,
  projectEventBase,
  type AgUiCommandBoundaryResult,
  type AgUiCommandIngressResult,
  type AgUiCommandMapping,
  type AgUiDroppedEvent,
  type AgUiEvent,
  type AgUiProjectionOptions,
  type AgUiProjectionPolicy,
  type AgUiProjectionResult,
  type AgUiRunCommand,
  type Interrupt,
  type JsonPatchOperation,
  type AgUiJsonValue,
  type ResumeEntry,
  type RunFinishedOutcome,
  type SubagentFinishedOutcome,
  type TextMessageContentEvent,
} from './types.js';

const TOOL_NAME_PATTERN = /^[-A-Za-z0-9_.:/]{1,128}$/;
const MAX_INTERRUPTS = 64;
const MAX_PATCH_OPERATIONS = 1_000;
const MAX_IDENTIFIER_LENGTH = 256;
const MAX_SEEN_EVENT_IDS = 10_000;

interface OpenTextState {
  readonly runId: string;
  readonly messageId: string;
  readonly subagentRunId?: string;
}

interface OpenToolState {
  readonly runId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly subagentRunId?: string;
  readonly endEmitted: boolean;
}

interface CloseOpenItemsResult {
  readonly events: AgUiEvent[];
  readonly pendingToolCallIds: string[];
}

let commandSequence = 0;

function invalid(code: 'INVALID_EVENT' | 'INVALID_PAYLOAD' | 'INVALID_STATE' | 'INVALID_COMMAND', message: string): AgUiProjectionError {
  return new AgUiProjectionError(code, message);
}

function stringField(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function timestampOnly(event: CanonicalEventEnvelope): { timestamp?: number } {
  const timestamp = Date.parse(event.occurredAt);
  return Number.isFinite(timestamp) ? { timestamp } : {};
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) <= 0x1f) return true;
  }
  return false;
}

function safeIdentifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_IDENTIFIER_LENGTH) {
    throw invalid('INVALID_PAYLOAD', `${field} must be a non-empty string of at most ${MAX_IDENTIFIER_LENGTH} characters`);
  }
  if (hasControlCharacters(value)) {
    throw invalid('INVALID_PAYLOAD', `${field} contains control characters`);
  }
  if (redactAgUiText(value) !== value) {
    throw invalid('INVALID_PAYLOAD', `${field} looks like a credential and was rejected`);
  }
  return value;
}

function safeOptionalIdentifier(value: unknown, field: string): string | undefined {
  return value === undefined || value === null || value === '' ? undefined : safeIdentifier(value, field);
}

function safeLabel(value: string, maxChars: number): string {
  return sanitizeAgUiText(value, maxChars);
}

function runKey(runId: string, id: string): string {
  return `${runId}\u0000${id}`;
}

/**
 * The in-repo legacy contract reads `content` from TEXT_MESSAGE_CONTENT, while
 * AG-UI 1.0 requires `delta`. Keep the alias for local consumers but strip it
 * from JSON serialization so the wire payload stays schema-clean.
 */
function withLegacyTextAlias(event: TextMessageContentEvent): TextMessageContentEvent {
  Object.defineProperty(event, 'toJSON', {
    enumerable: false,
    value: () => {
      const rest: Record<string, unknown> = { ...event };
      delete rest['content'];
      return rest;
    },
  });
  return event;
}

function assertSafePointer(pointer: string): string {
  if (pointer.length > 1_024) throw invalid('INVALID_STATE', 'JSON Patch pointer is too long');
  if (pointer !== '' && !pointer.startsWith('/')) {
    throw invalid('INVALID_STATE', 'JSON Patch pointer must start with /');
  }
  const segments = pointer.split('/').slice(1);
  if (segments.some((segment) => segment === '__proto__' || segment === 'constructor' || segment === 'prototype')) {
    throw invalid('INVALID_STATE', 'JSON Patch pointer targets a forbidden object member');
  }
  if (redactAgUiText(pointer) !== pointer) {
    throw invalid('INVALID_STATE', 'JSON Patch pointer looks like a credential');
  }
  return pointer;
}

function parsePatchOperation(value: unknown): JsonPatchOperation {
  if (!isJsonObject(value)) throw invalid('INVALID_STATE', 'JSON Patch operation must be an object');
  const op = value['op'];
  const path = value['path'];
  if (typeof path !== 'string') throw invalid('INVALID_STATE', 'JSON Patch operation requires a string path');
  const safePath = assertSafePointer(path);

  switch (op) {
    case 'add':
    case 'replace':
    case 'test': {
      if (!('value' in value)) throw invalid('INVALID_STATE', `JSON Patch ${op} requires a value`);
      return { op, path: safePath, value: toJsonValue(sanitizeAgUiPayload(value['value'])) };
    }
    case 'remove':
      return { op: 'remove', path: safePath };
    case 'move':
    case 'copy': {
      const from = value['from'];
      if (typeof from !== 'string') throw invalid('INVALID_STATE', `JSON Patch ${op} requires a from pointer`);
      return { op, path: safePath, from: assertSafePointer(from) };
    }
    default:
      throw invalid('INVALID_STATE', 'unsupported JSON Patch operation');
  }
}

function parseInterrupts(value: unknown): Interrupt[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_INTERRUPTS) {
    throw invalid('INVALID_PAYLOAD', 'an interrupt outcome requires a non-empty interrupts array');
  }
  return value.map((item): Interrupt => {
    if (!isJsonObject(item)) throw invalid('INVALID_PAYLOAD', 'interrupt must be an object');
    const id = safeIdentifier(item['id'] ?? item['approvalId'], 'interrupt.id');
    const reason = safeLabel(stringField(item, 'reason') ?? 'approval_required', 256);
    const message = safeLabel(stringField(item, 'message') ?? reason, 2_048);
    const toolCallId = safeOptionalIdentifier(item['toolCallId'], 'interrupt.toolCallId');
    const subagentRunId = safeOptionalIdentifier(item['subagentRunId'], 'interrupt.subagentRunId');
    const expiresAtRaw = item['expiresAt'];
    const expiresAt =
      typeof expiresAtRaw === 'string' && expiresAtRaw.length <= 64 && redactAgUiText(expiresAtRaw) === expiresAtRaw
        ? expiresAtRaw
        : undefined;
    const responseSchema = isJsonObject(item['responseSchema'])
      ? (toJsonValue(sanitizeAgUiPayload(item['responseSchema'])) as Record<string, AgUiJsonValue>)
      : undefined;
    return {
      id,
      reason,
      message,
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      ...(subagentRunId !== undefined ? { subagentRunId } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(responseSchema !== undefined ? { responseSchema } : {}),
    };
  });
}

function collectInterruptIds(payload: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const rawIds = payload['interruptIds'];
  if (Array.isArray(rawIds)) {
    for (const item of rawIds) {
      if (typeof item === 'string' && item.length > 0) ids.push(safeIdentifier(item, 'interruptIds'));
    }
  }
  const rawInterrupts = payload['interrupts'];
  if (Array.isArray(rawInterrupts)) {
    for (const item of rawInterrupts) {
      if (isJsonObject(item)) {
        const id = item['id'] ?? item['approvalId'];
        if (typeof id === 'string' && id.length > 0) ids.push(safeIdentifier(id, 'interrupts.id'));
      }
    }
  }
  return Array.from(new Set(ids)).slice(0, MAX_INTERRUPTS);
}

function commandType(command: AgUiRunCommand): 'run' | 'resume' | 'cancel' {
  if ('input' in command) return 'run';
  if ('approvalId' in command) return 'resume';
  return 'cancel';
}

function nextCommandId(runId: string): string {
  commandSequence += 1;
  return `cmd-${runId}-${Date.now().toString(36)}-${commandSequence}`;
}

/**
 * Stateful canonical-event -> AG-UI projector.
 *
 * The projector never resolves `payloadRef`, never emits thinking by default,
 * and never fabricates a resumed run. Terminal run state is retained so a
 * replayed `run.started` cannot reopen a finished run.
 */
export class AgUiEventProjector {
  private readonly defaultOptions?: AgUiProjectionOptions;
  private readonly openTexts = new Map<string, OpenTextState>();
  private readonly openTools = new Map<string, OpenToolState>();
  private readonly completedToolCalls = new Set<string>();
  private readonly seenEventIds = new Set<string>();
  private readonly startedRuns = new Set<string>();
  private readonly terminalRuns = new Set<string>();
  private readonly threads = new Map<string, string>();

  constructor(defaultOptions?: AgUiProjectionOptions) {
    this.defaultOptions = defaultOptions;
  }

  project(event: CanonicalEventEnvelope, options?: AgUiProjectionOptions): AgUiProjectionResult {
    const effective = options ?? this.defaultOptions;
    if (!effective) return this.drop(event, 'missing-principal');
    const requirePrincipal = effective.policy?.requirePrincipal ?? true;
    if (requirePrincipal && (!effective.viewer || !effective.viewer.principal)) {
      return this.drop(event, 'missing-principal');
    }

    if (isThinkingEvent(event) && !(effective.allowThinking ?? effective.policy?.includeThinking)) {
      return this.drop(event, 'thinking-disabled');
    }

    const authorization = authorizeProjection(event, effective);
    if (!authorization.allowed) return this.drop(event, authorization.reason);

    if (event.payloadRef !== undefined) return this.drop(event, 'payload-ref');
    if (!this.hasIdentity(event)) return this.drop(event, 'invalid-event');
    if (this.seenEventIds.has(event.eventId)) return this.drop(event, 'duplicate');
    if (this.terminalRuns.has(event.runId)) return this.drop(event, 'duplicate');
    if (event.type === 'run.started' && this.startedRuns.has(event.runId)) return this.drop(event, 'duplicate');

    try {
      const events = this.mapEvent(event, effective.policy ?? {});
      if (events.length === 0) return this.drop(event, 'unsupported');

      this.rememberEventId(event.eventId);
      if (event.type === 'run.started') {
        this.startedRuns.add(event.runId);
        this.threads.set(event.runId, this.resolveThreadId(event));
      }
      if (this.isTerminal(event)) this.terminalRuns.add(event.runId);

      return { events, dropped: [] };
    } catch (error) {
      return this.dropForError(event, error);
    }
  }

  /** Closes any open text message when the transport ends a run outside a canonical terminal event. */
  closeRun(runId: string): AgUiProjectionResult {
    const closed = this.closeOpenItems(runId);
    return { events: closed.events, dropped: [] };
  }

  reset(): void {
    this.openTexts.clear();
    this.openTools.clear();
    this.completedToolCalls.clear();
    this.seenEventIds.clear();
    this.startedRuns.clear();
    this.terminalRuns.clear();
    this.threads.clear();
  }

  /**
   * Maps a frontend command across the AG-UI boundary. Without an engine
   * ingress the projector reports pending/unsupported; it never emits a fake
   * RUN_STARTED or claims that a resume succeeded.
   */
  projectCommand(command: AgUiRunCommand, options?: AgUiProjectionOptions): AgUiCommandBoundaryResult {
    const type = commandType(command);
    this.validateCommand(command, type);
    const effective = options ?? this.defaultOptions;
    if (!effective) throw invalid('INVALID_COMMAND', 'command projection requires a viewer');
    if (effective.viewer === undefined || effective.viewer === null || effective.viewer.principal === undefined) {
      return { status: 'rejected', commandType: type, reason: 'MISSING_PRINCIPAL' };
    }

    const ingress = effective.commandIngress;
    if (ingress === undefined) {
      if (type === 'run') {
        const mapping = mapAgUiRunCommand(command);
        const commandId = mapping.status === 'accepted' ? mapping.command.commandId : undefined;
        return {
          status: 'pending',
          commandType: type,
          ...(commandId !== undefined ? { commandId } : {}),
          reason: 'COMMAND_INGRESS_UNAVAILABLE',
        };
      }
      return { status: 'unsupported', commandType: type, reason: 'ENGINE_CONTROL_NOT_AVAILABLE' };
    }

    try {
      const result: AgUiCommandIngressResult = ingress.submit(command, { viewer: effective.viewer });
      if (!this.isIngressResult(result)) {
        throw invalid('INVALID_COMMAND', 'command ingress returned an invalid result');
      }
      return { ...result, commandType: type };
    } catch (error) {
      if (effective.policy?.strictCommands === true) {
        if (error instanceof AgUiProjectionError) throw error;
        throw new AgUiProjectionError('COMMAND_INGRESS_FAILED', 'command ingress failed');
      }
      return { status: 'rejected', commandType: type, reason: 'COMMAND_INGRESS_FAILED' };
    }
  }

  private validateCommand(command: AgUiRunCommand, type: 'run' | 'resume' | 'cancel'): void {
    if (typeof command !== 'object' || command === null) {
      throw invalid('INVALID_COMMAND', 'command must be an object');
    }
    if (type === 'run') {
      if (!('input' in command)) throw invalid('INVALID_COMMAND', 'run command requires input');
    } else if (type === 'resume') {
      if (!('decision' in command)) throw invalid('INVALID_COMMAND', 'resume command requires decision');
      if (command.decision !== 'approve' && command.decision !== 'reject' && command.decision !== 'modify') {
        throw invalid('INVALID_COMMAND', 'resume decision must be approve, reject or modify');
      }
      safeIdentifier(command.approvalId, 'approvalId');
      safeIdentifier(command.runId, 'runId');
      if (command.resume !== undefined) {
        for (const entry of command.resume) this.validateResumeEntry(entry);
      }
    } else {
      safeIdentifier(command.runId, 'runId');
    }
    if (command.idempotencyKey !== undefined) safeIdentifier(command.idempotencyKey, 'idempotencyKey');
    if (command.traceId !== undefined) safeIdentifier(command.traceId, 'traceId');
    if ('threadId' in command && command.threadId !== undefined) safeIdentifier(command.threadId, 'threadId');
  }

  private validateResumeEntry(entry: ResumeEntry): void {
    safeIdentifier(entry.interruptId, 'resume.interruptId');
    if (entry.status !== 'resolved' && entry.status !== 'cancelled') {
      throw invalid('INVALID_COMMAND', 'resume status must be resolved or cancelled');
    }
  }

  private isIngressResult(value: AgUiCommandIngressResult): boolean {
    if (typeof value !== 'object' || value === null) return false;
    return (
      value.status === 'accepted' ||
      value.status === 'pending' ||
      value.status === 'unsupported' ||
      value.status === 'rejected'
    );
  }

  private hasIdentity(event: CanonicalEventEnvelope): boolean {
    try {
      safeIdentifier(event.eventId, 'eventId');
      safeIdentifier(event.runId, 'runId');
      safeIdentifier(event.sessionId, 'sessionId');
      if (event.threadId !== undefined) safeIdentifier(event.threadId, 'threadId');
      if (event.subagentRunId !== undefined) safeIdentifier(event.subagentRunId, 'subagentRunId');
      return true;
    } catch {
      return false;
    }
  }

  private rememberEventId(eventId: string): void {
    this.seenEventIds.add(eventId);
    if (this.seenEventIds.size > MAX_SEEN_EVENT_IDS) {
      const oldest = this.seenEventIds.values().next().value;
      if (typeof oldest === 'string') this.seenEventIds.delete(oldest);
    }
  }

  private isTerminal(event: CanonicalEventEnvelope): boolean {
    // run.cancel.accepted is an internal acknowledgement, not a run terminal.
    // The bridge cancel path ends a run with run.finished(cancelled); keeping
    // this event non-terminal prevents a duplicate RUN_FINISHED and lets the
    // authoritative run.finished / run.error decide the outcome.
    return (
      event.type === 'run.finished' ||
      event.type === 'run.error' ||
      event.type === 'approval.requested'
    );
  }

  private drop(event: CanonicalEventEnvelope, reason: AgUiDroppedEvent['reason']): AgUiProjectionResult {
    return { events: [], dropped: [{ eventId: String(event.eventId ?? 'unknown'), reason }] };
  }

  private dropForError(event: CanonicalEventEnvelope, error: unknown): AgUiProjectionResult {
    if (error instanceof AgUiProjectionError) {
      if (error.code === 'UNSUPPORTED_EVENT') return this.drop(event, 'unsupported');
      if (error.code === 'INVALID_PAYLOAD' || error.code === 'INVALID_STATE') return this.drop(event, 'invalid-payload');
      return this.drop(event, 'invalid-event');
    }
    return this.drop(event, 'invalid-event');
  }

  private resolveThreadId(event: CanonicalEventEnvelope): string {
    const tracked = this.threads.get(event.runId);
    if (tracked !== undefined) {
      if (event.threadId !== undefined && event.threadId !== tracked) {
        throw invalid('INVALID_EVENT', 'run threadId changed during the run');
      }
      return tracked;
    }
    return safeIdentifier(event.threadId ?? event.sessionId, 'threadId');
  }

  private attributable(event: CanonicalEventEnvelope): { timestamp?: number; subagentRunId?: string } {
    const base = projectEventBase(event);
    return {
      ...base,
      ...(base.subagentRunId !== undefined
        ? { subagentRunId: safeIdentifier(base.subagentRunId, 'subagentRunId') }
        : {}),
    };
  }

  private pendingToolCallIdsForRun(runId: string): string[] {
    const pending: string[] = [];
    for (const tool of this.openTools.values()) {
      if (tool.runId === runId) pending.push(tool.toolCallId);
    }
    return pending;
  }

  private closeOpenItems(runId: string, timestamp?: number): CloseOpenItemsResult {    const events: AgUiEvent[] = [];
    const pendingToolCallIds: string[] = [];
    const time = timestamp !== undefined ? { timestamp } : {};

    for (const [key, text] of this.openTexts) {
      if (text.runId !== runId) continue;
      events.push({
        ...time,
        type: 'TEXT_MESSAGE_END',
        messageId: text.messageId,
        ...(text.subagentRunId !== undefined ? { subagentRunId: text.subagentRunId } : {}),
      });
      this.openTexts.delete(key);
    }

    for (const [key, tool] of this.openTools) {
      if (tool.runId !== runId) continue;
      if (!tool.endEmitted) {
        events.push({
          ...time,
          type: 'TOOL_CALL_END',
          toolCallId: tool.toolCallId,
          ...(tool.subagentRunId !== undefined ? { subagentRunId: tool.subagentRunId } : {}),
        });
      }
      this.openTools.delete(key);
      pendingToolCallIds.push(tool.toolCallId);
    }

    return { events, pendingToolCallIds };
  }

  private findOpenText(runId: string, subagentRunId?: string): OpenTextState | undefined {
    for (const text of this.openTexts.values()) {
      if (text.runId !== runId) continue;
      if (text.subagentRunId !== subagentRunId) continue;
      return text;
    }
    return undefined;
  }

  private mapEvent(event: CanonicalEventEnvelope, policy: AgUiProjectionPolicy): AgUiEvent[] {
    const payload = event.payloadInline ?? {};

    switch (event.type) {
      case 'user.message': {
        // 24 批 3-1：用户侧文本投影为 AG-UI 用户消息三连（START role=user，CONTENT 全文，END 收口）
        const text = typeof payload['text'] === 'string' ? payload['text'] : '';
        const messageId = `user-${String(payload['turnId'] ?? event.runId ?? 'na')}`;
        return [
          { ...timestampOnly(event), type: 'TEXT_MESSAGE_START', messageId, role: 'user' },
          { ...timestampOnly(event), type: 'TEXT_MESSAGE_CONTENT', messageId, delta: text },
          { ...timestampOnly(event), type: 'TEXT_MESSAGE_END', messageId },
        ];
      }
      case 'run.started': {
        const threadId = safeIdentifier(event.threadId ?? event.sessionId, 'threadId');
        return [
          {
            ...timestampOnly(event),
            type: 'RUN_STARTED',
            threadId,
            runId: event.runId,
            protocolVersion: AG_UI_PROTOCOL_VERSION,
          },
        ];
      }

      case 'run.finished': {
        const timestamp = Date.parse(event.occurredAt);
        const outcome = this.runOutcome(payload, this.pendingToolCallIdsForRun(event.runId));
        const result = this.optionalJson(payload['result']);
        const threadId = this.resolveThreadId(event);
        const closed = this.closeOpenItems(event.runId, Number.isFinite(timestamp) ? timestamp : undefined);
        return [
          ...closed.events,
          {
            ...timestampOnly(event),
            type: 'RUN_FINISHED',
            threadId,
            runId: event.runId,
            outcome,
            ...(result !== undefined ? { result } : {}),
          },
        ];
      }

      case 'run.error': {
        const timestamp = Date.parse(event.occurredAt);
        const message = safeLabel(
          stringField(payload, 'message') ?? stringField(payload, 'errorCode') ?? 'run failed',
          policy.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS,
        );
        const rawCode = stringField(payload, 'errorCode');
        const code = rawCode !== undefined ? safeLabel(rawCode, 128) : undefined;
        const closed = this.closeOpenItems(event.runId, Number.isFinite(timestamp) ? timestamp : undefined);
        return [
          ...closed.events,
          {
            ...timestampOnly(event),
            type: 'RUN_ERROR',
            message,
            ...(code !== undefined ? { code } : {}),
          },
        ];
      }

      case 'step.started':
      case 'step.finished': {
        const stepName = safeLabel(
          stringField(payload, 'name') ?? stringField(payload, 'stepName') ?? `step-${event.stepId ?? event.sequence}`,
          256,
        );
        return [
          {
            ...this.attributable(event),
            type: event.type === 'step.started' ? 'STEP_STARTED' : 'STEP_FINISHED',
            stepName,
          },
        ];
      }

      case 'text.delta': {
        const text = payload['text'];
        if (typeof text !== 'string') throw invalid('INVALID_PAYLOAD', 'text.delta requires a string text');
        const fallbackMessageId =
          event.subagentRunId !== undefined
            ? `message-${event.runId}-${event.subagentRunId}`
            : `message-${event.runId}`;
        const messageId = safeIdentifier(
          stringField(payload, 'messageId') ?? fallbackMessageId,
          'messageId',
        );
        const base = this.attributable(event);
        const delta = sanitizeAgUiText(text, policy.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS);
        const key = runKey(event.runId, messageId);
        const events: AgUiEvent[] = [];
        if (!this.openTexts.has(key)) {
          this.openTexts.set(key, {
            runId: event.runId,
            messageId,
            ...(event.subagentRunId !== undefined ? { subagentRunId: event.subagentRunId } : {}),
          });
          events.push({ ...base, type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' });
        }
        events.push(withLegacyTextAlias({ ...base, type: 'TEXT_MESSAGE_CONTENT', messageId, delta, content: delta }));
        return events;
      }

      case 'tool.call.started': {
        const toolCallId = safeIdentifier(
          stringField(payload, 'toolCallId') ?? `tool-${event.runId}-${event.sequence}`,
          'toolCallId',
        );
        const toolName = safeIdentifier(stringField(payload, 'toolName') ?? 'unknown_tool', 'toolName');
        if (!TOOL_NAME_PATTERN.test(toolName)) throw invalid('INVALID_PAYLOAD', 'tool name contains forbidden characters');
        if (!isToolNameAllowed(toolName, policy)) {
          throw new AgUiProjectionError('UNSUPPORTED_EVENT', 'tool is not on the projection allowlist');
        }
        const key = runKey(event.runId, toolCallId);
        if (this.openTools.has(key) || this.completedToolCalls.has(key)) {
          throw invalid('INVALID_EVENT', 'duplicate tool call lifecycle');
        }
        const sanitized = sanitizeToolArguments(toolName, payload['arguments'], policy);
        const base = this.attributable(event);
        const openText = this.findOpenText(event.runId, event.subagentRunId);
        const argsDelta = JSON.stringify(sanitized.arguments);
        this.openTools.set(key, {
          runId: event.runId,
          toolCallId,
          toolName,
          ...(event.subagentRunId !== undefined ? { subagentRunId: event.subagentRunId } : {}),
          endEmitted: true,
        });
        return [
          {
            ...base,
            type: 'TOOL_CALL_START',
            toolCallId,
            toolCallName: toolName,
            ...(openText !== undefined ? { parentMessageId: openText.messageId } : {}),
          },
          { ...base, type: 'TOOL_CALL_ARGS', toolCallId, delta: argsDelta },
          { ...base, type: 'TOOL_CALL_END', toolCallId },
        ];
      }

      case 'tool.call.finished': {
        const openForRun = Array.from(this.openTools.values()).filter((tool) => tool.runId === event.runId);
        const explicitId = stringField(payload, 'toolCallId');
        if (explicitId === undefined && openForRun.length === 0) {
          throw invalid('INVALID_PAYLOAD', 'tool result has no toolCallId and no open tool call');
        }
        if (explicitId === undefined && openForRun.length > 1) {
          throw invalid('INVALID_PAYLOAD', 'tool result is ambiguous: multiple open tool calls');
        }
        const toolCallId = safeIdentifier(explicitId ?? openForRun[0]!.toolCallId, 'toolCallId');
        const key = runKey(event.runId, toolCallId);
        if (this.completedToolCalls.has(key)) throw invalid('INVALID_EVENT', 'duplicate tool result');
        const openTool = this.openTools.get(key);
        if (openTool === undefined) {
          throw invalid('INVALID_PAYLOAD', 'tool result has no matching open tool call');
        }
        if (event.subagentRunId !== openTool.subagentRunId) {
          throw invalid('INVALID_EVENT', 'tool result subagent attribution does not match the open tool call');
        }
        if (!isToolNameAllowed(openTool.toolName, policy)) {
          throw new AgUiProjectionError('UNSUPPORTED_EVENT', 'tool is not on the projection allowlist');
        }
        const rawResult =
          payload['result'] ??
          payload['summary'] ??
          payload['content'] ??
          (payload['ok'] !== undefined ? { ok: payload['ok'], ...(payload['errorCode'] !== undefined ? { errorCode: payload['errorCode'] } : {}) } : undefined) ??
          payload['status'] ??
          '';
        const content = sanitizeToolResult(rawResult, policy);
        const messageId = safeIdentifier(
          stringField(payload, 'messageId') ?? `tool-result-${toolCallId}`,
          'messageId',
        );
        const base = this.attributable(event);
        const events: AgUiEvent[] = [];
        if (!openTool.endEmitted) {
          events.push({ ...base, type: 'TOOL_CALL_END', toolCallId });
        }
        this.openTools.delete(key);
        this.completedToolCalls.add(key);
        events.push({ ...base, type: 'TOOL_CALL_RESULT', messageId, toolCallId, content, role: 'tool' });
        return events;
      }

      case 'state.snapshot': {
        const rawSnapshot = payload['snapshot'] ?? payload['state'];
        if (rawSnapshot === undefined) throw invalid('INVALID_STATE', 'state.snapshot requires a snapshot');
        return [
          {
            ...this.attributable(event),
            type: 'STATE_SNAPSHOT',
            snapshot: toJsonValue(sanitizeAgUiPayload(rawSnapshot)),
          },
        ];
      }

      case 'state.delta': {
        const rawDelta = payload['delta'] ?? payload['patch'];
        if (!Array.isArray(rawDelta) || rawDelta.length > MAX_PATCH_OPERATIONS) {
          throw invalid('INVALID_STATE', 'state.delta requires a JSON Patch array');
        }
        const delta = rawDelta.map(parsePatchOperation);
        return [{ ...this.attributable(event), type: 'STATE_DELTA', delta }];
      }

      case 'subagent.started': {
        const subagentRunId = safeIdentifier(
          event.subagentRunId ?? stringField(payload, 'subagentRunId') ?? '',
          'subagentRunId',
        );
        const name = safeLabel(
          stringField(payload, 'name') ?? stringField(payload, 'summary') ?? `subagent-${subagentRunId}`,
          256,
        );
        const description = stringField(payload, 'description');
        const parentSubagentRunId = safeOptionalIdentifier(payload['parentSubagentRunId'], 'parentSubagentRunId');
        const parentToolCallId = safeOptionalIdentifier(payload['parentToolCallId'], 'parentToolCallId');
        const parentMessageId = safeOptionalIdentifier(payload['parentMessageId'], 'parentMessageId');
        return [
          {
            ...timestampOnly(event),
            type: 'SUBAGENT_STARTED',
            subagentRunId,
            name,
            ...(description !== undefined ? { description: safeLabel(description, 1_024) } : {}),
            ...(parentSubagentRunId !== undefined ? { parentSubagentRunId } : {}),
            ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
            ...(parentMessageId !== undefined ? { parentMessageId } : {}),
          },
        ];
      }

      case 'subagent.completed': {
        const subagentRunId = safeIdentifier(
          event.subagentRunId ?? stringField(payload, 'subagentRunId') ?? '',
          'subagentRunId',
        );
        const status = stringField(payload, 'status') ?? stringField(payload, 'outcome');
        const failed = status === 'error' || status === 'failed' || payload['ok'] === false;
        if (failed) {
          const message = safeLabel(
            stringField(payload, 'message') ?? stringField(payload, 'errorCode') ?? 'subagent failed',
            policy.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS,
          );
          const rawCode = stringField(payload, 'errorCode');
          const code = rawCode !== undefined ? safeLabel(rawCode, 128) : undefined;
          return [
            {
              ...timestampOnly(event),
              type: 'SUBAGENT_ERROR',
              subagentRunId,
              message,
              ...(code !== undefined ? { code } : {}),
            },
          ];
        }
        const result = this.optionalJson(payload['result'] ?? payload['summary']);
        let outcome: SubagentFinishedOutcome = { type: 'success' };
        if (status === 'suspended') {
          const interruptIds = collectInterruptIds(payload);
          outcome = { type: 'suspended', ...(interruptIds.length > 0 ? { interruptIds } : {}) };
        }
        return [
          {
            ...timestampOnly(event),
            type: 'SUBAGENT_FINISHED',
            subagentRunId,
            ...(result !== undefined ? { result } : {}),
            outcome,
          },
        ];
      }

      case 'approval.requested': {
        const timestamp = Date.parse(event.occurredAt);
        const configuredInterrupts = payload['interrupts'];
        const interrupts =
          Array.isArray(configuredInterrupts) && configuredInterrupts.length > 0
            ? parseInterrupts(configuredInterrupts)
            : [this.approvalInterrupt(event, payload)];
        const threadId = this.resolveThreadId(event);
        const closed = this.closeOpenItems(event.runId, Number.isFinite(timestamp) ? timestamp : undefined);
        return [
          ...closed.events,
          {
            ...timestampOnly(event),
            type: 'RUN_FINISHED',
            threadId,
            runId: event.runId,
            outcome: { type: 'interrupt', interrupts },
          },
        ];
      }

      case 'approval.resolved':
        // A resolved approval is not a resumed run. The command ingress owns
        // resume; projection must not manufacture RUN_STARTED here.
        throw new AgUiProjectionError('UNSUPPORTED_EVENT', 'approval.resolved is not an AG-UI event');

      case 'run.cancel.requested':
      case 'run.cancel.accepted':
      case 'artifact.created':
        throw new AgUiProjectionError('UNSUPPORTED_EVENT', `${event.type} has no AG-UI projection`);

      case 'command.accepted':
      case 'command.rejected': {
        const commandId = safeIdentifier(
          stringField(payload, 'commandId') ?? event.eventId,
          'commandId',
        );
        const rejected = event.type === 'command.rejected';
        const reason = stringField(payload, 'reason');
        const value = toJsonValue(
          sanitizeAgUiPayload({
            commandId,
            status: rejected ? 'rejected' : 'accepted',
            ...(reason !== undefined ? { reason } : {}),
          }),
        );
        return [
          {
            ...timestampOnly(event),
            type: 'CUSTOM',
            name: rejected ? 'dsh.command.rejected' : 'dsh.command.accepted',
            value,
          },
        ];
      }

      case 'thinking.delta': {
        const text = payload['text'];
        if (typeof text !== 'string') throw invalid('INVALID_PAYLOAD', 'thinking.delta requires a string text');
        return [
          {
            ...this.attributable(event),
            type: 'CUSTOM',
            name: 'dsh.thinking.delta',
            value: safeLabel(text, policy.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS),
          },
        ];
      }

      default:
        throw new AgUiProjectionError('UNSUPPORTED_EVENT', 'unsupported canonical event type');
    }
  }

  private runOutcome(payload: Record<string, unknown>, pendingToolCallIds: readonly string[]): RunFinishedOutcome {
    const raw = payload['outcome'];
    if (isJsonObject(raw)) {
      const type = raw['type'];
      if (type === 'success') {
        return { type: 'success', ...(pendingToolCallIds.length > 0 ? { pendingToolCallIds } : {}) };
      }
      if (type === 'cancelled') return { type: 'cancelled' };
      if (type === 'interrupt') {
        return {
          type: 'interrupt',
          interrupts: parseInterrupts(raw['interrupts'] ?? payload['interrupts']),
        };
      }
      throw invalid('INVALID_PAYLOAD', 'run.finished outcome has an unsupported type');
    }

    if (raw !== undefined && typeof raw !== 'string') {
      throw invalid('INVALID_PAYLOAD', 'run.finished outcome must be a string or an object');
    }

    if (typeof raw === 'string') {
      if (raw === 'success') {
        return { type: 'success', ...(pendingToolCallIds.length > 0 ? { pendingToolCallIds } : {}) };
      }
      if (raw === 'cancelled') return { type: 'cancelled' };
      if (raw === 'interrupt') {
        return { type: 'interrupt', interrupts: parseInterrupts(payload['interrupts']) };
      }
      throw invalid('INVALID_PAYLOAD', 'run.finished outcome has an unsupported value');
    }

    const status = stringField(payload, 'status');
    if (status === 'cancelled') return { type: 'cancelled' };
    if (status === 'interrupted' || status === 'interrupt') {
      return { type: 'interrupt', interrupts: parseInterrupts(payload['interrupts']) };
    }
    if (status === 'failed' || status === 'error') {
      throw invalid('INVALID_PAYLOAD', 'run.finished cannot represent a failed run; use run.error');
    }
    return { type: 'success', ...(pendingToolCallIds.length > 0 ? { pendingToolCallIds } : {}) };
  }

  private approvalInterrupt(event: CanonicalEventEnvelope, payload: Record<string, unknown>): Interrupt {
    const id = safeIdentifier(stringField(payload, 'approvalId') ?? event.eventId, 'approvalId');
    const reason = safeLabel(stringField(payload, 'reason') ?? 'approval_required', 256);
    const message = safeLabel(stringField(payload, 'message') ?? reason, 2_048);
    const toolCallId = safeOptionalIdentifier(
      stringField(payload, 'toolCallId') ?? (event.causationType === 'event' ? event.causationId : undefined),
      'interrupt.toolCallId',
    );
    const subagentRunId =
      event.subagentRunId !== undefined ? safeIdentifier(event.subagentRunId, 'subagentRunId') : undefined;
    const expiresAtRaw = payload['expiresAt'];
    const expiresAt =
      typeof expiresAtRaw === 'string' && expiresAtRaw.length <= 64 && redactAgUiText(expiresAtRaw) === expiresAtRaw
        ? expiresAtRaw
        : undefined;
    const responseSchema = isJsonObject(payload['responseSchema'])
      ? (toJsonValue(sanitizeAgUiPayload(payload['responseSchema'])) as Record<string, AgUiJsonValue>)
      : undefined;
    return {
      id,
      reason,
      message,
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      ...(subagentRunId !== undefined ? { subagentRunId } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(responseSchema !== undefined ? { responseSchema } : {}),
    };
  }

  private optionalJson(value: unknown): AgUiJsonValue | undefined {
    if (value === undefined) return undefined;
    return toJsonValue(sanitizeAgUiPayload(value));
  }
}

/**
 * Maps a frontend command to a canonical command draft when the local
 * projection can do so without engine control. Resume and cancel require a
 * real control plane, so they are explicitly unsupported here.
 */
export function mapAgUiRunCommand(command: AgUiRunCommand): AgUiCommandMapping {
  if ('input' in command) {
    const runId = safeIdentifier(
      command.runId ?? `run-${Date.now().toString(36)}-${(commandSequence += 1)}`,
      'runId',
    );
    const commandId = nextCommandId(runId);
    const traceId = safeIdentifier(
      command.traceId ?? `trace-${commandId}`,
      'traceId',
    );
    const idempotencyKey =
      command.idempotencyKey !== undefined ? safeIdentifier(command.idempotencyKey, 'idempotencyKey') : undefined;
    const threadId = command.threadId !== undefined ? safeIdentifier(command.threadId, 'threadId') : undefined;
    return {
      status: 'accepted',
      command: {
        commandId,
        type: 'command.accepted',
        runId,
        ...(threadId !== undefined ? { threadId } : {}),
        traceId,
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      },
    };
  }

  if ('approvalId' in command) {
    return { status: 'unsupported', reason: 'ENGINE_CONTROL_NOT_AVAILABLE' };
  }

  return { status: 'unsupported', reason: 'ENGINE_CONTROL_NOT_AVAILABLE' };
}
