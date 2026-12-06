/**
 * B30-I28a · 管家会话端口生产实现（`WakeSessionPort`）。
 *
 * 定位：I44 的 runner 只认 `openOrResume` / `appendTurn` 两个端口；本条把它们接到平台既有
 * 内部会话 REST（`/internal/sessions`，`X-Internal-Token`）与 `session_binding` 仓储（找/续接）。
 *
 * 三条硬口径：
 *   1. **找/续接优先**：先按主体三元组（`agent` / `butler:<orgId>` / executorId 同值）在绑定仓储里
 *      找可续接（creating/active/suspended）的会话；命中才 `resumed=true`，否则新开。
 *   2. **不改 `src/session/**` 一行**：open / turns 全部走既有内部端点；令牌复用 `archive.internalToken`
 *      口径（内部端点只认内部令牌，不复用 facade.apiKey）。
 *   3. **失败带码、不吞异常**：401/403 → `BUTLER_SESSION_UNAUTHORIZED`；5xx/网络/超时/坏响应 →
 *      `BUTLER_SESSION_UNAVAILABLE`；turns 流内 `error` 事件 → `BUTLER_SESSION_TURN_FAILED`。
 *      不回落空会话、不静默续接失败的绑定。
 *
 * B30-I45b：开会话前先 `ensureButlerAgent` 解析管家专属 agent 与预设；解析失败 fail-closed 上抛，
 * **不许退回无预设会话**。新开会话请求体把预设写进 `metadata.agentPreset`（顶层 `agentPreset` 在
 * `/internal/sessions` 不生效；桥侧口径见 `engine/dsh-bridge.adapter.ts` 的「会话级 metadata 优先」）。
 */

import type { PrincipalType } from '@dsh/shared';
import { ButlerAgentResolveError, type ButlerAgentService, type ButlerAgentRef } from '../../identity/butler-agent.service.js';
import {
  isAuthorizableState,
  type SessionBinding,
} from '../../session/session-binding.js';
import type { WakeSessionPort } from '../wake-runner.js';
import { fetchWithTimeout, joinUrl, sanitizeFetchError, type FetchLike } from './http.js';

export const BUTLER_SESSION_ERROR_UNAUTHORIZED = 'BUTLER_SESSION_UNAUTHORIZED';
export const BUTLER_SESSION_ERROR_UNAVAILABLE = 'BUTLER_SESSION_UNAVAILABLE';
export const BUTLER_SESSION_ERROR_TURN_FAILED = 'BUTLER_SESSION_TURN_FAILED';
export const BUTLER_SESSION_ERROR_AGENT_UNRESOLVED = 'BUTLER_SESSION_AGENT_UNRESOLVED';

export type ButlerSessionErrorCode =
  | typeof BUTLER_SESSION_ERROR_UNAUTHORIZED
  | typeof BUTLER_SESSION_ERROR_UNAVAILABLE
  | typeof BUTLER_SESSION_ERROR_TURN_FAILED
  | typeof BUTLER_SESSION_ERROR_AGENT_UNRESOLVED;

/** 会话面出站错误：携带独立错误码与上游 HTTP 状态，runner 装配边界按原码上报。 */
export class ButlerSessionAdapterError extends Error {
  readonly code: ButlerSessionErrorCode;
  readonly status?: number;
  readonly details?: Record<string, unknown>;

