/**
 * B29-I21 · 组织配置端点 `GET|PUT /v1/orgs/:orgId/config`（契约 §3.2-B1）。
 *
 * 契约逐字要点（一条都不许改）：
 *   - GET 回 `{orgId, name, parentOrgId, responsibilities, members[{uid, role}], subscriptions[],
 *     schedules[], updatedAt}`。**不回 `createdAt`**，`members` **不带 `displayName`**（人名在门户，库里拼会过期）。
 *   - PUT 是**全量替换**（不是 patch）：必须带 `If-Match: <updatedAt>`；版本不符 `409 CONFLICT`
 *     （`details.current`）；**缺头 `428 PRECONDITION_REQUIRED`**。
 *   - **跨 org 一律 `403 ORG_MISMATCH`，不回 404**——404 会泄露「org 是否存在」（契约 §5 也把
 *     `ORG_NOT_FOUND` 限定在管理员面）。所以「同 org 但库里没有」在用户面同样折 403。
 *   - 时间一律毫秒 ISO `Z`（§1.2/§7.1）。仓储里 `updatedAt` 是 `String(row.updated_at)`，即
 *     `Date.toString()` 形态（I36 踩过的坑）——**归一在本文件做**，不许把它漏给客户端。
 *   - `members[].role` 平台侧**只有 `owner` / `member`**（契约 §2.4）。仓储另有 `admin`（那是
 *     `org_membership` 的枚举），本端点**拒收 `admin`**：入口不拦，库与门户就会各存一套角色。
 *
 * 两处必须记账的边界（写进回执，别当没事）：
 *   1. **If-Match 的检查与写入不是原子的**：仓储 `upsert` 总是 `updated_at = now()`，没有条件写口子。
 *      本文件做「读 → 比对 → 写」，并发窗口在毫秒级；要真正原子得给仓储加
 *      `upsertIfUnchanged(orgId, 期望 updatedAt, …)`，那在 I20 白名单外（本 issue 只有 controller）。
 *   2. **`Idempotency-Key`（§1.4 一般写端点，24h）本批无落点**：没有幂等表（DDL 属 B30）。PUT 是全量替换，
 *      重复提交结果一致，所以只登记不改。
 *
 * 与 Nest 的关系：与 I37/I40 同款——核心是**框架无关**的 `handleHttp()`（纯入参 → 纯出参），另配
 * `http.createServer` 薄壳，便于 esbuild 冒烟（Nest DI 的 decorator metadata 在打包后丢失）。
 */

import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { OrgConfig, OrgConfigRepository } from './org-config.repository.js';

/** 路径（I28 装配与演示脚本共用）。 */
export const ORG_CONFIG_PATH_PREFIX = '/v1/orgs';
export const ORG_CONFIG_SUFFIX = '/config';
/** body 上限：配置里最重的是 `members`，256 人 × ~60B 也就 16KB。 */
export const ORG_CONFIG_MAX_BODY_BYTES = 256 * 1024;

/* ───────────────────────────── 鉴权端口 ───────────────────────────── */

export interface OrgConfigSubject {
  /** 平台主体标识：`u-…` / `svc:…` / `agt_…`（契约 §2.2 的 `sub`）。 */
  uid: string;
  /** 令牌绑定的组织；`undefined` = 平台服务主体（可跨 org）。 */
  orgId?: string;
  scopes: string[];
  typ: 'user' | 'service' | 'agent';
}

export type OrgConfigAuthResult =
  | { ok: true; subject: OrgConfigSubject }
  | { ok: false; status: 401 | 403; code: 'UNAUTHORIZED' | 'TOKEN_SCOPE_MISMATCH'; message: string };

/** 鉴权端口：I14/I15/I17 落地后换成平台令牌校验器，端点逻辑不动。 */
export interface OrgConfigAuthPort {
  authorize(headers: Record<string, string | undefined>): OrgConfigAuthResult;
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
  if (auth === undefined || auth.trim() === '') return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match === null ? undefined : (match[1] ?? '').trim();
}

