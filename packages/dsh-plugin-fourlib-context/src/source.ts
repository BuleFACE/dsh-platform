/**
 * 视图取数：一次 HTTP GET 拿「已合并的四库视图」，不在这里做逐层检索。
 *
 * ## 端点契约（本包定义的消费侧契约，见 `README.md`）
 *
 * ```
 * GET <viewUrl>            // 缺省 `${baseUrl}/v1/fourlib/context`
 * Authorization: Bearer <platform token>
 * Accept: application/json
 * ```
 *
 * 响应（字段全部可缺省；缺省视为空块）：
 *
 * ```json
 * {
 *   "memory":    [{ "key": "m-1", "value": "…" }],
 *   "knowledge": [{ "key": "kb-1", "value": "…", "status": "unique|conflict",
 *                   "scopes": ["user","platform"] }],
 *   "rules":     [{ "key": "r-1", "value": "…", "status": "unique", "scopes": [] }],
 *   "params":    [{ "key": "p-1", "value": "…" }],
 *   "conflicts": [{ "key": "kb-1", "scopes": ["user","platform"] }]
 * }
 * ```
 *
 * **为什么是"已合并视图"而不是四库原始的逐层资源**：合并（user → assistant → project →
 * platform、冲突标记）与租户谓词属于 platform-core 的职责；引擎进程里既没有 orgId 也没有
 * userId（H1：身份不进 env / 命令行），逐层读会拼不出 `scopeId`。所以插件只消费
 * 「按令牌主体自解析 scope」的合并结果——平台侧补齐该端点归后续单，本条不改 platform-core。
 *
 * ## 失败语义（判据 3）
 *
 * 超时 / 传输错 / 非 2xx / 形状非法，一律**不抛**：返回 `{ ok: false, reason }`，
 * 由调用方保留上一份快照（或首轮注入空）并落一行降级记录。超时用 `AbortController`
 * + 可注入的 timer（测试塞假 timer 即可验证"卡死的 fetch 会被 abort"）。
 */

import { emptyView, type FourlibConflictEntry, type FourlibMergedEntry, type FourlibScalarEntry, type FourlibView } from './types.js';

/** 取数结果：成功带视图，失败带原因（**不抛**）。 */
export type ViewResult =
  | { ok: true; view: FourlibView }
  | { ok: false; reason: 'timeout' | 'transport_error' | 'http_error' | 'shape_invalid'; detail?: string };

/** 视图来源接缝（测试注入假来源 / 未来换传输只需实现这个接口）。 */
export interface FourlibViewSource {
  load(): Promise<ViewResult>;
}

/** timer 接缝（缺省 `node:timers`；测试注入假 timer）。 */
export interface Timers {
  setTimeout: (handler: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface HttpViewSourceOptions {
  /** 视图端点完整 URL。 */
  viewUrl: string;
  /** 平台令牌（从 env 名解析后的值；不落日志）。 */
  token?: string;
  /** 超时（毫秒，缺省 800；超时即 abort，本轮不注入）。 */
  timeoutMs?: number;
  /** fetch 接缝（缺省全局 `fetch`；测试注入假 fetch）。 */
  fetchImpl?: typeof fetch;
  /** timer 接缝。 */
  timers?: Timers;
}

const DEFAULT_TIMEOUT_MS = 800;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function scopesOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item !== '') out.push(item);
    else if (isObject(item)) {
      const scope = str(item.scope);
      if (scope !== '') out.push(scope);
    }
  }
  return out;
}

/** `value` 既允许扁平（`{key,value}`）也允许平台原形（`{key, active:{value}}`）。 */
function valueOf(row: Record<string, unknown>): string {
  const flat = str(row.value);
  if (flat !== '') return flat;
  const active = row.active;
  return isObject(active) ? str(active.value) : '';
}

function scalarsOf(raw: unknown): FourlibScalarEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: FourlibScalarEntry[] = [];
  for (const row of raw) {
    if (!isObject(row)) continue;
    const key = str(row.key);
    if (key === '') continue;
    out.push({ key, value: valueOf(row) });
  }
  return out;
}