  constructor(code: ButlerSessionErrorCode, message: string, status?: number, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ButlerSessionAdapterError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/** 绑定仓储最小形状（只依赖 listByPrincipal，便于测试注入替身）。 */
export interface BindingRepositoryLike {
  listByPrincipal(
    principalType: PrincipalType,
    principalId: string,
    options: { executorId?: string; limit?: number },
  ): Promise<SessionBinding[]>;
}

export interface ButlerSessionAdapterOptions {
  /** 平台内部面源站（无尾斜杠），如 `http://127.0.0.1:3100`。 */
  platformUrl: string;
  /** 内部令牌（`X-Internal-Token`）。装配侧应在缺料时就不接本 adapter；这里为空时调用即抛 UNAVAILABLE。 */
  internalToken: string;
  /** 绑定仓储（找/续接）；缺省时跳过续接直接新开。 */
  bindings?: BindingRepositoryLike;
  /** 单次请求超时（毫秒）。 */
  timeoutMs?: number;
  /** 可注入 fetcher（单测用桩；缺省全局 fetch）。 */
  fetcher?: FetchLike;
  /** I45b：管家绑 agent 服务；缺省 fail-closed（装配侧应按缺依赖守卫，不走到本 adapter 开会话）。 */
  butlerAgentService?: ButlerAgentService;
  /** 观测日志（单测可收串；缺省 console.log）。 */
  logger?: ButlerSessionLogger;
}

/** 最小日志面：只收装配行，不拖 Logger 进端口。 */
export interface ButlerSessionLogger {
  info?(message: string): void;
}

const DEFAULT_TIMEOUT_MS = 10_000;

interface OpenSessionBody {
  sessionId?: string;
  userId: string;
  principalType: PrincipalType;
  principalId: string;
  executorId: string;
  resume?: boolean;
  metadata?: Record<string, unknown>;
}

interface OpenSessionResponse {
  sessionId?: string;
}

function mapHttpStatus(status: number): ButlerSessionErrorCode {
  if (status === 401 || status === 403) return BUTLER_SESSION_ERROR_UNAUTHORIZED;
  return BUTLER_SESSION_ERROR_UNAVAILABLE;
}

/** 在绑定列表里取第一个可续接的会话（状态可授权即视为可续）。 */
function pickResumable(bindings: readonly SessionBinding[]): SessionBinding | undefined {
  return bindings.find((binding) => isAuthorizableState(binding.state));
}

/**
 * 管家会话 adapter：`POST /internal/sessions` 新开、`POST /internal/sessions/:id/turns` 写回一轮，
 * 续接靠绑定仓储查已有 sessionId。
 */
export class ButlerSessionAdapter implements WakeSessionPort {
  private readonly platformUrl: string;
  private readonly internalToken: string;
  private readonly bindings?: BindingRepositoryLike;
  private readonly timeoutMs: number;
  private readonly fetcher: FetchLike;
  private readonly butlerAgentService?: ButlerAgentService;
  private readonly logger: ButlerSessionLogger;

  constructor(options: ButlerSessionAdapterOptions) {
    this.platformUrl = options.platformUrl;
    this.internalToken = options.internalToken;
    this.bindings = options.bindings;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetcher = options.fetcher ?? fetch;
    this.butlerAgentService = options.butlerAgentService;
    this.logger = options.logger ?? { info: (message) => console.log(message) };
  }

  async openOrResume(input: {
    orgId: string;
    principal: string;
    triggerEventId: string;
  }): Promise<{ sessionId: string; resumed: boolean; agentId: string; presetId: string }> {
    // ① 先解析管家专属 agent + 预设：解析不到一律 fail-closed 上抛，不退回无预设会话。
    if (this.butlerAgentService === undefined) {
      throw new ButlerSessionAdapterError(
        BUTLER_SESSION_ERROR_AGENT_UNRESOLVED,
        '管家绑 agent 服务未装配（butlerAgentService 缺省）',
      );
    }
    let ref: ButlerAgentRef;
    try {
      ref = await this.butlerAgentService.ensureButlerAgent({ orgId: input.orgId });
    } catch (error) {
      // 服务错误码原样带进 reason（便于 wake_log.reason 一眼看出是预设没解析到还是会话端失败）。
      if (error instanceof ButlerAgentResolveError) {
        throw new ButlerSessionAdapterError(
          BUTLER_SESSION_ERROR_AGENT_UNRESOLVED,
          `管家 agent 预设解析失败（${error.code}）：${error.message}`,
          undefined,
          error.details,
        );
      }
      throw new ButlerSessionAdapterError(
        BUTLER_SESSION_ERROR_AGENT_UNRESOLVED,
        `管家 agent 预设解析失败：${sanitizeFetchError(error)}`,
      );
    }

    // ② 找/续接：绑定仓储命中可续接会话则直接复用，不重建会话。
    if (this.bindings !== undefined) {
      let existing: SessionBinding[];
      try {
        existing = await this.bindings.listByPrincipal('agent', input.principal, {
          executorId: input.principal,
          limit: 10,
        });
      } catch (error) {
        throw new ButlerSessionAdapterError(
          BUTLER_SESSION_ERROR_UNAVAILABLE,
          `管家会话绑定查询失败：${sanitizeFetchError(error)}`,
        );
      }
      const resumable = pickResumable(existing);
      if (resumable !== undefined) {
        // 既有绑定行若带历史 presetId（防御性读取；现有绑定表未落该列），与本轮 ensure 结果比对：
        // 不一致以 ensure 结果为准，并在日志里带 presetChanged=true。
        const previousPreset =
          typeof (resumable as { presetId?: unknown }).presetId === 'string'
            ? ((resumable as { presetId?: string }).presetId ?? '')
            : undefined;
        const presetChanged = previousPreset !== undefined && previousPreset !== ref.presetId;
        this.logAssembled(ref, input.orgId, true, presetChanged);
        return { sessionId: resumable.sessionId, resumed: true, agentId: ref.agentId, presetId: ref.presetId };
      }
    }

    // ③ 新开：走既有内部会话端点。预设写进 metadata.agentPreset（顶层 agentPreset 在内部会话口不生效）。
    const body: OpenSessionBody = {
      userId: input.principal,
      principalType: 'agent',
      principalId: input.principal,
      executorId: input.principal,
      metadata: { orgId: input.orgId, triggerEventId: input.triggerEventId, butler: true, agentPreset: ref.presetId },
    };

    let response: Response;
    try {
      response = await fetchWithTimeout(
        this.fetcher,
        joinUrl(this.platformUrl, '/internal/sessions'),
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'x-internal-token': this.internalToken,
          },
          body: JSON.stringify(body),
        },
        this.timeoutMs,
      );
    } catch (error) {
      throw new ButlerSessionAdapterError(
        BUTLER_SESSION_ERROR_UNAVAILABLE,
        `管家会话新开网络/超时错误：${sanitizeFetchError(error)}`,
      );
    }

    if (!response.ok) {
      throw new ButlerSessionAdapterError(
        mapHttpStatus(response.status),
        `管家会话新开返回 HTTP ${String(response.status)}`,
        response.status,
      );
    }

    let payload: OpenSessionResponse;
    try {
      payload = (await response.json()) as OpenSessionResponse;
    } catch (error) {
      throw new ButlerSessionAdapterError(
        BUTLER_SESSION_ERROR_UNAVAILABLE,
        `管家会话新开响应非 JSON：${sanitizeFetchError(error)}`,
      );
    }
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    if (sessionId === '') {
      throw new ButlerSessionAdapterError(
        BUTLER_SESSION_ERROR_UNAVAILABLE,
        '管家会话新开响应缺少 sessionId',
      );
    }
    this.logAssembled(ref, input.orgId, false, false);
    return { sessionId, resumed: false, agentId: ref.agentId, presetId: ref.presetId };
  }

