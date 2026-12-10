/**
 * B33-I11-r2 · engine-bridge 内部端点 HTTP 客户端（纯 HTTP，无新依赖，`node:fetch`）。
 *
 * 接线口径（契约 §1 / v2 §五 cancel 特判 / 真机 legacy 端点）：
 * - `turn`   → `POST   {BASE}/v1/sessions/{sid}/turns`，
 *   响应为 NDJSON 流（每行一个 EngineEvent）；请求体为命令信封的 `payload` 原样透传，
 *   **不自行补造 `payload.dsh`**。
 * - `close`  → `DELETE {BASE}/v1/sessions/{id}`，`reason` 有则带上（query）。
 * - `cancel` → `POST   {BASE}/v1/sessions/{sid}/cancel`，中断在跑 turn、不关会话；
 *   不复用 DELETE（v2 §五 cancel 特判）。
 * - `resume` → `POST   {BASE}/v1/sessions`，请求体 `{ sessionId, resume: true }`；
 *   信封 `payload.presetId` 为非空字符串时**原样透传**为桥体 `agentPreset`（契约 C5：
 *   预设只在 resume 生效；映射＝字段透传，不自造 presetId→profile 映射表、不硬编码 profile 名）。
 *   本地先按与桥同源的白名单正则 fail-fast 校验，明显非法 id 不发桥；桥侧解析通道
 *   （direct preset / platform agent）仍由桥负责。桥侧把装载结果回带在 200 响应体，
 *   未装载成功（`mounted !== true`）由消费侧解析收口为显式失败，不静默降级。
 *   桥侧 `parseResumeFlag` 只收布尔或 `"true"/"false"`。
 *
 * 组织归属：调用方传入主题 orgId 时透传 `X-Org-Id` 头（桥侧 L07 校验用）；缺省不带头。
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

/** 从桥错误响应体里尽量提取错误 message；取不到返回 `null`，不猜。 */
function pickBridgeMessage(body: unknown): string | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const nested = record.error;
  if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) {
    const message = (nested as Record<string, unknown>).message;
    if (typeof message === 'string' && message !== '') return message;
  }
  if (typeof record.message === 'string' && record.message !== '') return record.message;
  return null;
}

/**
 * 预设 id 白名单正则：与桥 `engine-bridge/src/preset.ts` 的 `PRESET_ID_RE` **同源同形、逐字对齐**
 * （桥侧正则是唯一真相，此处仅做 fail-fast 前置校验，不复制第二份语义、不替代桥侧校验）。
 */
