/**
 * B33-I11-r2 · engine-bridge 内部端点 HTTP 客户端（纯 HTTP，无新依赖，`node:fetch`）。
 *
 * 接线口径（契约 §1 / 真机 legacy 端点）：
 * - `turn`  → `POST   {AGENTD_ENGINE_BASEURL}/internal/sessions/{sid}/turns`，
 *   响应为 NDJSON 流（每行一个 EngineEvent）；请求体为命令信封的 `payload` 原样透传，
 *   **不自行补造 `payload.dsh`**。
 * - `close` / `cancel` → `DELETE {AGENTD_ENGINE_BASEURL}/internal/sessions/{id}`，
 *   `reason` 有则带上（query）。
 *
 * 鉴权：legacy 内部端点只认 `X-Internal-Token` 头（**不是** `Authorization: Bearer`）；
 * 令牌从环境变量注入，不在日志回显、不写死。令牌缺失由启动装配层 fail-closed 报错。
 *
 * 边界：本客户端只做 HTTP 收发与错误分类，不读会话事件流之外的状态、不补造序号。
 */

/** 桥调用分类错误：`status=0` 表示网络层错误（无 HTTP 响应）；`retryable` 对齐 NAK 重投语义。 */
export class BridgeUpstreamError extends Error {
  constructor(
    readonly status: number,
    readonly bridgeCode: string | null,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'BridgeUpstreamError';
  }
}

export interface EngineBridgeClientConfig {
  /** 桥基址，如 `http://engine-bridge:8100`。 */
  baseUrl: string;
  /** 内部令牌（`X-Internal-Token`）；缺失由装配层启动即报错，客户端内不回显。 */
  internalToken: string;
  /** 单次桥调用兜底超时（ms）；信封 `deadlineMs` 由处理器层再包一层。 */
  timeoutMs: number;
  /** 测试注入 fetch 实现；生产用全局 `fetch`。 */
  fetchImpl?: typeof fetch;
}

/** turn 流读取结果：最后一条事件（空流为 `null`），供处理器层判断终态。 */
export interface BridgeTurnResult {
  lastEvent: unknown;
}

/** NDJSON 一行解析出的事件最小面（只取 type / code 做停流与错误透出）。 */
interface BridgeEventLike {
  type?: string;
  code?: string;
  message?: string;
  retryable?: boolean;
}

/** 从桥错误响应体里尽量提取错误码；取不到返回 `null`，不猜。 */
function pickBridgeCode(body: unknown): string | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const nested = record.error;
  if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) {
    const code = (nested as Record<string, unknown>).code;
    if (typeof code === 'string' && code !== '') return code;
  }
  if (typeof record.code === 'string' && record.code !== '') return record.code;
  return null;
}

export class EngineBridgeClient {
  private readonly fetch: typeof fetch;

  constructor(private readonly config: EngineBridgeClientConfig) {
    const baseUrl = config.baseUrl.trim();
    if (baseUrl === '') {
      throw new Error('AGENTD_ENGINE_BASEURL 未配置（fail-closed）');
    }
    if (config.internalToken === '') {
      throw new Error('AGENTD_INTERNAL_TOKEN 未配置（fail-closed）');
    }
    this.fetch = config.fetchImpl ?? fetch;
  }

  /** `POST /internal/sessions/{sid}/turns`：逐行读 NDJSON，到 `stream.done` / 错误事件即结束。 */
  async turn(sessionId: string, payload: Record<string, unknown> | undefined): Promise<BridgeTurnResult> {
    const url = `${this.config.baseUrl.replace(/\/+$/, '')}/internal/sessions/${encodeURIComponent(sessionId)}/turns`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await this.fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/x-ndjson',
          'x-internal-token': this.config.internalToken,
        },
        body: JSON.stringify(payload ?? {}),
        signal: controller.signal,
      });
      await this.raiseIfNotOk(response);
      return await this.readNdjson(response);
    } catch (error) {
      throw this.normalizeError(error, 'turn');
    } finally {
      clearTimeout(timer);
    }
  }

  /** `DELETE /internal/sessions/{id}`：close / cancel 复用同一端点，`reason` 有则带上。 */
  async close(sessionId: string, reason?: string): Promise<void> {
    const base = `${this.config.baseUrl.replace(/\/+$/, '')}/internal/sessions/${encodeURIComponent(sessionId)}`;
    const url = reason !== undefined && reason !== '' ? `${base}?reason=${encodeURIComponent(reason)}` : base;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await this.fetch(url, {
        method: 'DELETE',
        headers: { 'x-internal-token': this.config.internalToken },
        signal: controller.signal,
      });
      await this.raiseIfNotOk(response);
    } catch (error) {
      throw this.normalizeError(error, 'close');
    } finally {
      clearTimeout(timer);
    }
  }

  /** 非 2xx 响应按 4xx（不可重试）/ 5xx（可重试）分类；错误码尽量透出桥侧值。 */
  private async raiseIfNotOk(response: Response): Promise<void> {
    if (response.ok) return;
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const bridgeCode = pickBridgeCode(body);
    const retryable = response.status >= 500;
    throw new BridgeUpstreamError(
      response.status,
      bridgeCode,
      `bridge 响应 ${response.status}`,
      retryable,
    );
  }

  /** 逐行消费 NDJSON；到终态事件（`stream.done` / `error`）即停，不无限挂住。 */
  private async readNdjson(response: Response): Promise<BridgeTurnResult> {
    if (response.body === null) return { lastEvent: null };
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let lastEvent: unknown = null;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let newlineIndex = buffer.indexOf('\n');
        while (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          newlineIndex = buffer.indexOf('\n');
          if (line === '') continue;
          let event: BridgeEventLike;
          try {
            event = JSON.parse(line) as BridgeEventLike;
          } catch {
            // 脏行不阻断流：留待下一行；终态判定以合法事件为准。
            continue;
          }
          lastEvent = event;
          if (event.type === 'stream.done' || event.type === 'error') {
            return { lastEvent };
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
    return { lastEvent };
  }

  /** 网络层错误 / 超时归一为可重试失败；`BridgeUpstreamError` 原样上抛。 */
  private normalizeError(error: unknown, op: string): BridgeUpstreamError {
    if (error instanceof BridgeUpstreamError) return error;
    const aborted = error instanceof Error && error.name === 'AbortError';
    const message = aborted
      ? `bridge ${op} 超时（${this.config.timeoutMs}ms 兜底）`
      : error instanceof Error
        ? error.message
        : String(error);
    // 无 HTTP 响应的网络错误（含兜底超时）按可重试失败，交 NAK 重投语义。
    return new BridgeUpstreamError(0, null, message, true);
  }
}
