/**
 * B30-I28a · butler 出站 HTTP 小工具（session / facade 两个 adapter 共用）。
 *
 * 只收口三件重复的事：可注入 fetcher、AbortController 超时、URL 拼接与错误文案归一。
 * 不封装鉴权语义——两个端口的令牌口径不同（内部令牌 vs 平台服务令牌），各自在 adapter 里带。
 */

/** 可注入 fetcher（单测用桩；缺省全局 fetch）。形状对齐 Node 22 / 浏览器全局 fetch。 */
export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<Response>;

/** 去尾斜杠后拼路径：`joinUrl('http://a:3100/', '/v1/chat/completions')` → `http://a:3100/v1/...`。 */
export function joinUrl(base: string, path: string): string {
  const trimmed = base.replace(/\/+$/, '');
  const prefix = path.startsWith('/') ? path : `/${path}`;
  return `${trimmed}${prefix}`;
}

/** 超时 / 中断 / 网络错的文案归一；不丢原始错误类型（调用方按需要再判 AbortError）。 */
export function sanitizeFetchError(error: unknown): string {
  if (error instanceof DOMException && error.name === 'AbortError') return '请求超时或被中断';
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * 带超时的 fetch：到点 abort。AbortError 原样抛给调用方映射错误码；
 * `timer` 在 finally 里清，不留给事件循环挂句柄。
 */
export async function fetchWithTimeout(
  fetcher: FetchLike,
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetcher(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