const PRESET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** 取信封 `payload.presetId`；缺省 / 空串 / 非字符串一律返回 `undefined`（不视为携带预设）。 */
function presetIdOf(payload: Record<string, unknown> | undefined): string | undefined {
  if (payload === undefined) return undefined;
  const raw = payload.presetId;
  return typeof raw === 'string' && raw !== '' ? raw : undefined;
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

  /** 鉴权 + 组织归属头；`orgId` 缺省不发 `X-Org-Id`。 */
  private bridgeHeaders(orgId?: string): Record<string, string> {
    const headers: Record<string, string> = { 'x-internal-token': this.config.internalToken };
    if (orgId !== undefined && orgId !== '') headers['x-org-id'] = orgId;
    return headers;
  }

  /** `POST /v1/sessions/{sid}/turns`：逐行读 NDJSON，到 `stream.done` / 错误事件即结束。 */
  async turn(
    sessionId: string,
    payload: Record<string, unknown> | undefined,
    orgId?: string,
  ): Promise<BridgeTurnResult> {
    const url = `${this.config.baseUrl.replace(/\/+$/, '')}/v1/sessions/${encodeURIComponent(sessionId)}/turns`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await this.fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/x-ndjson',
          ...this.bridgeHeaders(orgId),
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

  /** `DELETE /v1/sessions/{id}`：close 端点，`reason` 有则带上 query。 */
  async close(sessionId: string, reason?: string, orgId?: string): Promise<void> {
    const base = `${this.config.baseUrl.replace(/\/+$/, '')}/v1/sessions/${encodeURIComponent(sessionId)}`;
    const url = reason !== undefined && reason !== '' ? `${base}?reason=${encodeURIComponent(reason)}` : base;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await this.fetch(url, {
        method: 'DELETE',
        headers: this.bridgeHeaders(orgId),
        signal: controller.signal,
      });
      await this.raiseIfNotOk(response);
    } catch (error) {
      throw this.normalizeError(error, 'close');
    } finally {
      clearTimeout(timer);
    }
  }

  /** `POST /v1/sessions/{sid}/cancel`：中断在跑 turn、不关会话；不复用 DELETE（v2 §五）。 */
  async cancel(sessionId: string, orgId?: string): Promise<void> {
    const url = `${this.config.baseUrl.replace(/\/+$/, '')}/v1/sessions/${encodeURIComponent(sessionId)}/cancel`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await this.fetch(url, {
        method: 'POST',
        headers: this.bridgeHeaders(orgId),
        signal: controller.signal,
      });
      await this.raiseIfNotOk(response);
    } catch (error) {
      throw this.normalizeError(error, 'cancel');
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * `POST /v1/sessions`：续接既有会话，体 `{ sessionId, resume: true }`；
   * `payload.presetId` 非空字符串时透传为 `agentPreset`（契约 C5，映射＝字段透传）。
   * 本地白名单正则 fail-fast：非法字符集的 id 不发桥，直接抛不可重试失败。
   */
  async resume(
    sessionId: string,
    payload: Record<string, unknown> | undefined,
    orgId?: string,
  ): Promise<BridgeTurnResult> {
    const presetId = presetIdOf(payload);
    if (presetId !== undefined && !PRESET_ID_RE.test(presetId)) {
      // 不调桥：明显非法 id 显式报错（码对齐桥侧 INVALID_PRESET_ID，由处理器归一 UNKNOWN_PRESET）。
      throw new BridgeUpstreamError(
        400,
        'INVALID_PRESET_ID',
        `presetId 含非法字符（本地同源 PRESET_ID_RE 校验，未发桥）: ${presetId}`,
        false,
      );
    }
    const url = `${this.config.baseUrl.replace(/\/+$/, '')}/v1/sessions`;
    const body: Record<string, unknown> = { sessionId, resume: true };
    if (presetId !== undefined) body.agentPreset = presetId;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await this.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...this.bridgeHeaders(orgId) },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      await this.raiseIfNotOk(response);
      // 桥把预设装载结果回带在 200 响应体（既有设计，非非 2xx）：本次请求确实带了预设、
      // 而装载结果未成功（`mounted !== true`）时，按契约 C5 由消费侧显式收口，不静默降级为无预设。
      if (presetId !== undefined) {
        const outcome = await this.readPresetOutcome(response);
        if (outcome !== undefined && outcome.mounted !== true && outcome.status !== 'skipped') {
          throw new BridgeUpstreamError(
            400,
            'UNKNOWN_PRESET',
            `预设未装载 (${outcome.status ?? '?'}): ${outcome.detail ?? '未提供 detail'}`,
            false,
          );
        }
      }
      // 续接端点返回 JSON（非 NDJSON）；仅需状态码与错误分类，不解析事件体。
      return { lastEvent: null };
    } catch (error) {
      throw this.normalizeError(error, 'resume');
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 解析 resume 200 响应体里桥回带的预设装载结果（`agentPreset` 装载 outcome）。
   * 响应体拿不到 / 非对象 / 无 `agentPreset` 字段（预设通道 dormant 的现网口径）→ 返回 `undefined`，
   * 不因此报错；`skipped` 为平台 id（`ps_…`/`agt_…`）在桥侧的有意跳过，非未知预设，交回上层不报错。
   */
  private async readPresetOutcome(
    response: Response,
  ): Promise<{ mounted: boolean; status?: string; detail?: string } | undefined> {
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return undefined;
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
    const outcome = (body as Record<string, unknown>).agentPreset;
    if (outcome === null || typeof outcome !== 'object' || Array.isArray(outcome)) return undefined;
    const record = outcome as Record<string, unknown>;
    return {
      mounted: record.mounted === true,
      status: typeof record.status === 'string' ? record.status : undefined,
      detail: typeof record.detail === 'string' ? record.detail : undefined,
    };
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
    const bridgeMessage = pickBridgeMessage(body);
    const retryable = response.status >= 500;
    const message =
      bridgeMessage !== null
        ? `bridge ${response.status} (${bridgeCode ?? '?'}): ${bridgeMessage}`
        : `bridge 响应 ${response.status}`;
    throw new BridgeUpstreamError(response.status, bridgeCode, message, retryable);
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
