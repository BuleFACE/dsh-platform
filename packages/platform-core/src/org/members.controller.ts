/**
 * B35-I02 · 成员管理端点，全部落在 `/v1/orgs/:orgId/members` 之下（issue #370 §8 自决边界允许细分）：
 *
 *   `GET    /v1/orgs/:orgId/members`        列成员（`org:read`）
 *   `POST   /v1/orgs/:orgId/members`        邀请 `{uid, role}` → 201（`org:write`）
 *   `PATCH  /v1/orgs/:orgId/members/:uid`   改角色 `{role}` → 200（`org:write`）
 *   `DELETE /v1/orgs/:orgId/members/:uid`   移除 → 204（`org:write`）
 *
 * 形态与 `org-config.controller.ts`（I21）同一套：框架无关的 `handleHttp(纯入参 → 纯出参)`，**不依赖 Nest**。
 * DI 接线（`ORG_MEMBERS_SERVICE` 槽位）归 **B35-I11**（2026-12-12 裁定）：`org.module.ts` 不在本条白名单内，
 * 而它的 `useFactory` 恒回 `undefined`，所以本条只交实现、单测直接 `new MembersController({...})`，不碰装配面。
 * HTTP 挂载点同样留给上层（`createMembersNodeHandler` 或 I11 之后的中间件）。错误信封**直接复用**
 * `orgConfigError`（契约 §1.3 一份实现，别在第二个文件里再拼一遍）。
 *
 * 三条硬口径：
 *   1. **跨 org 一律 403 `ORG_MISMATCH`**（不 404，不泄露 org 是否存在）——主体绑了 org 且与路径不符即拒。
 *      `uid` 路径参数只在本 org 内解析：所有 SQL 都带 `WHERE org_id = $1`，拿 B 组织的 orgId 改 A 组织的
 *      成员必然 0 行 → 404，不可能穿透。
 *   2. **`uid` 不可改**：PATCH 的 body 只认 `role`，多带 `uid` 直接 400（要换人就是「移除 + 邀请」）。
 *   3. **移除后下一请求 403**：本文件不缓存任何成员状态，`authorizeMember()` 每调用一次就穿透到
 *      `OrgMembersService.resolveAccess()` → 一条新 `SELECT`。删行成功后的下一次调用必得
 *      `{allowed:false}` → 403 `ORG_MISMATCH`。这条**没有旁路**（本文件里不存在任何 `Map`/`Set` 成员缓存）。
 *
 * 错误码只用契约 §5 总表里的词：`INVALID_ARGUMENT`(400) / `UNAUTHORIZED`(401) /
 * `ORG_MISMATCH`(403) / `TOKEN_SCOPE_MISMATCH`(403) / `NOT_FOUND`(404) / `CONFLICT`(409) /
 * `UPSTREAM_UNAVAILABLE`(503)。`MEMBER_EXISTS` / `LAST_OWNER` 是**内部 failure 名**，落到 `CONFLICT`
 * 的 `details.reason` 里，不新造顶层 code（否则就是改契约）。
 */

import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ORG_CONFIG_PATH_PREFIX, orgConfigError } from './org-config.controller.js';
import {
  OrgMembersError,
  type OrgMemberRecord,
  type OrgMemberRole,
  type OrgMembersService,
} from './members.service.js';

/** 路径：与 I21 共用同一个前缀常量（`/v1/orgs`）。 */
export const MEMBERS_SEGMENT = 'members';
/** body 上限：`{uid, role}` / `{role}`，2KB 都嫌多。 */
export const MEMBERS_MAX_BODY_BYTES = 8 * 1024;

/* ───────────────────────────── 鉴权端口 ───────────────────────────── */

export interface MembersSubject {
  /** 平台主体标识（契约 §2.2 的 `sub`）。 */
  uid: string;
  /** 令牌绑定的组织；`undefined` = 平台服务主体（可跨 org）。 */
  orgId?: string;
  scopes: string[];
  typ: 'user' | 'service' | 'agent';
}

export type MembersAuthResult =
  | { ok: true; subject: MembersSubject }
  | { ok: false; status: 401 | 403; code: 'UNAUTHORIZED' | 'TOKEN_SCOPE_MISMATCH'; message: string };

