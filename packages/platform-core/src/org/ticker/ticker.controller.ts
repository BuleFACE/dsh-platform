/**
 * B29-I37 · 手动触发端点 `POST /v1/ticker/fire`（契约 §3.2-B5）。
 *
 * 定位：15s 循环在演示里等不起（排程真的定在 09:00 就得等到 09:00），所以给一个「现在就扫一轮」的口子。
 * 契约 B5 把形状钉死了：`{ orgId, scheduleId|null, at|null } → { fired, events:[{eventId, scheduleId, fireAt}] }`。
 *
 * 四条硬口径：
 *   1. **手动触发不多产生任何副作用**。它跑的就是定时循环那一轮（同一个 `TickerScheduler.runOnce`），
 *      所以「点了 fire，别的组织的排程也被触发了」不是越权，而是「这些到期项本来 15s 后也会被扫到」。
 *      正因为如此，`orgId` / `scheduleId` 只用来**缩小响应**（告诉调用方「你点的那条结果在这」），
 *      不用来缩小扫描——扫描是 `system:ticker` 全库一轮，这是设计（I36）。
 *   2. **重复点两次不会重复发事件**：第一次 `markFired` 把排程推走（一次性 → `fired`，重复 → `fireAt` 前移），
 *      第二次扫不到它，`fired=0`；即便扫到了，幂等键 `tick:<scheduleId>:<fireAt>` 也拦在 I33。
 *   3. **`at` 是「拨钟」不是「改系统时间」**：只影响「谁算到期」与重复排程推进到哪，
 *      幂等键右半边始终是库里那条排程自己的 `fireAt`（契约 §7.3）。上限 30 天（防手误填 `2126`）。
 *   4. **鉴权是端口，不是常量**。契约 §2.1 要求 `/v1/*` 走平台令牌（HS256 + `scope`），但令牌校验本身
 *      是 I14/I15 的活（还没落地）。所以本条**只定义 `TickerAuthPort`**，并给一个 fail-closed 的
 *      静态服务令牌实现供 dsh23 演示（`DSH_TICKER_TOKEN`）；I46 装配时换成平台令牌校验器即可，端点逻辑不动。
 *      未配置令牌 → 一律 401（fail-closed），参考 I40 的 `/mcp` 口径。
 *
 * 与 Nest 的关系：与 I40 的 `McpController` 同款——核心是**框架无关**的 `handleHttp()`（纯入参 → 纯出参），
 * 另外给一个 `http.createServer` 薄壳，便于在 esbuild 冒烟里直接驱动（Nest 起不来）。
 */

import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TickerRoundResult, TickerScheduler } from './ticker.scheduler.js';
import { TICKER_MAX_ASOF_AHEAD_MS } from './ticker.scheduler.js';

/** 端点路径（I46 装配与演示脚本共用）。 */
export const TICKER_FIRE_PATH = '/v1/ticker/fire';
/** 静态服务令牌头（`Authorization: Bearer` 优先）。 */
export const TICKER_TOKEN_HEADER = 'x-dsh-ticker-token';
/** body 上限：三个字段，8KB 已经离谱地宽松。 */
export const TICKER_MAX_BODY_BYTES = 8 * 1024;

/* ───────────────────────────── 鉴权端口 ───────────────────────────── */

export type TickerAuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 403; code: 'UNAUTHORIZED' | 'TOKEN_SCOPE_MISMATCH'; message: string };

/** 鉴权端口：I46 换平台令牌校验器时只换实现。 */
export interface TickerAuthPort {
  authorize(headers: Record<string, string | undefined>): TickerAuthResult;
}