function mergedOf(raw: unknown): FourlibMergedEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: FourlibMergedEntry[] = [];
  for (const row of raw) {
    if (!isObject(row)) continue;
    const key = str(row.key);
    if (key === '') continue;
    const status = row.status === 'conflict' ? 'conflict' : 'unique';
    out.push({ key, value: valueOf(row), status, scopes: scopesOf(row.scopes ?? row.layers) });
  }
  return out;
}

function conflictsOf(raw: unknown): FourlibConflictEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: FourlibConflictEntry[] = [];
  for (const row of raw) {
    if (!isObject(row)) continue;
    const key = str(row.key);
    if (key === '') continue;
    out.push({ key, scopes: scopesOf(row.scopes ?? row.layers) });
  }
  return out;
}

/** 已知块名（全缺 = 形状非法：多半是打到了别的端点，别静默当空视图）。 */
const VIEW_KEYS = ['memory', 'knowledge', 'rules', 'params', 'conflicts'] as const;

/**
 * 宽松解析：认识的行进视图，不认识的行丢弃；一个已知块都没有 ⇒ 判 `shape_invalid`。
 * 空对象 `{}` 是合法的"无上下文"（平台侧回空视图时不至于每轮都记降级）。
 */
export function parseView(body: unknown): ViewResult {
  if (!isObject(body)) return { ok: false, reason: 'shape_invalid', detail: 'not_object' };
  const keys = Object.keys(body);
  // `{}` = 平台侧"本轮无上下文"（空视图仍是合法响应，不该每轮记一次降级）。
  if (keys.length === 0) return { ok: true, view: emptyView() };
  const hasKnownKey = VIEW_KEYS.some((key) => Object.prototype.hasOwnProperty.call(body, key));
  if (!hasKnownKey) {
    // 有内容但一个块名都不认识：多半打到了别的端点 / 被网关改写，不能当空视图混过去。
    return { ok: false, reason: 'shape_invalid', detail: 'no_known_block' };
  }
  return {
    ok: true,
    view: {
      memory: scalarsOf(body.memory),
      knowledge: mergedOf(body.knowledge),
      rules: mergedOf(body.rules),
      params: scalarsOf(body.params),
      conflicts: conflictsOf(body.conflicts),
    },
  };
}

/** 造一个 HTTP 视图来源。`load()` 永不抛。 */
export function createHttpViewSource(options: HttpViewSourceOptions): FourlibViewSource {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timers: Timers = options.timers ?? {
    setTimeout: (handler, ms) => setTimeout(handler, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };

  return {
    async load(): Promise<ViewResult> {
      if (typeof fetchImpl !== 'function') {
        return { ok: false, reason: 'transport_error', detail: 'fetch_unavailable' };
      }

      const controller = new AbortController();
      let timedOut = false;
      const handle = timers.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);

      try {
        const headers: Record<string, string> = { accept: 'application/json' };
        if (options.token !== undefined && options.token !== '') headers.authorization = `Bearer ${options.token}`;

        const response = await fetchImpl(options.viewUrl, { method: 'GET', headers, signal: controller.signal });
        if (!response.ok) {
          return { ok: false, reason: 'http_error', detail: String(response.status) };
        }
        const body: unknown = await response.json();
        return parseView(body);
      } catch (error) {
        if (timedOut) return { ok: false, reason: 'timeout', detail: `${timeoutMs}ms` };
        const name = error instanceof Error ? error.name : 'UNKNOWN';
        return { ok: false, reason: 'transport_error', detail: name };
      } finally {
        timers.clearTimeout(handle);
      }
    },
  };
}

/** 一个恒为空视图的来源（未配置端点时用：既不取数也不报错）。 */
export function createEmptyViewSource(): FourlibViewSource {
  return {
    async load(): Promise<ViewResult> {
      return { ok: true, view: emptyView() };
    },
  };
}
