/**
 * B30-I28a · 模型面端口生产实现（`FacadeChatPort`）。
 *
 * 定位：I44 的 runner 把 prompt 递到平台 facade 的 OpenAI 兼容面（`/v1/chat/completions`，SSE）。
 * 本条负责带服务令牌、攒 SSE 增量、判结果；**令牌的签发口径（`act=service`、`scope` 至少含
 * `session:read`）在 identity 签发侧，本 adapter 只按 Bearer 原样携带，不做签发/验签**。
 *
 * 三条硬口径：
 *   1. **2xx 才算成功**：非 2xx 解析契约 §1.3 错误信封（`{error:{code,message}}`），回 `ok:false`
 *      带状态码与上游错误码；信封缺码时按状态映射兜底，不吞成空回复。
 *   2. **SSE 在适配器里攒段**：`data:` 行解析 chunk，`choices[0].delta.content` 累加；`[DONE]`、
 *      心跳（`: ping`）、注释行跳过；流内坏 JSON 不静默丢行。
 *   3. **传输层失败抛带码错误**：网络/超时/中断 → `BUTLER_FACADE_TRANSPORT_ERROR`；runner 的 catch
 *      会把它归成 `facade-error` 落 wake_log，不在端口层回落假回复。
 */

import type { FacadeChatPort } from '../wake-runner.js';
import { fetchWithTimeout, joinUrl, sanitizeFetchError, type FetchLike } from './http.js';

export const BUTLER_FACADE_ERROR_TRANSPORT = 'BUTLER_FACADE_TRANSPORT_ERROR';
export const BUTLER_FACADE_ERROR_BAD_RESPONSE = 'BUTLER_FACADE_BAD_RESPONSE';

export type ButlerFacadeErrorCode =
  | typeof BUTLER_FACADE_ERROR_TRANSPORT
  | typeof BUTLER_FACADE_ERROR_BAD_RESPONSE;

/** 模型面出站错误：传输/坏响应层抛这个；HTTP 业务失败走 `ok:false` 返回，不抛。 */
export class FacadeChatAdapterError extends Error {
  readonly code: ButlerFacadeErrorCode;

  constructor(code: ButlerFacadeErrorCode, message: string) {
    super(message);
    this.name = 'FacadeChatAdapterError';
    this.code = code;
  }
}

export interface FacadeChatAdapterOptions {
  /** 平台源站（无尾斜杠），如 `http://127.0.0.1:3100`。 */
  platformUrl: string;
  /** 服务令牌（`act=service`，scope ⊇ `session:read`）；`Authorization: Bearer` 携带。 */
  serviceToken: string;
  /** facade 全局前缀，缺省 `/v1`。 */
  basePath?: string;
  /** 出站模型 id；留空则随请求传空串，由 facade/引擎侧兜底。 */
  model?: string;
  /** 单次请求超时（毫秒）。 */
  timeoutMs?: number;
  /** 可注入 fetcher（单测用桩；缺省全局 fetch）。 */
  fetcher?: FetchLike;
}

const DEFAULT_TIMEOUT_MS = 60_000;

interface ErrorEnvelope {
  error?: { code?: string; message?: string };
}

interface ChatChunk {
  choices?: Array<{ delta?: { content?: string } }>;
}

/** 按 HTTP 状态兜底错误码（信封自带 code 时优先用上游码）。 */
function fallbackCode(status: number): string {
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status >= 500) return 'FACADE_UPSTREAM_ERROR';
  return 'FACADE_REQUEST_REJECTED';
}

/** 从 SSE 文本里累加助手正文；`[DONE]` 收尾，心跳/注释跳过。 */
function collectSseContent(text: string): string {
  let content = '';
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith(':')) continue;
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice('data:'.length).trim();
    if (payload === '' || payload === '[DONE]') continue;
    let chunk: ChatChunk;
    try {
      chunk = JSON.parse(payload) as ChatChunk;
    } catch {
      throw new FacadeChatAdapterError(
        BUTLER_FACADE_ERROR_BAD_RESPONSE,
        `facade SSE 帧非 JSON：${payload.slice(0, 80)}`,
      );
    }
    const delta = chunk.choices?.[0]?.delta;
    if (typeof delta?.content === 'string') content += delta.content;
  }
  return content;
}

/**
 * facade 对话 adapter：`POST {platformUrl}{basePath}/chat/completions`，SSE 流式累加正文。
 * 业务失败（非 2xx / 空回复）回 `ok:false`；传输层失败抛 `FacadeChatAdapterError`。
 */
export class FacadeChatAdapter implements FacadeChatPort {
  private readonly platformUrl: string;
  private readonly serviceToken: string;
  private readonly basePath: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetcher: FetchLike;

  constructor(options: FacadeChatAdapterOptions) {
    this.platformUrl = options.platformUrl;
    this.serviceToken = options.serviceToken;
    this.basePath = options.basePath ?? '/v1';
    this.model = options.model ?? '';
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetcher = options.fetcher ?? fetch;
  }

  async chat(input: {
    principal: string;
    sessionId: string;
    orgId: string;
    prompt: string;
    triggerEventId: string;
  }): Promise<{ ok: true; content: string } | { ok: false; status: number; code?: string; message?: string }> {
    const body = {
      model: this.model,
      messages: [{ role: 'user', content: input.prompt }],
      sessionId: input.sessionId,
      user: input.principal,
      stream: true,
    };

    let response: Response;
    try {
      response = await fetchWithTimeout(
        this.fetcher,
        joinUrl(this.platformUrl, `${this.basePath}/chat/completions`),
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.serviceToken}`,
            'content-type': 'application/json; charset=utf-8',
            'x-request-id': input.triggerEventId,
          },
          body: JSON.stringify(body),
        },
        this.timeoutMs,
      );
    } catch (error) {
      throw new FacadeChatAdapterError(
        BUTLER_FACADE_ERROR_TRANSPORT,
        `facade 对话网络/超时错误：${sanitizeFetchError(error)}`,
      );
    }

    if (!response.ok) {
      let envelope: ErrorEnvelope = {};
      try {
        envelope = (await response.json()) as ErrorEnvelope;
      } catch {
        // 非 JSON 错误响应也保留状态码，不假装成成功。
      }
      return {
        ok: false,
        status: response.status,
        code: envelope.error?.code ?? fallbackCode(response.status),
        message: envelope.error?.message ?? `facade 返回 HTTP ${String(response.status)}`,
      };
    }

    const text = await response.text();
    const content = collectSseContent(text);
    if (content === '') {
      return {
        ok: false,
        status: 200,
        code: 'FACADE_EMPTY_REPLY',
        message: 'facade 回复为空',
      };
    }
    return { ok: true, content };
  }
}