/**
 * 演示期实现（fail-closed）：`token` 未配置 → 一律 401。真令牌校验器（HS256 + `scope` + `epoch`）
 * 是 I14/I15 的活；这里只保证「没配令牌就等于没开门」。
 *
 * 注：用常量时间比较 + 先比长度（与 I40 `safeTokenEqual` 同构），消息不区分失败原因（§1.3）。
 */
export function staticOrgConfigTokenAuth(options: {
  token: string | undefined;
  subject: OrgConfigSubject;
}): OrgConfigAuthPort {
  const want = typeof options.token === 'string' ? options.token.trim() : '';
  return {
    authorize(headers) {
      if (want === '') return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
      const provided = bearerOf(headers);
      if (provided === undefined || provided === '') {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
      }
      if (provided.length !== want.length) {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
      }
      // 长度相同才做常量时间比较（timingSafeEqual 长度不等直接抛）
      if (!timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(want, 'utf8'))) {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
      }
      return { ok: true, subject: options.subject };
    },
  };
}

/* ───────────────────────────── HTTP 形状 ───────────────────────────── */

export interface OrgConfigHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

export interface OrgConfigHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface OrgConfigControllerOptions {
  auth: OrgConfigAuthPort;
  repository: Pick<OrgConfigRepository, 'get' | 'upsert'>;
  maxBodyBytes?: number;
  now?: () => Date;
  onError?: (error: Error, context: { phase: 'auth' | 'get' | 'put'; orgId?: string }) => void;
}

function jsonResponse(status: number, payload: unknown): OrgConfigHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  };
}

/** 契约 §1.3 错误信封。 */
export function orgConfigError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): OrgConfigHttpResponse {
  return jsonResponse(status, {
    error: { code, message, ...(details === undefined ? {} : { details }) },
  });
}

/**
 * 把「可能是 `Date`、可能是 `Date.toString()`、可能是 ISO」的时间统一成契约要求的毫秒 ISO。
 * 仓储当前给的是 `Date.toString()`（`Fri Dec 04 2026 09:30:00 GMT+0000 (…)`），`new Date()` 能吃；
 * 真 ISO 原样过。解析不了就抛——**绝不把原始字符串透给客户端**（§7.1）。
 */
export function toIso(value: string | Date | null | undefined, field: string): string {
  if (value === null || value === undefined || value === '') {
    throw new Error(`org-config：${field} 为空，无法归一成 ISO`);
  }
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) throw new Error(`org-config：${field} 不是合法时刻（${String(value)}）`);
  return new Date(ms).toISOString();
}

const ORG_ID_FORBIDDEN = /[\s.]/;

/** 从路径里取 orgId：只认 `/v1/orgs/<orgId>/config`，别的返回 null。 */
export function matchOrgConfigPath(path: string): { orgId: string } | null {
  const clean = (path.split('?')[0] ?? '').replace(/\/+$/, '');
  if (!clean.startsWith(`${ORG_CONFIG_PATH_PREFIX}/`)) return null;
  if (!clean.endsWith(ORG_CONFIG_SUFFIX)) return null;
  const middle = clean.slice(ORG_CONFIG_PATH_PREFIX.length + 1, clean.length - ORG_CONFIG_SUFFIX.length);
  if (middle === '' || middle.includes('/')) return null;
  return { orgId: decodeURIComponent(middle) };
}

/** 契约 §3.2-B1 的响应形状（不多不少）。 */
export interface OrgConfigView {
  orgId: string;
  name: string;
  parentOrgId: string | null;
  responsibilities: string;
  members: Array<{ uid: string; role: 'owner' | 'member' }>;
  subscriptions: string[];
  schedules: string[];
  updatedAt: string;
}

/** 契约 §2.4：平台侧只有两个角色。仓储的 `admin` 在这里被拒。 */
const PLATFORM_MEMBER_ROLES = ['owner', 'member'] as const;

export type OrgConfigBodyParse =
  | { ok: true; body: OrgConfigWriteBody }
  | { ok: false; field: string; message: string };

export interface OrgConfigWriteBody {
  name: string;
  parentOrgId: string | null;
  responsibilities: string;
  members: Array<{ uid: string; role: 'owner' | 'member' }>;
  subscriptions: string[];
  schedules: string[];
}