function constantTimeEqual(provided: string, expected: string): boolean {
  if (/\s/.test(provided)) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function headerValue(headers: Record<string, string | undefined>, name: string): string | undefined {
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function bearerOf(headers: Record<string, string | undefined>): string | undefined {
  const auth = headerValue(headers, 'authorization');
  if (auth !== undefined && auth.trim() !== '') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    return match === null ? undefined : (match[1] ?? '').trim();
  }
  const direct = headerValue(headers, TICKER_TOKEN_HEADER);
  return direct !== undefined && direct.trim() !== '' ? direct.trim() : undefined;
}

/**
 * 静态服务令牌（B29 演示期实现）：`expected` 为空 → 一律 401（fail-closed）。
 * 消息里不带「未配置」这类可枚举信息（契约 §1.3：401 不区分原因）。
 */
export function staticTickerTokenAuth(expected: string | undefined): TickerAuthPort {
  const want = typeof expected === 'string' ? expected.trim() : '';
  return {
    authorize(headers) {
      if (want === '') {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
      }
      const token = bearerOf(headers);
      if (token === undefined || !constantTimeEqual(token, want)) {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
      }
      return { ok: true };
    },
  };
}

/* ───────────────────────────── HTTP 形状 ───────────────────────────── */

export interface TickerHttpRequest {
  method: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

export interface TickerHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface TickerControllerOptions {
  auth: TickerAuthPort;
  scheduler: Pick<TickerScheduler, 'runOnce'> & Partial<Pick<TickerScheduler, 'intervalMs' | 'running' | 'stats'>>;
  maxBodyBytes?: number;
  /** 观测回调（鉴权失败、扫描异常）；自爆不影响响应。 */
  onError?: (error: Error, context: { phase: 'auth' | 'fire' }) => void;
}

/** 契约 §3.2-B5 的响应条目（文本事件补 `kind`/`taskId`/`dueAt`，排程事件字段与契约逐字一致）。 */
export interface TickerFiredEvent {
  eventId: string;
  kind: 'schedule' | 'task';
  scheduleId?: string;
  fireAt?: string;
  taskId?: string;
  dueAt?: string;
  ok: boolean;
  duplicate?: boolean;
  seq?: number;
  reason?: string;
}

export interface TickerFireBody {
  orgId: string;
  scheduleId: string | null;
  at: string | null;
}

function jsonResponse(status: number, payload: unknown): TickerHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  };
}

/** 契约 §1.3 错误信封。 */
function errorResponse(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): TickerHttpResponse {
  return jsonResponse(status, { error: { code, message, ...(details === undefined ? {} : { details }) } });
}

const ORG_ID_FORBIDDEN = /[\s.]/;

/** body 解析与校验（纯函数，方便单测直接打）。 */
export type FireBodyParse =
  | { ok: true; body: TickerFireBody }
  | { ok: false; field: string; message: string };

export function parseFireBody(raw: string): FireBodyParse {
  const trimmed = raw.trim();
  let parsed: unknown = {};
  if (trimmed !== '') {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, field: 'body', message: 'body 不是合法 JSON' };
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, field: 'body', message: 'body 必须是对象' };
  }
  const obj = parsed as Record<string, unknown>;

  const orgId = obj.orgId;
  if (orgId === undefined || orgId === null || orgId === '') {
    return { ok: false, field: 'orgId', message: 'orgId 必填' };
  }
  if (typeof orgId !== 'string') return { ok: false, field: 'orgId', message: 'orgId 必须是字符串' };
  if (ORG_ID_FORBIDDEN.test(orgId)) {
    return { ok: false, field: 'orgId', message: 'orgId 不能含空白或点号（要拼进 NATS subject）' };
  }

  const scheduleId = obj.scheduleId;
  if (scheduleId !== undefined && scheduleId !== null && typeof scheduleId !== 'string') {
    return { ok: false, field: 'scheduleId', message: 'scheduleId 必须是字符串或 null' };
  }
  const schedule = typeof scheduleId === 'string' ? scheduleId.trim() : null;
  if (schedule === '') return { ok: false, field: 'scheduleId', message: 'scheduleId 不能是空串（不指定就传 null）' };

  const at = obj.at;
  if (at !== undefined && at !== null && typeof at !== 'string') {
    return { ok: false, field: 'at', message: 'at 必须是 ISO8601 字符串或 null' };
  }
  let normalizedAt: string | null = null;
  if (typeof at === 'string') {
    const parsedAt = new Date(at);
    if (Number.isNaN(parsedAt.getTime())) {
      return { ok: false, field: 'at', message: 'at 不是合法时刻（要 ISO8601，如 2026-12-04T09:00:00.000Z）' };
    }
    normalizedAt = parsedAt.toISOString();
  }

  return { ok: true, body: { orgId, scheduleId: schedule, at: normalizedAt } };
}

/* ───────────────────────────── 控制器 ───────────────────────────── */

export class TickerController {
  readonly maxBodyBytes: number;

  constructor(private readonly options: TickerControllerOptions) {
    this.maxBodyBytes = options.maxBodyBytes ?? TICKER_MAX_BODY_BYTES;
  }

  /** 只读状态（`/healthz`、管理台用；不含任何凭据）。 */
  status(): { running: boolean; intervalMs?: number; stats?: unknown } {
    return {
      running: this.options.scheduler.running ?? false,
      ...(this.options.scheduler.intervalMs === undefined ? {} : { intervalMs: this.options.scheduler.intervalMs }),
      ...(this.options.scheduler.stats === undefined ? {} : { stats: this.options.scheduler.stats }),
    };
  }

