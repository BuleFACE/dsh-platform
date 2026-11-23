/**
 * 极简 JSON POST 帮助函数：fetch 与超时可注入，单测传 stub，不连外网。
 */

export interface HttpPostOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  apiKey?: string;
}

export async function jsonPost<TResponse>(
  url: string,
  body: Record<string, unknown>,
  options: HttpPostOptions = {},
): Promise<TResponse> {
  const doFetch = options.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 5000);
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
    const response = await doFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} calling ${url}`);
    }
    return (await response.json()) as TResponse;
  } finally {
    clearTimeout(timer);
  }
}