function parseStringArray(value: unknown, field: string): string[] | { error: string } {
  if (!Array.isArray(value)) return { error: `${field} 必须是数组` };
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') return { error: `${field} 里有空值/非字符串` };
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

/** PUT body 校验（纯函数）：全量替换，所以字段缺省按「空」处理，但 `name` 必须在。 */
export function parseOrgConfigBody(raw: string): OrgConfigBodyParse {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: false, field: 'body', message: 'body 不能为空（PUT 是全量替换）' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, field: 'body', message: 'body 不是合法 JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, field: 'body', message: 'body 必须是对象' };
  }
  const obj = parsed as Record<string, unknown>;

  const name = obj.name;
  if (typeof name !== 'string' || name.trim() === '') {
    return { ok: false, field: 'name', message: 'name 必填且不能为空' };
  }

  const parentOrgId = obj.parentOrgId;
  if (parentOrgId !== undefined && parentOrgId !== null && typeof parentOrgId !== 'string') {
    return { ok: false, field: 'parentOrgId', message: 'parentOrgId 必须是字符串或 null' };
  }
  if (typeof parentOrgId === 'string' && (parentOrgId.trim() === '' || ORG_ID_FORBIDDEN.test(parentOrgId))) {
    return { ok: false, field: 'parentOrgId', message: 'parentOrgId 不能为空、不能含空白或点号' };
  }

  const responsibilities = obj.responsibilities ?? '';
  if (typeof responsibilities !== 'string') {
    return { ok: false, field: 'responsibilities', message: 'responsibilities 必须是字符串' };
  }

  const membersRaw = obj.members ?? [];
  if (!Array.isArray(membersRaw)) return { ok: false, field: 'members', message: 'members 必须是数组' };
  const members: Array<{ uid: string; role: 'owner' | 'member' }> = [];
  const seen = new Set<string>();
  for (let index = 0; index < membersRaw.length; index += 1) {
    const item = membersRaw[index];
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, field: `members[${String(index)}]`, message: '成员必须是对象' };
    }
    const { uid, role, ...rest } = item as Record<string, unknown>;
    /**
     * 契约 §3.2-B1 只允许 `{uid, role}` 两个键。`displayName` 是明令禁止的（§7.4 小路清单里点了名）——
     * 收了却不用比直接拒更坏：调用方会以为存进去了。所以多出来的键一律 400。
     */
    if (Object.keys(rest).length > 0) {
      return {
        ok: false,
        field: `members[${String(index)}]`,
        message: `成员只接受 {uid, role}，不接受 ${Object.keys(rest).join('/')}`,
      };
    }
    if (typeof uid !== 'string' || uid.trim() === '') {
      return { ok: false, field: `members[${String(index)}].uid`, message: 'uid 不能为空' };
    }
    if (typeof role !== 'string' || !(PLATFORM_MEMBER_ROLES as readonly string[]).includes(role)) {
      return {
        ok: false,
        field: `members[${String(index)}].role`,
        message: `role 只能是 ${PLATFORM_MEMBER_ROLES.join('/')}（平台侧没有 admin）`,
      };
    }
    if (seen.has(uid)) {
      return { ok: false, field: `members[${String(index)}].uid`, message: `uid 重复（${uid}）` };
    }
    seen.add(uid);
    members.push({ uid, role: role as 'owner' | 'member' });
  }

  const subscriptions = parseStringArray(obj.subscriptions ?? [], 'subscriptions');
  if (!Array.isArray(subscriptions)) {
    return { ok: false, field: 'subscriptions', message: subscriptions.error };
  }
  const schedules = parseStringArray(obj.schedules ?? [], 'schedules');
  if (!Array.isArray(schedules)) {
    return { ok: false, field: 'schedules', message: schedules.error };
  }

  return {
    ok: true,
    body: {
      name: name.trim(),
      parentOrgId: typeof parentOrgId === 'string' ? parentOrgId : null,
      responsibilities,
      members,
      subscriptions,
      schedules,
    },
  };
}