  async handleHttp(request: TickerHttpRequest): Promise<TickerHttpResponse> {
    const method = (request.method ?? 'GET').toUpperCase();
    if (method !== 'POST') {
      // 契约 §5 没有 405 码；GET 这个路径本来就没有路由，按 NOT_FOUND 回（与 Nest 行为一致）
      return errorResponse(404, 'NOT_FOUND', `仅支持 POST ${TICKER_FIRE_PATH}`);
    }

    const auth = this.options.auth.authorize(request.headers);
    if (!auth.ok) {
      this.notify(new Error(`ticker.fire 鉴权失败：${auth.code}`), 'auth');
      return errorResponse(auth.status, auth.code, auth.message);
    }

    const raw = request.body ?? '';
    if (Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes) {
      return errorResponse(400, 'INVALID_ARGUMENT', `body 超过上限 ${this.maxBodyBytes} 字节`, { field: 'body' });
    }

    const parsed = parseFireBody(raw);
    if (!parsed.ok) {
      return errorResponse(400, 'INVALID_ARGUMENT', parsed.message, { field: parsed.field });
    }
    const body = parsed.body;

    let asOf: Date | undefined;
    if (body.at !== null) {
      asOf = new Date(body.at);
      const ahead = asOf.getTime() - Date.now();
      if (ahead > TICKER_MAX_ASOF_AHEAD_MS) {
        return errorResponse(
          400,
          'INVALID_ARGUMENT',
          `at 最多向未来拨 ${TICKER_MAX_ASOF_AHEAD_MS / 86_400_000} 天`,
          { field: 'at' },
        );
      }
    }

    const round = await this.options.scheduler.runOnce('manual', asOf === undefined ? {} : { asOf });
    if (round.error !== undefined) {
      this.notify(new Error(`ticker.fire 扫描失败：${round.error}`), 'fire');
      return errorResponse(503, 'UPSTREAM_UNAVAILABLE', '到期扫描失败，稍后重试');
    }

    return jsonResponse(200, this.scopedBody(round, body));
  }

  /**
   * 按契约摊成 `{fired, events}`：`orgId` 与 `scheduleId` 只收窄**响应**，不改变扫描范围
   * （见文件头口径 1：这一轮本来 15s 后也要跑）。`round` 给运维看全量计数。
   */
  private scopedBody(round: TickerRoundResult, body: TickerFireBody): Record<string, unknown> {
    const scoped = round.events
      .filter((entry) => entry.orgId === body.orgId)
      .filter((entry) => body.scheduleId === null || entry.scheduleId === body.scheduleId)
      .map((entry) => ({
        eventId: entry.eventId,
        kind: entry.kind,
        ...(entry.scheduleId === undefined ? {} : { scheduleId: entry.scheduleId }),
        ...(entry.fireAt === undefined ? {} : { fireAt: entry.fireAt }),
        ...(entry.taskId === undefined ? {} : { taskId: entry.taskId }),
        ...(entry.dueAt === undefined ? {} : { dueAt: entry.dueAt }),
        ok: entry.ok,
        ...(entry.seq === undefined ? {} : { seq: entry.seq }),
        ...(entry.duplicate === undefined ? {} : { duplicate: entry.duplicate }),
        ...(entry.reason === undefined ? {} : { reason: entry.reason }),
      }));

    return {
      fired: scoped.length,
      events: scoped,
      at: round.scannedAt,
      orgId: body.orgId,
      ...(body.scheduleId === null ? {} : { scheduleId: body.scheduleId }),
      round: {
        scanned: round.scanned,
        published: round.published,
        duplicates: round.duplicates,
        failed: round.failed,
        skipped: round.skipped,
        durationMs: round.durationMs,
        ok: round.ok,
      },
    };
  }

  private notify(error: Error, phase: 'auth' | 'fire'): void {
    try {
      this.options.onError?.(error, { phase });
    } catch {
      // 观测自爆不影响响应
    }
  }
}

/* ───────────────────────────── node 薄壳（冒烟/自托管用） ───────────────────────────── */

/** 把控制器挂到裸 `http.Server`；路径匹配由调用方决定（冒烟里它就是唯一路由）。 */
export function createTickerNodeHandler(
  controller: TickerController,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res): void => {
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      size += chunk.length;
      if (size > controller.maxBodyBytes) {
        aborted = true;
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: { code: 'INVALID_ARGUMENT', message: 'body 超过上限' } }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      const headers: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        headers[key] = Array.isArray(value) ? value.join(', ') : value;
      }
      void controller
        .handleHttp({ method: req.method ?? 'GET', headers, body: Buffer.concat(chunks).toString('utf8') })
        .then((response) => {
          res.statusCode = response.status;
          for (const [key, value] of Object.entries(response.headers)) res.setHeader(key, value);
          res.end(response.body);
        })
        .catch(() => {
          res.statusCode = 500;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ error: { code: 'INTERNAL', message: '内部错误' } }));
        });
    });
  };
}