export interface MembersAuthPort {
  authorize(headers: Record<string, string | undefined>): MembersAuthResult;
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
 * 演示期实现（fail-closed）：令牌未配置 → 一律 401；比较用常量时间（先比长度，`timingSafeEqual` 长度不等会抛）。
 * 与 `staticOrgConfigTokenAuth` 同构，但**不复用它**：成员端点是独立装配面，I14/I15 换真校验器时两处各自换。
 */
export function staticMembersTokenAuth(options: {
  token: string | undefined;
  subject: MembersSubject;
}): MembersAuthPort {
  const want = typeof options.token === 'string' ? options.token.trim() : '';
  const deny: MembersAuthResult = { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
  return {
    authorize(headers) {
      if (want === '') return deny;
      const provided = bearerOf(headers);
      if (provided === undefined || provided === '') return deny;
      if (provided.length !== want.length) return deny;
      if (!timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(want, 'utf8'))) return deny;
      return { ok: true, subject: options.subject };
    },
  };
}

/* ───────────────────────────── HTTP 形状 ───────────────────────────── */

export interface MembersHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

export interface MembersHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** 服务端口（`OrgMembersService` 结构上即满足；测试可传真服务实例）。 */
export type MembersServicePort = Pick<
  OrgMembersService,
  'list' | 'invite' | 'changeRole' | 'remove' | 'resolveAccess'
>;

export interface MembersControllerOptions {
  auth: MembersAuthPort;
  service: MembersServicePort;
  maxBodyBytes?: number;
  onError?: (error: Error, context: { phase: 'auth' | 'read' | 'write'; orgId?: string }) => void;
}

function jsonResponse(status: number, payload: unknown): MembersHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  };
}

function emptyResponse(status: number): MembersHttpResponse {
  return { status, headers: {}, body: '' };
}

/** 契约 §5 词表内的 code + 内部 failure 放进 `details.reason`。 */
function failureResponse(error: OrgMembersError): MembersHttpResponse {
  switch (error.failure) {
    case 'INVALID_ARGUMENT':
      return orgConfigError(400, 'INVALID_ARGUMENT', error.message, error.details);
    case 'MEMBER_NOT_FOUND':
      return orgConfigError(404, 'NOT_FOUND', error.message, error.details);
    case 'MEMBER_EXISTS':
    case 'LAST_OWNER':
      return orgConfigError(409, 'CONFLICT', error.message, { ...error.details, reason: error.failure });
    case 'STORE_UNAVAILABLE':
    default:
      return orgConfigError(503, 'UPSTREAM_UNAVAILABLE', '成员数据暂不可用，稍后重试');
  }
}

/* ───────────────────────────── 路由 ───────────────────────────── */

const ORG_ID_FORBIDDEN = /[\s.]/;

/**
 * 解析路径：只认 `/v1/orgs/<orgId>/members`（集合）与 `/v1/orgs/<orgId>/members/<uid>`（单成员）。
 * 尾斜杠与 query 一律剥掉；`orgId` 里出现 `/`、空白、点号即视为不匹配（`orgId` 由本函数之外的校验兜）。
 */
export function matchMembersPath(path: string): { orgId: string; uid?: string } | null {
  const clean = (path.split('?')[0] ?? '').replace(/\/+$/, '');
  const prefix = `${ORG_CONFIG_PATH_PREFIX}/`;
  if (!clean.startsWith(prefix)) return null;
  const parts = clean.slice(prefix.length).split('/');
  if (parts.length !== 2 && parts.length !== 3) return null;
  const [rawOrgId, segment, rawUid] = parts;
  if (rawOrgId === undefined || rawOrgId === '' || segment !== MEMBERS_SEGMENT) return null;
  const orgId = decodeURIComponent(rawOrgId);
  if (parts.length === 2) return { orgId };
  if (rawUid === undefined || rawUid === '') return null;
  return { orgId, uid: decodeURIComponent(rawUid) };
}

/* ───────────────────────────── body ───────────────────────────── */

const MEMBER_ROLES_TEXT = 'owner/admin/member';

type JsonObjectParse = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