/** 仓储行 → 契约形状（时间归一在这里，`createdAt` 刻意不回）。 */
export function toOrgConfigView(config: OrgConfig): OrgConfigView {
  return {
    orgId: config.orgId,
    name: config.name,
    parentOrgId: config.parentOrgId,
    responsibilities: config.responsibilities,
    members: config.members.map((member) => ({
      uid: member.uid,
      // 库里若真有 `admin`（历史脏数据），降级成 `member` 而不是原样回——契约只认两值
      role: member.role === 'owner' ? 'owner' : 'member',
    })),
    subscriptions: [...config.subscriptions],
    schedules: [...config.schedules],
    updatedAt: toIso(config.updatedAt, 'updatedAt'),
  };
}

/* ───────────────────────────── 控制器 ───────────────────────────── */

export class OrgConfigController {
  readonly maxBodyBytes: number;

  constructor(private readonly options: OrgConfigControllerOptions) {
    this.maxBodyBytes = options.maxBodyBytes ?? ORG_CONFIG_MAX_BODY_BYTES;
  }

  async handleHttp(request: OrgConfigHttpRequest): Promise<OrgConfigHttpResponse> {
    const method = (request.method ?? 'GET').toUpperCase();
    const matched = matchOrgConfigPath(request.path);
    if (matched === null) {
      return orgConfigError(404, 'NOT_FOUND', '路由不存在');
    }
    if (method !== 'GET' && method !== 'PUT') {
      // 契约 §5 没有 405；与 I37 口径一致，按 NOT_FOUND 回
      return orgConfigError(404, 'NOT_FOUND', `仅支持 GET / PUT ${ORG_CONFIG_PATH_PREFIX}/:orgId${ORG_CONFIG_SUFFIX}`);
    }

    const auth = this.options.auth.authorize(request.headers);
    if (!auth.ok) {
      this.notify(new Error(`org-config 鉴权失败：${auth.code}`), { phase: 'auth' });
      return orgConfigError(auth.status, auth.code, auth.message);
    }
    const subject = auth.subject;
    const orgId = matched.orgId;

    // 跨 org：403 而不是 404（不泄露 org 是否存在）
    if (subject.orgId !== undefined && subject.orgId !== orgId) {
      return orgConfigError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId });
    }
    if (ORG_ID_FORBIDDEN.test(orgId) || orgId === '') {
      return orgConfigError(400, 'INVALID_ARGUMENT', 'orgId 不能含空白或点号', { field: 'orgId' });
    }

    if (method === 'GET') return this.handleGet(orgId, subject);
    return this.handlePut(orgId, subject, request);
  }

  private async handleGet(orgId: string, subject: OrgConfigSubject): Promise<OrgConfigHttpResponse> {
    if (!hasScope(subject, 'org:read')) {
      return orgConfigError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 org:read');
    }
    let current: OrgConfig | null;
    let view: OrgConfigView;
    try {
      current = await this.options.repository.get(orgId);
      if (current === null) {
        // 用户面不透露「有没有这个 org」：一律 403（契约 §5 `ORG_NOT_FOUND` 只给管理员面）
        return orgConfigError(403, 'ORG_MISMATCH', '组织不可访问', { orgId });
      }
      // 归一（含 `toIso`）放在 try 里：库里若是脏时间，宁可 503 也不能把 `Date.toString()` 漏出去
      view = toOrgConfigView(current);
    } catch (error) {
      this.notify(asError(error), { phase: 'get', orgId });
      return orgConfigError(503, 'UPSTREAM_UNAVAILABLE', '组织配置读取失败，稍后重试');
    }
    return jsonResponse(200, view);
  }

  private async handlePut(
    orgId: string,
    subject: OrgConfigSubject,
    request: OrgConfigHttpRequest,
  ): Promise<OrgConfigHttpResponse> {
    if (!hasScope(subject, 'org:write')) {
      return orgConfigError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 org:write');
    }
    const ifMatch = headerValue(request.headers, 'if-match');
    if (ifMatch === undefined || ifMatch.trim() === '') {
      return orgConfigError(428, 'PRECONDITION_REQUIRED', 'PUT 是全量替换，必须带 If-Match: <updatedAt>');
    }
    const expected = ifMatch.trim();

    const raw = request.body ?? '';
    if (Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes) {
      return orgConfigError(400, 'INVALID_ARGUMENT', `body 超过上限 ${this.maxBodyBytes} 字节`, {
        field: 'body',
      });
    }
    const parsed = parseOrgConfigBody(raw);
    if (!parsed.ok) {
      return orgConfigError(400, 'INVALID_ARGUMENT', parsed.message, { field: parsed.field });
    }

    let current: OrgConfig | null;
    try {
      current = await this.options.repository.get(orgId);
    } catch (error) {
      this.notify(asError(error), { phase: 'put', orgId });
      return orgConfigError(503, 'UPSTREAM_UNAVAILABLE', '组织配置读取失败，稍后重试');
    }

    if (current === null) {
      /**
       * 契约只写了「必须带 If-Match」，没写「org 不存在时怎么 PUT」。这里定：`If-Match: *` 才允许创建
       * （等价于 HTTP 的「不关心当前值」），其余一律 409（`details.current = null`）——
       * 既没偷偷建组织，也没把「org 不存在」直接告诉调用方。
       */
      if (expected !== '*') {
        return orgConfigError(409, 'CONFLICT', '组织配置不存在，创建请用 If-Match: *', {
          current: null,
        });
      }
    } else {
      const currentIso = toIso(current.updatedAt, 'updatedAt');
      if (expected !== '*' && !sameInstant(expected, currentIso)) {
        return orgConfigError(409, 'CONFLICT', '配置已被他人修改，请重新读取后重试', {
          current: currentIso,
        });
      }
    }

    try {
      const saved = await this.options.repository.upsert({
        orgId,
        name: parsed.body.name,
        parentOrgId: parsed.body.parentOrgId,
        responsibilities: parsed.body.responsibilities,
        members: parsed.body.members,
        subscriptions: parsed.body.subscriptions,
        schedules: parsed.body.schedules,
      });
      const view = toOrgConfigView(saved);
      return {
        status: current === null ? 201 : 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          etag: `"${view.updatedAt}"`,
        },
        body: JSON.stringify(view),
      };
    } catch (error) {
      this.notify(asError(error), { phase: 'put', orgId });
      const message = asError(error).message;
      // 环检测/空字段是调用方的错（400），其余按库不可用（503）——不把 SQL 原文回给客户端
      if (/环|不能为空|非法/.test(message)) {
        return orgConfigError(400, 'INVALID_ARGUMENT', '配置不合法', { reason: message.slice(0, 200) });
      }
      return orgConfigError(503, 'UPSTREAM_UNAVAILABLE', '组织配置写入失败，稍后重试');
    }
  }

  private notify(error: Error, context: { phase: 'auth' | 'get' | 'put'; orgId?: string }): void {
    try {
      this.options.onError?.(error, context);
    } catch {
      // 观测自己炸了不能拖垮响应
    }
  }
}

