/**
 * B33-I11-r2 · 真实命令处理器：接 engine-bridge 内部端点 + 结果引用回填 + 失败映射。
 *
 * 失败映射（契约 §8；真机演练归 I12，本单只做代码与单测）：
 * - 超过信封 `deadlineMs`（缺省 120_000）→ `status=timeout`，`retryable=false`；
 * - 桥返回 4xx → `status=failed`，`error.code` 透出桥侧错误码（若可得），`retryable=false`；
 * - 网络错误 / 5xx → `status=failed`，`retryable=true`（NAK 重投语义，`max_deliver=3` 后进 DLQ）；
 * - B33-F2：`cancel` 且桥明确报 `NO_ACTIVE_RUN`（409，会话空闲、本就没有在途 run）→
 *   用户取消意图已达成，按语义成功落 `status=cancelled`，`retryable=false`；判定以错误码为准，
 *   同是 409 的 `SESSION_BUSY` 以及其他 4xx（如 `SESSION_NOT_FOUND`）仍维持 `failed`。
 * - B33-F4：桥侧预设类 4xx（`INVALID_PRESET_ID` / `PRESET_NOT_FOUND` / `PRESET_NOT_BOUND`）
 *   归一为 `status=failed`、`retryable=false`、`error.code=UNKNOWN_PRESET`（契约 C5：未知预设
 *   必须显式报错，不得静默降级为默认预设）；原桥码与桥侧 message 写进 `error.message` 排障。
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

/**
 * 桥侧调用路由：`turn` 走 turns 流；`close` 走 DELETE；`cancel` 走 POST /cancel；`resume` 走 POST /v1/sessions。
 * 契约 C5：`payload.presetId` 只在 `resume` 生效（透传 `agentPreset`）；`turn`/`close`/`cancel`
 * 上出现的 `presetId` 一律忽略，不映射为 `agentPreset`、不改动请求体。
 */
async function callBridge(
  client: EngineBridgeClient,
  envelope: CommandEnvelope,
): Promise<BridgeTurnResult | undefined> {
  const orgId = envelope.orgId;
  switch (envelope.verb) {
    case 'turn':
      return client.turn(envelope.sessionId, envelope.payload, orgId);
    case 'close':
      await client.close(envelope.sessionId, reasonOf(envelope), orgId);
      return undefined;
    case 'cancel':
      // v2 §五 cancel 特判：中断在跑 turn、不关会话；不复用 close 同款 DELETE。
      await client.cancel(envelope.sessionId, orgId);
      return undefined;
    case 'resume':
      // 续接既有会话：POST /v1/sessions；payload.presetId 非空时透传为 agentPreset（C5）。
      await client.resume(envelope.sessionId, envelope.payload, orgId);
      return undefined;
  }
}

/**
 * 桥错误 → 终态映射。
 *
 * B33-F2 空闲取消：`cancel` 遇桥 `NO_ACTIVE_RUN`（409）说明会话本就空闲、没有在途 run 可中断，
 * 取消意图已达成，属语义成功，落 `cancelled` 终态且不可重试；`error` 仍透出桥侧 code/message 排障。
 * 除此之外一律维持既有口径：5xx / 网络错误 `failed` + 可重试，其余 4xx `failed` + 不可重试。
 * 不能把 cancel 的所有 4xx 当成功：只有桥明确回 `NO_ACTIVE_RUN` 才是空闲，`SESSION_NOT_FOUND` 等仍是失败；
 * 409 还可能是 `SESSION_BUSY`（turn 忙锁），同样不属空闲取消。
 *
 * B33-F4 预设错误：桥回 `INVALID_PRESET_ID` / `PRESET_NOT_FOUND` / `PRESET_NOT_BOUND`，或消费侧
 * 解析 200 装载结果得到 `UNKNOWN_PRESET`（预设未装载成功）→ 归一 `UNKNOWN_PRESET`，不可重试；
 * 契约 C5 要求未知预设显式报错，不得静默降级为默认预设。原桥码与桥侧 message 保留在
 * `error.message` 中排障，不丢信息。
 */
const PRESET_ERROR_CODES = new Set([
  'INVALID_PRESET_ID',
  'PRESET_NOT_FOUND',
  'PRESET_NOT_BOUND',
  'UNKNOWN_PRESET',
]);

function bridgeErrorOutcome(
  envelope: CommandEnvelope,
  error: BridgeUpstreamError,
): CommandOutcome {
  if (envelope.verb === 'cancel' && error.bridgeCode === 'NO_ACTIVE_RUN') {
    return {
      status: 'cancelled',
      retryable: false,
      error: {
        code: error.bridgeCode ?? 'NO_ACTIVE_RUN',
        message: error.message,
      } satisfies CommandError,
    };
  }
  if (PRESET_ERROR_CODES.has(error.bridgeCode ?? '')) {
    return {
      status: 'failed',
      retryable: false,
      error: {
        code: 'UNKNOWN_PRESET',
        message: `${error.bridgeCode}: ${error.message}`,
      } satisfies CommandError,
    };
  }
  const code = error.bridgeCode ?? (error.status >= 500 || error.status === 0 ? 'ENGINE_UNAVAILABLE' : 'BRIDGE_4XX');
  return {
    status: 'failed',
    retryable: error.retryable,
    error: { code, message: error.message } satisfies CommandError,
  };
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
        return bridgeErrorOutcome(envelope, error);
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
    // cancel 成功 → `cancelled` 终态（v2 §六口径）；turn / close / resume 成功 → `succeeded`。
    const status: CommandOutcome['status'] = envelope.verb === 'cancel' ? 'cancelled' : 'succeeded';
    return { status, retryable: false, resultRef };
  };
}
