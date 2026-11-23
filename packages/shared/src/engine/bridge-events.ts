/**
 * DSH 原生事件 → EngineEvent 归一（契约 phase1-interfaces.md §4）。
 *
 * 桥（engine bridge）把 `dsh --json` 的 stdout 原样透传为 NDJSON，每行一个 JSON；
 * 本模块只做字段映射与状态归并，不做网络读取、不做业务语义假设。
 * 纯函数 + 可变状态对象，便于单测与未来其它引擎复用同一套归一规则。
 */

import type { EngineEvent, FinishReason, JsonObject, TokenUsage } from './types.js';

// 类型增强：缓存读取令牌数属于引擎用量的可选补充字段；主契约 TokenUsage 保持最小集，
// 在此以声明合并方式扩展，避免改动 types.ts 的既有导出形状。
declare module './types.js' {
  interface TokenUsage {
    cacheReadTokens?: number;
  }
}

/** 桥首行事件（phase1-interfaces.md §1） */
export interface BridgeSessionRaw {
  type: 'bridge.session';
  sessionId: string;
  cwd?: string;
}

/** DSH headless `--json` 原生事件（Phase 0 实测样例见报告 §4.1 证据 A） */
export type DshNativeRaw =
  | { type: 'session'; sessionId: string; cwd?: string }
  | BridgeSessionRaw
  | {
      type: 'status';
      phase: string;
      turn?: number;
      step?: number;
      usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; cacheReadTokens?: number };
      reason?: { kind?: string; error?: { code?: string; message?: string } };
    }
  | { type: 'thinking'; text: string }
  | { type: 'text'; text: string }
  | { type: 'tool_call'; callId: string; tool: string; input: JsonObject }
  | { type: 'tool_result'; callId: string; status: string; result: unknown }
  | { type: 'final'; text: string }
  | { type: 'error'; message: string; code?: string };

/** 一轮 turn 内的归并状态：usage 由 status.step_end 携带，final 时回填到 stream.done */
export interface BridgeStreamState {
  sessionId: string;
  turnId: string;
  lastUsage?: TokenUsage;
  deltaIndex: number;
  finished: boolean;
  sawToolCall: boolean;
  /** 原生 status 上报的结束原因 kind（cancelled / error / length 等），final 时回填 finishReason */
  lastReasonKind?: string;
  /** 本 turn 是否已出站 session.opened：桥首行 bridge.session 与原生 session 只保留首条 */
  openedEmitted: boolean;
}

export function createBridgeStreamState(sessionId: string, turnId: string): BridgeStreamState {
  return { sessionId, turnId, deltaIndex: 0, finished: false, sawToolCall: false, openedEmitted: false };
}

