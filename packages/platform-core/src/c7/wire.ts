import {
  sanitizeAgUiPayload,
  sanitizeAgUiText,
  type AgUiEvent,
  type AgUiEventType,
  type AgUiJsonValue,
} from '@dsh/shared';
import type { C7SessionState, C7Snapshot, C7SseFrame } from './c7.types.js';

const FORBIDDEN_KEYS = new Set([
  'approvalid',
  'orgid',
  'principal',
  'traceid',
  'usage',
  'cost',
  'systemprompt',
  'prompt',
  'reasoning',
  'thinking',
  'raw',
]);

type WireValue = string | number | boolean | null | WireValue[] | { [key: string]: WireValue };

function sanitizeValue(value: unknown): WireValue {
  const sanitized = sanitizeAgUiPayload(value);
  return (sanitized === undefined ? null : sanitized) as WireValue;
}

/**
 * AG-UI SSE wire 白名单。projector 产出的对象可能带内存兼容字段
 * （例如 TEXT_MESSAGE_CONTENT.content），这里按官方字段重建，确保序列化后
 * 只包含 AG-UI 1.0 字段。
 */
export function toOfficialAgUiEvent(event: AgUiEvent): Record<string, WireValue> {
  const source = event as unknown as Record<string, unknown>;
  const output: Record<string, WireValue> = {
    type: event.type,
  };
  if (typeof source['timestamp'] === 'number') output['timestamp'] = source['timestamp'];
  if (typeof source['subagentRunId'] === 'string') output['subagentRunId'] = source['subagentRunId'];

  const copy = (key: string): void => {
    if (source[key] !== undefined) output[key] = sanitizeValue(source[key]);
  };

  switch (event.type) {
    case 'RUN_STARTED':
      copy('threadId');
      copy('runId');
      copy('protocolVersion');
      break;
    case 'RUN_FINISHED':
      copy('threadId');
      copy('runId');
      copy('result');
      copy('outcome');
      break;
    case 'RUN_ERROR':
      output['message'] = sanitizeAgUiText(String(source['message'] ?? 'run failed'), 2_048);
      copy('code');
      break;
    case 'STEP_STARTED':
    case 'STEP_FINISHED':
      output['stepName'] = sanitizeAgUiText(String(source['stepName'] ?? 'step'), 256);
      break;
    case 'TEXT_MESSAGE_START':
      copy('messageId');
      copy('role');
      copy('name');
      // 24 批 3-1：用户气泡随 START 携带全文（AG-UI 官方外扩展字段，披露）
      copy('text');
      break;
    case 'TEXT_MESSAGE_CONTENT':
      copy('messageId');
      // 官方字段只有 delta；显式不输出 content 兼容别名。
      output['delta'] = sanitizeAgUiText(String(source['delta'] ?? ''), 32 * 1024);
      break;
    case 'TEXT_MESSAGE_END':
      copy('messageId');
      break;
    case 'TOOL_CALL_START':
      copy('toolCallId');
      copy('toolCallName');
      copy('parentMessageId');
      break;
    case 'TOOL_CALL_ARGS':
      copy('toolCallId');
      output['delta'] = sanitizeAgUiText(String(source['delta'] ?? ''), 8 * 1024);
      break;
    case 'TOOL_CALL_END':
      copy('toolCallId');
      break;
    case 'TOOL_CALL_RESULT':
      copy('messageId');
      copy('toolCallId');
      output['content'] = sanitizeAgUiText(String(source['content'] ?? ''), 4 * 1024);
      copy('role');
      break;
    case 'STATE_SNAPSHOT':
      copy('snapshot');
      break;
    case 'STATE_DELTA':
      copy('delta');
      break;
    case 'SUBAGENT_STARTED':
      copy('subagentRunId');
      copy('name');
      copy('description');
      copy('parentSubagentRunId');
      copy('parentToolCallId');
      copy('parentMessageId');
      break;
    case 'SUBAGENT_FINISHED':
      copy('subagentRunId');
      copy('result');
      copy('outcome');
      break;
    case 'SUBAGENT_ERROR':
      copy('subagentRunId');
      output['message'] = sanitizeAgUiText(String(source['message'] ?? 'subagent failed'), 2_048);
      copy('code');
      break;
    case 'CUSTOM':
      copy('name');
      copy('value');
      break;
    default:
      break;
  }

  assertNoForbiddenKeys(output);
  return output;
}

function assertNoForbiddenKeys(value: unknown, path = ''): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoForbiddenKeys(item, `${path}[${index}]`));
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) {
      throw new Error(`AG-UI wire field is forbidden: ${path}.${key}`);
    }
    assertNoForbiddenKeys(child, path === '' ? key : `${path}.${key}`);
  }
}

export function encodeSseFrame(event: AgUiEvent, cursor?: number): C7SseFrame {
  const official = toOfficialAgUiEvent(event);
  return {
    ...(cursor !== undefined ? { id: cursor } : {}),
    data: JSON.stringify(official),
  };
}

export function buildStateSnapshotEvent(snapshot: C7Snapshot, timestamp = Date.now()): AgUiEvent {
  // C7 bootstrap snapshot：只包含用户可见状态，不含 cursor/org/principal/trace。
  return {
    type: 'STATE_SNAPSHOT',
    timestamp,
    snapshot: snapshot.state as unknown as AgUiJsonValue,
  };
}

export function encodeStateSnapshotFrame(snapshot: C7Snapshot, cursor?: number): C7SseFrame {
  return encodeSseFrame(buildStateSnapshotEvent(snapshot), cursor);
}

export function serializeSseFrame(frame: C7SseFrame): string {
  const id = frame.id !== undefined ? `id: ${frame.id}\n` : '';
  return `${id}data: ${frame.data}\n\n`;
}

export function isOfficialEventType(value: string): value is AgUiEventType {
  return OFFICIAL_TYPES.has(value);
}

const OFFICIAL_TYPES = new Set<string>([
  'RUN_STARTED',
  'RUN_FINISHED',
  'RUN_ERROR',
  'STEP_STARTED',
  'STEP_FINISHED',
  'TEXT_MESSAGE_START',
  'TEXT_MESSAGE_CONTENT',
  'TEXT_MESSAGE_END',
  'TOOL_CALL_START',
  'TOOL_CALL_ARGS',
  'TOOL_CALL_END',
  'TOOL_CALL_RESULT',
  'STATE_SNAPSHOT',
  'STATE_DELTA',
  'SUBAGENT_STARTED',
  'SUBAGENT_FINISHED',
  'SUBAGENT_ERROR',
  'CUSTOM',
]);

export function assertSnapshotStateShape(state: C7SessionState): void {
  assertNoForbiddenKeys(state);
}
