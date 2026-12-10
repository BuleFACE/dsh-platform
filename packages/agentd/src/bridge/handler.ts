/**
 * B33-I11-r2 · 真实命令处理器：接 engine-bridge 内部端点 + 结果引用回填 + 失败映射。
 *
 * 失败映射（契约 §8；真机演练归 I12，本单只做代码与单测）：
 * - 超过信封 `deadlineMs`（缺省 120_000）→ `status=timeout`，`retryable=false`；
 * - 桥返回 4xx → `status=failed`，`error.code` 透出桥侧错误码（若可得），`retryable=false`；
 * - 网络错误 / 5xx → `status=failed`，`retryable=true`（NAK 重投语义，`max_deliver=3` 后进 DLQ）。
 *
 * 结果回填（严禁编数）：结束后读 `dsh_session_headers` 头部 `lastSequence`；
 * 读不到（键不存在 / 值不合法 / KV 报错）→ `lastSequence=null`、`state=unavailable`，
 * 绝不估算、偏移或沿用上一条命令序号。
 */
import {
  BridgeUpstreamError,
  EngineBridgeClient,
  type BridgeTurnResult,
} from './engine-bridge-client.js';
import type { SessionHeaderQuery } from './session-header-store.js';
import type {
  CommandEnvelope,
  CommandError,
  CommandHandler,
  CommandOutcome,
  CommandResultRef,
} from '../types.js';

/** 信封 `deadlineMs` 缺省（与平台侧 `DEFAULT_DEADLINE_MS` 对齐）。 */
export const DEFAULT_HANDLER_DEADLINE_MS = 120_000;

/** 处理器依赖端口（测试可注入假客户端 / 假头部桶）。 */
export interface EngineBridgeHandlerDeps {
  client: EngineBridgeClient;
  headerQuery: SessionHeaderQuery;
  /** 信封未带 `deadlineMs` 时的兜底超时（ms）。 */
  defaultDeadlineMs?: number;
}

function deadlineOf(envelope: CommandEnvelope, fallback: number): number {
  const raw = envelope.deadlineMs;
  if (raw === undefined || raw === null) return fallback;
  if (!Number.isSafeInteger(raw) || raw <= 0) return fallback;
  return raw;
}

function delay(ms: number): Promise<never> {
  return new Promise((_resolve, reject) => {
    setTimeout(() => reject(new Error(`deadline exceeded after ${ms}ms`)), ms);
  });
}

function reasonOf(envelope: CommandEnvelope): string | undefined {
  const reason = envelope.payload?.reason;
  return typeof reason === 'string' && reason !== '' ? reason : undefined;
}

/** 桥侧调用路由：`turn` 走 turns 流；`close` / `cancel` 走 DELETE；其余 verb 不可重试失败。 */
async function callBridge(
  client: EngineBridgeClient,
  envelope: CommandEnvelope,
): Promise<BridgeTurnResult | undefined> {
  switch (envelope.verb) {
    case 'turn':
      return client.turn(envelope.sessionId, envelope.payload);
    case 'close':
    case 'cancel':
      await client.close(envelope.sessionId, reasonOf(envelope));
      return undefined;
    default:
      // `resume` 复用既有 `/v1/sessions/{id}/resume` 链路，不经本总线；闭集外 verb 不重试。
      throw new BridgeUpstreamError(0, 'UNSUPPORTED_VERB', `verb 不经命令面总线: ${envelope.verb}`, false);
  }
}

function bridgeErrorOutcome(error: BridgeUpstreamError): CommandOutcome {
  const code = error.bridgeCode ?? (error.status >= 500 || error.status === 0 ? 'ENGINE_UNAVAILABLE' : 'BRIDGE_4XX');
  const outcome: CommandOutcome = {
    status: 'failed',
    retryable: error.retryable,
    error: { code, message: error.message } satisfies CommandError,
  };
  return outcome;
}

/** 装配真实处理器（替换 I07 占位 `createPlaceholderHandler`）。 */
export function createEngineBridgeHandler(deps: EngineBridgeHandlerDeps): CommandHandler {
  const fallback = deps.defaultDeadlineMs ?? DEFAULT_HANDLER_DEADLINE_MS;

  return async (envelope: CommandEnvelope): Promise<CommandOutcome> => {
    const deadlineMs = deadlineOf(envelope, fallback);

    try {
      await Promise.race([
        callBridge(deps.client, envelope),
        delay(deadlineMs),
      ]);
    } catch (error) {
      if (error instanceof BridgeUpstreamError) {
        return bridgeErrorOutcome(error);
      }
      // 超时（race 到点）→ timeout 终态，ACK，不重试。
      if (error instanceof Error && /deadline exceeded/i.test(error.message)) {
        return {
          status: 'timeout',
          retryable: false,
          error: { code: 'DEADLINE_EXCEEDED', message: error.message },
        };
      }
      // 未预期异常按可重试失败（与 worker 兜底口径一致）。
      return {
        status: 'failed',
        retryable: true,
        error: { code: 'HANDLER_EXCEPTION', message: error instanceof Error ? error.message : String(error) },
      };
    }

    const lastSequence = await deps.headerQuery.getLastSequence(envelope.sessionId);
    const resultRef: CommandResultRef = {
      sessionId: envelope.sessionId,
      lastSequence,
      state: lastSequence === null ? 'unavailable' : 'ok',
    };
    return { status: 'succeeded', retryable: false, resultRef };
  };
}
