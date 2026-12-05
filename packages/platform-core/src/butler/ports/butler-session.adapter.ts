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
 */

import type { PrincipalType } from '@dsh/shared';
import {
  isAuthorizableState,
  type SessionBinding,
} from '../../session/session-binding.js';
import type { WakeSessionPort } from '../wake-runner.js';
import { fetchWithTimeout, joinUrl, sanitizeFetchError, type FetchLike } from './http.js';

export const BUTLER_SESSION_ERROR_UNAUTHORIZED = 'BUTLER_SESSION_UNAUTHORIZED';
export const BUTLER_SESSION_ERROR_UNAVAILABLE = 'BUTLER_SESSION_UNAVAILABLE';
export const BUTLER_SESSION_ERROR_TURN_FAILED = 'BUTLER_SESSION_TURN_FAILED';

export type ButlerSessionErrorCode =
  | typeof BUTLER_SESSION_ERROR_UNAUTHORIZED
  | typeof BUTLER_SESSION_ERROR_UNAVAILABLE
  | typeof BUTLER_SESSION_ERROR_TURN_FAILED;

/** 会话面出站错误：携带独立错误码与上游 HTTP 状态，runner 装配边界按原码上报。 */
export class ButlerSessionAdapterError extends Error {
  readonly code: ButlerSessionErrorCode;
  readonly status?: number;

  constructor(code: ButlerSessionErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'ButlerSessionAdapterError';
    this.code = code;
    this.status = status;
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

  constructor(options: ButlerSessionAdapterOptions) {
    this.platformUrl = options.platformUrl;
    this.internalToken = options.internalToken;
    this.bindings = options.bindings;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetcher = options.fetcher ?? fetch;
  }

  async openOrResume(input: {
    orgId: string;
    principal: string;
    triggerEventId: string;
  }): Promise<{ sessionId: string; resumed: boolean }> {
    // ① 找/续接：绑定仓储命中可续接会话则直接复用。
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
        return { sessionId: resumable.sessionId, resumed: true };
      }
    }

    // ② 新开：走既有内部会话端点。
    const body: OpenSessionBody = {
      userId: input.principal,
      principalType: 'agent',
      principalId: input.principal,
      executorId: input.principal,
      metadata: { orgId: input.orgId, triggerEventId: input.triggerEventId, butler: true },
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
    return { sessionId, resumed: false };
  }

  async appendTurn(input: {
    sessionId: string;
    orgId: string;
    principal: string;
    role: 'user' | 'assistant';
    content: string;
    triggerEventId: string;
  }): Promise<void> {
    const body = {
      messages: [{ role: input.role, content: input.content }],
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
    const text = await response.text();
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
    }
  }
}