/** 原生 reason.kind → FinishReason 归一；未知原因回落给上层工具调用/stop 判定。 */
function mapReasonKind(kind: string | undefined): FinishReason | undefined {
  switch (kind) {
    case 'cancelled':
      return 'cancelled';
    case 'error':
      return 'error';
    case 'length':
      return 'length';
    default:
      return undefined;
  }
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function mapUsage(raw: DshNativeRaw & { usage?: unknown }): TokenUsage | undefined {
  const usage = raw.usage as {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    cacheReadTokens?: number;
  } | undefined;
  if (!usage || typeof usage !== 'object') return undefined;
  const promptTokens = Number(usage.inputTokens ?? 0);
  const completionTokens = Number(usage.outputTokens ?? 0);
  const totalTokens = Number(usage.totalTokens ?? promptTokens + completionTokens);
  if (!Number.isFinite(promptTokens) || !Number.isFinite(completionTokens)) return undefined;
  const mapped: TokenUsage = { promptTokens, completionTokens, totalTokens };
  const cacheReadTokens = Number(usage.cacheReadTokens ?? 0);
  if (Number.isFinite(cacheReadTokens) && cacheReadTokens > 0) {
    mapped.cacheReadTokens = cacheReadTokens;
  }
  return mapped;
}

/**
 * 归一单行桥事件。返回 null 表示该事件是纯元信息（status/心跳/空行），不产生对外事件；
 * `error` 原生事件归一为 `error`；`final` 结束后置 `state.finished = true`。
 */
export function normalizeBridgeEvent(raw: unknown, state: BridgeStreamState): EngineEvent | null {
  if (raw === null || typeof raw !== 'object') return null;
  const event = raw as Partial<DshNativeRaw>;
  const type = event.type;

  switch (type) {
    case 'bridge.session':
    case 'session': {
      // 同一 turn 内桥先后回传 bridge.session（包装事件）与原生 session，只保留首条；
      // 首条为 bridge.session，其 id 与适配器 engineRef#bridgeSessionId 一致，后续条 suppressed。
      if (state.openedEmitted) return null;
      state.openedEmitted = true;
      return {
        type: 'session.opened',
        sessionId: typeof event.sessionId === 'string' ? event.sessionId : state.sessionId,
        engineRef: typeof event.sessionId === 'string' ? event.sessionId : state.sessionId,
        at: new Date().toISOString(),
      };
    }

    case 'status': {
      const usage = mapUsage(event as DshNativeRaw);
      if (usage) state.lastUsage = usage;
      // turn_end 携带 reason.error 时，根因归一为 error 事件，避免被进度元信息吞掉
      const reason = (event as { reason?: { kind?: string; error?: { code?: string; message?: string } } }).reason;
      if (reason?.kind) state.lastReasonKind = reason.kind;
      if (reason?.kind === 'error' && reason.error) {
        return {
          type: 'error',
          sessionId: state.sessionId,
          turnId: state.turnId,
          code: asString(reason.error.code || 'UNKNOWN'),
          message: asString(reason.error.message),
          retryable: false,
        };
      }
      // 其余 status 是进度元信息，不外显为引擎事件
      return null;
    }

    case 'thinking': {
      const text = asString(event.text);
      if (text.trim() === '') return null; // 空思考增量不外显，避免空 chunk 抖动
      return {
        type: 'stream.delta',
        sessionId: state.sessionId,
        turnId: state.turnId,
        index: state.deltaIndex++,
        text,
        kind: 'thinking',
      };
    }

    case 'text': {
      const text = asString(event.text);
      if (text.trim() === '') return null; // 空正文增量不外显
      return {
        type: 'stream.delta',
        sessionId: state.sessionId,
        turnId: state.turnId,
        index: state.deltaIndex++,
        text,
        kind: 'text',
      };
    }

    case 'tool_call':
      state.sawToolCall = true;
      return {
        type: 'tool.call',
        sessionId: state.sessionId,
        turnId: state.turnId,
        call: {
          toolCallId: asString(event.callId),
          name: asString(event.tool),
          arguments: (event.input ?? {}) as JsonObject,
        },
      };

    case 'tool_result': {
      const ok = asString(event.status).toLowerCase() === 'completed';
      return {
        type: 'tool.result',
        sessionId: state.sessionId,
        turnId: state.turnId,
        result: {
          toolCallId: asString(event.callId),
          name: '',
          ok,
          content: asString(event.result),
        },
      };
    }

    case 'final': {
      state.finished = true;
      const reasonFinish = mapReasonKind(state.lastReasonKind);
      const finishReason: FinishReason = reasonFinish ?? (state.sawToolCall ? 'tool_calls' : 'stop');
      return {
        type: 'stream.done',
        sessionId: state.sessionId,
        turnId: state.turnId,
        text: asString(event.text),
        finishReason,
        ...(state.lastUsage ? { usage: state.lastUsage } : {}),
      };
    }

    case 'error':
      return {
        type: 'error',
        sessionId: state.sessionId,
        turnId: state.turnId,
        code: asString(event.code || 'UNKNOWN'),
        message: asString(event.message),
        retryable: false,
      };

    default:
      // 未知事件（心跳注释行、桥内部事件）忽略，不阻断流
      return null;
  }
}
