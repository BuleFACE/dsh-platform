/**
 * B29-I32 · `POST /v1/events` 组织事件注入端点（演示用）。
 *
 * 定位：演示时要能"人工制造一条组织事件"看它走完 流 → 消费 → 唤醒 → 记账。除了 ticker（I36/I37）
 * 与唤醒（I44）自己产生的事件，这条是**唯一**的对人入口。因此它只做三件事：鉴权、把缺省字段补齐、
 * 交给 I31 的发布器——**不自己拼 subject、不自己写流、不自己做去重**（那三件的唯一权威都在别处）。
 *
 * 四条硬口径：
 *   1. **主体由令牌决定，body 不得冒充**：`principal` 缺省取令牌主体；body 里给了但 `(type,id)` 与令牌
 *      不一致 → 403 `FORBIDDEN_POLICY`。`org_id` 缺省取令牌绑定组织，跨组织 → 403 `ORG_MISMATCH`。
 *      理由：注入端点是"代表自己发事件"，允许冒充等于给了一条伪造审计来源的路。
 *   2. **信封形状归 D-3**：校验一律用 `@dsh/shared` 的 `validateOrgEvent`（`<domain>.<name>` 两段、
 *      domain 闭集 `business/org/task`、ULID、ISO8601、`org_id` 不许点号/空白）。本文件**不复述**这些规则，
 *      只把 reason 码透出去（`details.reason`），免得两处规则漂移。
 *   3. **`event_id` 幂等**：缺省由服务端生成 ULID；调用方自带 `event_id` 时原样使用——同 id 重发在
 *      JetStream 侧被 `Nats-Msg-Id = event_id` 折掉（I31 口径），本端点把 `duplicate: true` 如实回成 **200**，
 *      新事件回 **201**。所以"重试同一个 event_id"永远安全。
 *   4. **鉴权按 8 词定稿**：要 `event:write`。agent 主体不给（agent 发事件应走它自己的会话/工具面，
 *      不该直连注入端点）→ 403 `FORBIDDEN_POLICY`。
 *
 * 与 Nest 的关系：与 I21/I23/I25/I16/I40 同款——核心是框架无关的 `handleHttp()`，另配 `createServer`
 * 薄壳，便于 esbuild 冒烟与"框架无关中间件"挂载。
 */

import { Buffer } from 'node:buffer';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { generateUlid, validateOrgEvent, type OrgEvent, type OrgEventValidationError } from '@dsh/shared';

import type { OrgEventPublishResult } from './publisher.js';

export const EVENTS_PATH = '/v1/events';
/** 一条信封几百字节，16KB 已经离谱地宽松。 */
export const EVENTS_MAX_BODY_BYTES = 16 * 1024;
/** 注入事件要的 scope（8 词定稿之一）。 */
export const EVENT_WRITE_SCOPE = 'event:write';

/* ───────────────────────────── 形状 ───────────────────────────── */

export interface EventsSubject {
  uid: string;
  orgId?: string;
  scopes: string[];
  typ: 'user' | 'service' | 'agent';
}

export interface EventsAuthPort {
  authorize(headers: Record<string, string | undefined>):
    | { ok: true; subject: EventsSubject }
    | { ok: false; status: 401 | 403; code: 'UNAUTHORIZED' | 'TOKEN_SCOPE_MISMATCH'; message: string };
}

export interface EventsHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

export interface EventsHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** 发布端口：默认是 I31 的 `OrgEventPublisher.publish`，测试注入替身。 */
export interface EventPublisherPort {
  publish(input: unknown): Promise<OrgEventPublishResult>;
}

export interface EventsControllerOptions {
  auth: EventsAuthPort;
  publisher: EventPublisherPort;
  now?: () => Date;
  /** `event_id` 生成（缺省 `generateUlid`，测试注入固定值）。 */
  newEventId?: () => string;
  maxBodyBytes?: number;
  onError?: (error: Error, context: { phase: 'auth' | 'publish' }) => void;
}

/* ───────────────────────────── 小工具 ───────────────────────────── */

function jsonResponse(status: number, payload: unknown): EventsHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  };
}

/** 契约 §1.3 信封。 */
function eventsError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): EventsHttpResponse {
  return jsonResponse(status, { error: { code, message, ...(details === undefined ? {} : { details }) } });
}

