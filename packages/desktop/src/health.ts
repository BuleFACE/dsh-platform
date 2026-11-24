/**
 * platform-core /healthz 探测与就绪判定（纯逻辑可单测）。
 *
 * 就绪口径：服务可达且返回 JSON 顶层 `ok === true`。
 * 注意：空闲态 `engine.ok === false`（detail=未配置 engine.baseUrl）是正常语义——
 * scheduler 解析器模式下只探已分配桥或兜底 baseUrl，不探调度器；
 * 因此 engine.ok 不得作为壳的就绪条件，adapter=dsh-bridge + engine.ok=false 判为空闲正常态。
 */

export interface HealthzResult {
  reachable: boolean;
  status: number | null;
  rawBody: string;
  json: Record<string, unknown> | null;
  error: string | null;
}

/** 就绪判定：可达且顶层 ok===true；engine.ok 不作为条件。 */
export function isCoreReady(result: HealthzResult): boolean {
  return result.reachable && result.json !== null && result.json.ok === true;
}

/** 提取适配器字段（仅用于展示，不参与就绪判定）；缺失返回空串。 */
export function extractAdapter(json: Record<string, unknown> | null): string {
  if (!json) return '';
  const adapter = json.adapter;
  return typeof adapter === 'string' ? adapter : '';
}

function tryParseJson(body: string): Record<string, unknown> | null {
  if (!body.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function probeHealthz(
  coreUrl: string,
  healthPath: string,
  timeoutMs: number,
): Promise<HealthzResult> {
  const url = `${coreUrl}${healthPath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: controller.signal, method: 'GET' });
    const rawBody = await resp.text();
    return {
      reachable: true,
      status: resp.status,
      rawBody,
      json: tryParseJson(rawBody),
      error: resp.ok ? null : `HTTP ${resp.status}`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { reachable: false, status: null, rawBody: '', json: null, error: message };
  } finally {
    clearTimeout(timer);
  }
}