  /** 装配日志：新开与续接都打；续接带 resumed=true，预设变化再带 presetChanged=true。 */
  private logAssembled(ref: ButlerAgentRef, orgId: string, resumed: boolean, presetChanged: boolean): void {
    const flags: string[] = [];
    if (resumed) flags.push('resumed=true');
    if (presetChanged) flags.push('presetChanged=true');
    const suffix = flags.length === 0 ? '' : ` ${flags.join(' ')}`;
    this.logger.info?.(`[butler] 会话装配 agent=${ref.agentId} preset=${ref.presetId} org=${orgId}${suffix}`);
  }

  /**
   * 把 prompt 当 user 轮跑一轮，返回这一轮模型的正文。
   *
   * **只能是 user**：`/internal/sessions/:id/turns` 是「跑一轮」，平台→桥由 `composeInput()` 取最后一条
   * user 消息拼 `turn.input`；只有 assistant 消息时 input 为空、桥回 400 `MISSING_INPUT`（构建 #16 真机实证）。
   * 所以端口不再收 `role`；assistant 轮次由引擎在这一轮里自己落库，外面不用补、也补不进去（B30-I49）。
   */
  async appendTurn(input: {
    sessionId: string;
    orgId: string;
    principal: string;
    content: string;
    triggerEventId: string;
  }): Promise<{ replyText: string }> {
    const body = {
      messages: [{ role: 'user', content: input.content }],
      metadata: {
        orgId: input.orgId,
        principal: input.principal,
        triggerEventId: input.triggerEventId,
        butler: true,
      },
    };

    let response: Response;
    try {
      response = await fetchWithTimeout(
        this.fetcher,
        joinUrl(this.platformUrl, `/internal/sessions/${encodeURIComponent(input.sessionId)}/turns`),
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'x-internal-token': this.internalToken,
          },
          body: JSON.stringify(body),
        },
        this.timeoutMs,
      );
    } catch (error) {
      throw new ButlerSessionAdapterError(
        BUTLER_SESSION_ERROR_UNAVAILABLE,
        `管家会话写回网络/超时错误：${sanitizeFetchError(error)}`,
      );
    }

    if (!response.ok) {
      throw new ButlerSessionAdapterError(
        mapHttpStatus(response.status),
        `管家会话写回返回 HTTP ${String(response.status)}`,
        response.status,
      );
    }

    // NDJSON：每行一个 EngineEvent；流内 error 事件必须判出，不能当成正常收尾。
    // B30-I49：正文从 `stream.done.text` 取；整轮没有 stream.done 说明链路没收口，判失败不猜正文。
    const text = await response.text();
    let replyText: string | null = null;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(trimmed) as Record<string, unknown>;
      } catch (error) {
        throw new ButlerSessionAdapterError(
          BUTLER_SESSION_ERROR_UNAVAILABLE,
          `管家会话写回响应非 NDJSON：${sanitizeFetchError(error)}`,
        );
      }
      if (event.type === 'error') {
        const upstreamCode = typeof event.code === 'string' ? event.code : 'UNKNOWN';
        const message = typeof event.message === 'string' ? event.message : '引擎流内错误';
        throw new ButlerSessionAdapterError(
          BUTLER_SESSION_ERROR_TURN_FAILED,
          `管家会话写回失败（上游 ${upstreamCode}）：${message}`,
        );
      }
      if (event.type === 'stream.done') {
        replyText = typeof event.text === 'string' ? event.text : '';
      }
    }

    if (replyText === null) {
      throw new ButlerSessionAdapterError(
        BUTLER_SESSION_ERROR_TURN_FAILED,
        '管家会话一轮结束但未见 stream.done（链路未收口，不猜正文）',
      );
    }
    // 空正文交给 runner 判 `WAKE_EMPTY_REPLY`：端口不吞、不造默认值。
    return { replyText };
  }
}