/** `scope` 是权限唯一来源（契约 §2.2）。 */
function hasScope(subject: OrgConfigSubject, scope: string): boolean {
  // `*` 只给平台服务主体（令牌里显式写了才认，不隐式放大）
  return subject.scopes.includes(scope) || subject.scopes.includes('*');
}

function sameInstant(a: string, b: string): boolean {
  const left = new Date(a).getTime();
  const right = new Date(b).getTime();
  return Number.isFinite(left) && Number.isFinite(right) && left === right;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/* ───────────────────────────── node 薄壳 ───────────────────────────── */

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buf.length;
    if (size > limit) throw new Error('body 超限');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** `http.createServer` 直用（冒烟 / 自托管）；Nest 侧由 I28 包成中间件。 */
export function createOrgConfigNodeHandler(
  controller: OrgConfigController,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      let body = '';
      try {
        if ((req.method ?? 'GET').toUpperCase() === 'PUT') {
          body = await readBody(req, controller.maxBodyBytes);
        }
      } catch {
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: { code: 'INVALID_ARGUMENT', message: 'body 读取失败或超限' } }));
        return;
      }
      const headers: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        headers[key] = Array.isArray(value) ? value[0] : value;
      }
      const response = await controller.handleHttp({
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        headers,
        body,
      });
      res.statusCode = response.status;
      for (const [key, value] of Object.entries(response.headers)) res.setHeader(key, value);
      res.end(response.body);
    })();
  };
}