function hasScope(subject: EventsSubject, scope: string): boolean {
  return subject.scopes.includes(scope) || subject.scopes.includes('*');
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/* ───────────────────────────── 控制器 ───────────────────────────── */

export class EventsController {
  readonly maxBodyBytes: number;
  private readonly now: () => Date;
  private readonly newEventId: () => string;

  constructor(private readonly options: EventsControllerOptions) {
    this.maxBodyBytes = options.maxBodyBytes ?? EVENTS_MAX_BODY_BYTES;
    this.now = options.now ?? (() => new Date());
    this.newEventId = options.newEventId ?? (() => generateUlid());
  }

  async handleHttp(request: EventsHttpRequest): Promise<EventsHttpResponse> {
    const method = (request.method ?? 'GET').toUpperCase();
    const clean = (request.path.split('?')[0] ?? '').replace(/\/+$/, '');
    if (clean !== EVENTS_PATH) return eventsError(404, 'NOT_FOUND', '路由不存在');
    // 契约 §5 无 405：与 I21/I23/I25/I37 口径一致按 NOT_FOUND 回
    if (method !== 'POST') return eventsError(404, 'NOT_FOUND', `仅支持 POST ${EVENTS_PATH}`);

    const auth = this.options.auth.authorize(request.headers);
    if (!auth.ok) return eventsError(auth.status, auth.code, auth.message);
    const subject = auth.subject;

    if (!hasScope(subject, EVENT_WRITE_SCOPE)) {
      return eventsError(403, 'TOKEN_SCOPE_MISMATCH', `令牌 scope 不覆盖 ${EVENT_WRITE_SCOPE}`);
    }
    if (subject.typ === 'agent') {
      // agent 不直连注入端点（它有自己的会话/工具面），否则审计里"谁发的"会失真
      return eventsError(403, 'FORBIDDEN_POLICY', 'agent 主体不得直接注入组织事件', { act: subject.typ });
    }

    const raw = request.body ?? '';
    if (Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes) {
      return eventsError(400, 'INVALID_ARGUMENT', `body 超过上限 ${this.maxBodyBytes} 字节`, { field: 'body' });
    }
    let parsed: unknown;
    try {
      parsed = raw.trim() === '' ? {} : JSON.parse(raw);
    } catch {
      return eventsError(400, 'INVALID_ARGUMENT', 'body 不是合法 JSON', { field: 'body' });
    }
    if (!isPlainRecord(parsed)) {
      return eventsError(400, 'INVALID_ARGUMENT', 'body 必须是对象', { field: 'body' });
    }

    // ── 组织：body 缺省落令牌绑定组织；显式跨组织一律 403（不替别人发事件）──
    const bodyOrgId = parsed.org_id;
    if (bodyOrgId !== undefined && typeof bodyOrgId !== 'string') {
      return eventsError(400, 'INVALID_ARGUMENT', 'org_id 必须是字符串', { field: 'org_id' });
    }
    if (typeof bodyOrgId === 'string' && subject.orgId !== undefined && bodyOrgId !== subject.orgId) {
      return eventsError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId: bodyOrgId });
    }
    const orgId = typeof bodyOrgId === 'string' ? bodyOrgId : subject.orgId;
    if (orgId === undefined || orgId === '') {
      return eventsError(400, 'INVALID_ARGUMENT', 'org_id 必填（或使用绑定组织的令牌）', { field: 'org_id' });
    }

    // ── 主体：必须就是令牌主体，不许冒充 ──
    const bodyPrincipal = parsed.principal;
    if (bodyPrincipal !== undefined) {
      if (!isPlainRecord(bodyPrincipal) || typeof bodyPrincipal.type !== 'string' || typeof bodyPrincipal.id !== 'string') {
        return eventsError(400, 'INVALID_ARGUMENT', 'principal 必须是 {type, id}', { field: 'principal' });
      }
      if (bodyPrincipal.type !== subject.typ || bodyPrincipal.id !== subject.uid) {
        return eventsError(403, 'FORBIDDEN_POLICY', 'principal 必须与令牌主体一致', {
          token: { type: subject.typ, id: subject.uid },
        });
      }
    }

    // ── 信封：缺省补齐后交给 D-3 的校验（规则只在 shared 里有一份）──
    const candidate: Record<string, unknown> = {
      event_id: typeof parsed.event_id === 'string' && parsed.event_id !== '' ? parsed.event_id : this.newEventId(),
      type: parsed.type,
      org_id: orgId,
      domain: parsed.domain,
      subject_ref: parsed.subject_ref,
      occurred_at:
        typeof parsed.occurred_at === 'string' && parsed.occurred_at !== ''
          ? parsed.occurred_at
          : this.now().toISOString(),
      principal: { type: subject.typ, id: subject.uid },
      ...(parsed.idempotency_key === undefined ? {} : { idempotency_key: parsed.idempotency_key }),
      ...(parsed.causation_id === undefined ? {} : { causation_id: parsed.causation_id }),
    };

    const validated = validateOrgEvent(candidate);
    if (!validated.ok) {
      return eventsError(400, 'INVALID_ARGUMENT', '组织事件信封不合法', {
        reason: validated.reason satisfies OrgEventValidationError,
        ...(validated.detail === undefined ? {} : { detail: validated.detail }),
      });
    }
    const event: OrgEvent = validated.value;

    let published: OrgEventPublishResult;
    try {
      published = await this.options.publisher.publish(event);
    } catch (error) {
      this.notify(asError(error), { phase: 'publish' });
      return eventsError(503, 'UPSTREAM_UNAVAILABLE', '事件发布失败，稍后重试');
    }
    if (!published.ok) {
      if (published.reason === 'invalid') {
        // 理论上到不了（上面刚校验过）：说明发布器与 shared 的规则不一致，按 400 报出去
        return eventsError(400, 'INVALID_ARGUMENT', '组织事件信封不合法', {
          reason: published.validationError,
          ...(published.detail === undefined ? {} : { detail: published.detail }),
        });
      }
      return eventsError(503, 'UPSTREAM_UNAVAILABLE', '事件发布失败，稍后重试', { reason: published.reason });
    }

    // 重复投递不算失败：同 event_id 重发就是幂等（I31 的 Msg-Id 口径），回 200 + duplicate
    return jsonResponse(published.duplicate ? 200 : 201, {
      eventId: published.eventId,
      subject: published.subject,
      seq: published.seq,
      ...(published.duplicate ? { duplicate: true } : {}),
    });
  }

  private notify(error: Error, context: { phase: 'auth' | 'publish' }): void {
    try {
      this.options.onError?.(error, context);
    } catch {
      // 观测自爆不拖垮响应
    }
  }
}