function parseJsonObject(raw: string): JsonObjectParse {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: false, error: 'body 不能为空' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'body 不是合法 JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'body 必须是对象' };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

export type MemberInviteParse =
  | { ok: true; uid: string; role: OrgMemberRole }
  | { ok: false; field: string; message: string };

/** 邀请 body：**只收** `{uid, role}`（多一个键就 400——收了不用比拒更坏）。 */
export function parseMemberInviteBody(raw: string): MemberInviteParse {
  const parsed = parseJsonObject(raw);
  if (!parsed.ok) return { ok: false, field: 'body', message: parsed.error };
  const body = parsed.value;
  const extra = Object.keys(body).filter((key) => key !== 'uid' && key !== 'role');
  if (extra.length > 0) {
    return { ok: false, field: 'body', message: `成员只接受 {uid, role}，不接受 ${extra.join('/')}` };
  }
  const uid = body.uid;
  if (typeof uid !== 'string' || uid.trim() === '') {
    return { ok: false, field: 'uid', message: 'uid 必填且不能为空' };
  }
  const role = body.role;
  if (typeof role !== 'string' || !isRole(role)) {
    return { ok: false, field: 'role', message: `role 只能是 ${MEMBER_ROLES_TEXT}` };
  }
  return { ok: true, uid: uid.trim(), role };
}

export type MemberRolePatchParse =
  | { ok: true; role: OrgMemberRole }
  | { ok: false; field: string; message: string };

/** 改角色 body：**只收** `{role}`；`uid` 在路径里，body 再带就是 400（换人 = 移除 + 邀请）。 */
export function parseMemberRoleBody(raw: string): MemberRolePatchParse {
  const parsed = parseJsonObject(raw);
  if (!parsed.ok) return { ok: false, field: 'body', message: parsed.error };
  const body = parsed.value;
  const extra = Object.keys(body).filter((key) => key !== 'role');
  if (extra.length > 0) {
    return {
      ok: false,
      field: 'body',
      message: `改角色只接受 {role}，不接受 ${extra.join('/')}（换人请先移除再邀请）`,
    };
  }
  const role = body.role;
  if (typeof role !== 'string' || !isRole(role)) {
    return { ok: false, field: 'role', message: `role 只能是 ${MEMBER_ROLES_TEXT}` };
  }
  return { ok: true, role };
}

function isRole(value: string): value is OrgMemberRole {
  return value === 'owner' || value === 'admin' || value === 'member';
}

/* ───────────────────────────── 成员视图 ───────────────────────────── */

export interface MemberView {
  uid: string;
  role: OrgMemberRole;
  createdAt: string;
}

function toMemberView(record: OrgMemberRecord): MemberView {
  return { uid: record.uid, role: record.role, createdAt: record.createdAt };
}

/* ───────────────────────────── 判权结论 ───────────────────────────── */

/**
 * 每个请求都该走一次的成员判权结论（给上层守卫/中间件用）。
 * `allowed:false` 且 `status:403` 就是「移除后下一请求」的形态，`code` 与 exchange 端点同口径：
 * 不在本组织里 → `403 ORG_MISMATCH`（用户面折 403，不 404）。
 */
export type MemberAccessDecision =
  | { allowed: true; role: OrgMemberRole }
  | { allowed: false; status: 403 | 503; code: 'ORG_MISMATCH' | 'UPSTREAM_UNAVAILABLE'; message: string };

/* ───────────────────────────── 控制器 ───────────────────────────── */

export class MembersController {
  readonly maxBodyBytes: number;

  constructor(private readonly options: MembersControllerOptions) {
    this.maxBodyBytes = options.maxBodyBytes ?? MEMBERS_MAX_BODY_BYTES;
  }

  /**
   * 判权入口：**每次都查表**（`resolveAccess` → 一条 `SELECT`），无缓存、无旁路。
   * 移除成功后的下一次调用必得 403；库不可用时 503（也是不放行，绝不 fail-open）。
   */
  async authorizeMember(orgId: string, uid: string): Promise<MemberAccessDecision> {
    try {
      const access = await this.options.service.resolveAccess(orgId, uid);
      if (access.allowed) return { allowed: true, role: access.role };
      return { allowed: false, status: 403, code: 'ORG_MISMATCH', message: '不是该组织成员' };
    } catch (error) {
      this.notify(asError(error), { phase: 'read', orgId });
      return {
        allowed: false,
        status: 503,
        code: 'UPSTREAM_UNAVAILABLE',
        message: '成员数据暂不可用，稍后重试',
      };
    }
  }

  async handleHttp(request: MembersHttpRequest): Promise<MembersHttpResponse> {
    const method = (request.method ?? 'GET').toUpperCase();
    const matched = matchMembersPath(request.path);
    if (matched === null) return orgConfigError(404, 'NOT_FOUND', '路由不存在');

    const collection = matched.uid === undefined;
    const allowed =
      (collection && (method === 'GET' || method === 'POST')) ||
      (!collection && (method === 'PATCH' || method === 'DELETE'));
    if (!allowed) {
      // 契约 §5 无 405，与 I21 同口径回 NOT_FOUND
      return orgConfigError(404, 'NOT_FOUND', '路由或方法不支持');
    }

    const auth = this.options.auth.authorize(request.headers);
    if (!auth.ok) {
      this.notify(new Error(`members 鉴权失败：${auth.code}`), { phase: 'auth' });
      return orgConfigError(auth.status, auth.code, auth.message);
    }
    const subject = auth.subject;
    const { orgId, uid } = matched;

    if (subject.orgId !== undefined && subject.orgId !== orgId) {
      return orgConfigError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId });
    }
    if (orgId === '' || ORG_ID_FORBIDDEN.test(orgId)) {
      return orgConfigError(400, 'INVALID_ARGUMENT', 'orgId 不能含空白或点号', { field: 'orgId' });
    }

    if (method === 'GET') return this.handleList(orgId, subject);
    if (method === 'POST') return this.handleInvite(orgId, subject, request);
    if (method === 'PATCH') return this.handlePatch(orgId, uid ?? '', subject, request);
    return this.handleRemove(orgId, uid ?? '', subject);
  }

  private async handleList(orgId: string, subject: MembersSubject): Promise<MembersHttpResponse> {
    if (!hasScope(subject, 'org:read')) {
      return orgConfigError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 org:read');
    }
    try {
      const members = await this.options.service.list(orgId);
      return jsonResponse(200, { orgId, members: members.map((member) => toMemberView(member)) });
    } catch (error) {
      return this.handleServiceError(error, { phase: 'read', orgId });
    }
  }

  private async handleInvite(
    orgId: string,
    subject: MembersSubject,
    request: MembersHttpRequest,
  ): Promise<MembersHttpResponse> {
    if (!hasScope(subject, 'org:write')) {
      return orgConfigError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 org:write');
    }
    const oversize = this.checkBodySize(request);
    if (oversize !== null) return oversize;
    const parsed = parseMemberInviteBody(request.body ?? '');
    if (!parsed.ok) return orgConfigError(400, 'INVALID_ARGUMENT', parsed.message, { field: parsed.field });
    try {
      const created = await this.options.service.invite({
        orgId,
        uid: parsed.uid,
        role: parsed.role,
        actor: subject.uid,
      });
      return jsonResponse(201, { orgId: created.orgId, ...toMemberView(created) });
    } catch (error) {
      return this.handleServiceError(error, { phase: 'write', orgId });
    }
  }

  private async handlePatch(
    orgId: string,
    uid: string,
    subject: MembersSubject,
    request: MembersHttpRequest,
  ): Promise<MembersHttpResponse> {
    if (!hasScope(subject, 'org:write')) {
      return orgConfigError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 org:write');
    }
    if (uid.trim() === '') {
      return orgConfigError(400, 'INVALID_ARGUMENT', 'uid 不能为空', { field: 'uid' });
    }
    const oversize = this.checkBodySize(request);
    if (oversize !== null) return oversize;
    const parsed = parseMemberRoleBody(request.body ?? '');
    if (!parsed.ok) return orgConfigError(400, 'INVALID_ARGUMENT', parsed.message, { field: parsed.field });
    try {
      const { after } = await this.options.service.changeRole({
        orgId,
        uid,
        role: parsed.role,
        actor: subject.uid,
      });
      return jsonResponse(200, { orgId: after.orgId, ...toMemberView(after) });
    } catch (error) {
      return this.handleServiceError(error, { phase: 'write', orgId });
    }
  }

  private async handleRemove(
    orgId: string,
    uid: string,
    subject: MembersSubject,
  ): Promise<MembersHttpResponse> {
    if (!hasScope(subject, 'org:write')) {
      return orgConfigError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 org:write');
    }
    if (uid.trim() === '') {
      return orgConfigError(400, 'INVALID_ARGUMENT', 'uid 不能为空', { field: 'uid' });
    }
    try {
      await this.options.service.remove({ orgId, uid, actor: subject.uid });
      // 204 无 body：移除是"行没了"，回一份删掉的记录反而会让调用方以为还能回滚
      return emptyResponse(204);
    } catch (error) {
      return this.handleServiceError(error, { phase: 'write', orgId });
    }
  }

  private checkBodySize(request: MembersHttpRequest): MembersHttpResponse | null {
    const raw = request.body ?? '';
    if (Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes) {
      return orgConfigError(400, 'INVALID_ARGUMENT', `body 超过上限 ${this.maxBodyBytes} 字节`, {
        field: 'body',
      });
    }
    return null;
  }

  /** 业务错 → 契约 §5 的 code；存储层炸了 → 503（不把 SQL 原文透出去）。 */
  private handleServiceError(
    error: unknown,
    context: { phase: 'read' | 'write'; orgId?: string },
  ): MembersHttpResponse {
    const err = asError(error);
    this.notify(err, context);
    if (error instanceof OrgMembersError) return failureResponse(error);
    return orgConfigError(503, 'UPSTREAM_UNAVAILABLE', '成员数据暂不可用，稍后重试');
  }

  private notify(error: Error, context: { phase: 'auth' | 'read' | 'write'; orgId?: string }): void {
    try {
      this.options.onError?.(error, context);
    } catch {
      // 观测自己炸了不能拖垮响应
    }
  }
}

/** `scope` 是权限唯一来源（契约 §2.2）；`*` 只在令牌显式写了才认。 */
function hasScope(subject: MembersSubject, scope: string): boolean {
  return subject.scopes.includes(scope) || subject.scopes.includes('*');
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

/** `http.createServer` 直用（冒烟 / 自托管）；Nest 侧由上层中间件包。 */
export function createMembersNodeHandler(
  controller: MembersController,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase();
      let body = '';
      try {
        if (method === 'POST' || method === 'PATCH') {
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
        method,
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
