/**
 * Per-type canonical event payload schema 注册表（06 §3，序1 step-3）。
 *
 * 单一权威来源：按事件类型声明其 payload 形状——永远保留的控制字段
 * （controlKeys）与超限截断为 preview 的大文本字段（contentKeys）。
 *
 * 与 engine-bridge 的关系：engine-bridge 因「引擎 Pod 零外部运行时依赖」边界
 * （见 packages/engine-bridge/src/types.ts、src/mcp/tokens.ts）不能 import 本表，
 * 故 packages/engine-bridge/src/canonical-payload.ts 内联同构副本
 * （CONTROL_FIELDS / CONTENT_FIELDS）。二者必须保持同步；一致性核对见
 * 09-contract-unification.md。本表随 CANONICAL_EVENT_TYPES 自动伸缩，
 * 删除/新增事件类型无需手工维护键集合。
 */

import { CANONICAL_EVENT_TYPES, type CanonicalEventType } from './types.js';

export interface CanonicalEventPayloadSchema {
  readonly type: CanonicalEventType;
  /** 永远保留的控制字段（来源：canonical-payload CONTROL_FIELDS）。 */
  readonly controlKeys: readonly string[];
  /** 大文本内容字段，超限时由 compactCanonicalPayload 截断为 preview（来源：CONTENT_FIELDS）。 */
  readonly contentKeys: readonly string[];
}

/**
 * 控制字段：进入 canonical envelope 时永远保留，不参与 preview 截断。
 * 必须与 engine-bridge canonical-payload.ts CONTROL_FIELDS 同构。
 */
const CONTROL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'run.finished': ['outcome'],
  'run.error': ['code'],
  'tool.call.started': ['callId', 'tool', 'toolName'],
  'tool.call.finished': ['callId', 'tool', 'toolName', 'status', 'errorCode'],
  'text.delta': ['index', 'nativeType'],
  'thinking.delta': ['index', 'nativeType'],
  'user.message': ['turnId'],
  'step.started': ['phase', 'step', 'turn'],
  'step.finished': ['phase', 'step', 'turn'],
  'run.cancel.requested': ['reason'],
  'run.cancel.accepted': ['reason'],
};

/**
 * 内容字段：大文本/结构化结果，超限时保留受控 preview 并标记 truncated。
 * 必须与 engine-bridge canonical-payload.ts CONTENT_FIELDS 同构。
 */
const CONTENT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'run.finished': ['text'],
  'run.error': ['message', 'stderr'],
  'tool.call.started': ['input'],
  'tool.call.finished': ['result'],
  'text.delta': ['text'],
  'thinking.delta': ['text'],
  'user.message': ['text'],
};

/**
 * 全量注册表：对每个 canonical 事件类型生成 payload schema。
 * 未声明 control/content 的类型（如 approval.*、state.*、command.*、
 * subagent.*、artifact.created、run.started）得到空键集合——表示其 payload
 * 仅受全局 PAYLOAD_KEY_WHITELIST 与大小上限约束，无类型专属控制/内容字段。
 */
export const EVENT_PAYLOAD_SCHEMAS: Readonly<Record<CanonicalEventType, CanonicalEventPayloadSchema>> =
  Object.freeze(
    Object.fromEntries(
      CANONICAL_EVENT_TYPES.map((type) => [
        type,
        Object.freeze({
          type,
          controlKeys: Object.freeze(CONTROL_FIELDS[type] ?? []),
          contentKeys: Object.freeze(CONTENT_FIELDS[type] ?? []),
        }),
      ]),
    ) as Record<CanonicalEventType, CanonicalEventPayloadSchema>,
  );

/** 取某事件类型的 payload schema；类型不存在时由 TS 联合类型拦住。 */
export function getEventPayloadSchema(type: CanonicalEventType): CanonicalEventPayloadSchema {
  return EVENT_PAYLOAD_SCHEMAS[type];
}

/** 某类型 payload 的控制+内容键全集（去重），供消费者做 per-type 形状对齐。 */
export function eventPayloadKeys(type: CanonicalEventType): readonly string[] {
  const schema = EVENT_PAYLOAD_SCHEMAS[type];
  return [...new Set([...schema.controlKeys, ...schema.contentKeys])];
}