/* ───────────────────────────── node 薄壳 ───────────────────────────── */

async function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buf.length;
    if (size > limit) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * 取请求体（B30-I40 真机修复，与 I17 `readMountBody` 同一把尺子）。
 *
 * Nest/Express 的 `express.json()` 先于本中间件把请求流读完、结果填进 `req.body`；
 * 薄壳再 `for await (const chunk of req)` 读到的是空串 → `parsed={}` → `org_id` 落空，
 * `application/json` 恒 400（`text/plain` 不经 json parser、走读流路径所以正常——真机同令牌同 body
 * 换 content-type 复现过）。
 *
 * 口径：`req.body` 已解析就直接用——对象 `JSON.stringify`、字符串原样；`undefined` 才读原始流。
 * 超限判定两条路径都在**归一后的字符串**字节数上做（> limit → `null` → 既有 400 信封），
 * 读流阶段的早期中断兜不住 `req.body` 路径。不改 body-parser 挂载，不引第二套解析器。
 */
async function readEventsBody(req: IncomingMessage, limit: number): Promise<string | null> {
  const parsed = (req as IncomingMessage & { body?: unknown }).body;
  if (parsed === undefined) return readBody(req, limit);
  const text = typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
  return Buffer.byteLength(text, 'utf8') > limit ? null : text;
}

export function createEventsNodeHandler(
  controller: EventsController,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      const body = await readEventsBody(req, controller.maxBodyBytes);
      if (body === null) {
        const error = eventsError(400, 'INVALID_ARGUMENT', `body 超过上限 ${controller.maxBodyBytes} 字节`);
        res.statusCode = error.status;
        for (const [key, value] of Object.entries(error.headers)) res.setHeader(key, value);
        res.end(error.body);
        return;
      }
      const headers: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        headers[key] = Array.isArray(value) ? value.join(',') : value;
      }
      const result = await controller.handleHttp({
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        headers,
        body,
      });
      res.statusCode = result.status;
      for (const [key, value] of Object.entries(result.headers)) res.setHeader(key, value);
      res.end(result.body);
    })();
  };
}

/** 静态令牌鉴权（演示期；平台令牌 + scope + epoch 由 I14/I15/I17 与挂载层负责）。 */
export function staticEventsTokenAuth(options: { token: string | undefined; subject: EventsSubject }): EventsAuthPort {
  const want = (options.token ?? '').trim();
  return {
    authorize(headers) {
      const raw = (headers.authorization ?? '').trim();
      const provided = raw.toLowerCase().startsWith('bearer ') ? raw.slice(7).trim() : '';
      if (want === '' || provided === '' || provided !== want) {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
      }
      return { ok: true, subject: options.subject };
    },
  };
}
