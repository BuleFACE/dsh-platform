/**
 * B36-I01 · 四库资源写/读端点，全部落在 `/v1/orgs/:orgId/fourlib/resource` 之下：
 *
 *   `POST /v1/orgs/:orgId/fourlib/resource`                          upsert 一条资源 → 201
 *   `GET  /v1/orgs/:orgId/fourlib/resource?resourceType&scope&scopeId` 按单层列资源 → 200
 *   `GET  /v1/orgs/:orgId/fourlib/resource/:type/:scope/:key?scopeId`  取单条 → 200 / 404
 *
 * 形态与 `org/members.controller.ts`（B35-I02）同一套：**框架无关**的 `handleHttp(纯入参 → 纯出参)`，
 * 不依赖 Nest；DI 接线与 HTTP 挂载归后续装配条（`mount/**` 与 `app.module.ts` 均不在本条白名单内）。
 * `matchFourLibPath(path)` 导出给装配侧复用，**整段判定**（`/v1/orgs/a/fourlibX` 不命中）。
 *
 * 五条硬口径（对应 issue #404 判据 1–5）：
 *   1. **写入只走 `FourLibService.upsertFor(ctx, input)`**（fourlib.service.ts:40-45，内部先
 *      `assertWriteOwnership` 再 `provider.upsert`）。本文件不 import provider、不拼 SQL、不碰存储底座。
 *   2. **scope / scopeId 形状与 `migrations/001` 的 `chk_fourlib_scope_id` 同口径**：platform ⇒ scopeId
 *      必须为空；其余层 ⇒ scopeId 必须为非空字符串。违反一律 `400 FOURLIB_SCOPE_INVALID`（判据 2）。
 *   3. **写响应不回明文 value**（只回身份五元组 + label + 时间戳）；读响应才带 value —— 读接口不给正文
 *      就没有存在意义，写接口回显正文只会把密文/长文多铺一遍日志。
 *   4. **读走 `FourLibService.merge(ctx)` 后按层过滤**：service 没有暴露 `list`/`get`（fourlib.service.ts
 *      本批禁碰），`merge` 是服务层唯一的读入口。限制是"只能读自己的层 + platform 层"：
 *      请求的 `(scope, scopeId)` 必须等于主体自身的层，否则 `403 FORBIDDEN`。管理员跨层只读台账走
 *      `adminOverview()`，不在本端点。
 *   5. **不加 version 断言、不暴露 id**：表里没有 version 列（001），重复写入靠 `updated_at = now()`
 *      （pg-provider.ts:84）体现，所以响应只带 `createdAt`/`updatedAt`，判据 3 用它们证明"行数不变 + 时间前移"。
 *
 * B36-I07（issue #410）在此之上补四件事，**判权一律落在控制器层**：
 *   6. **读写按 `org:read` / `org:write` 判**（复用 B35 成员面的两个原子词，不自造 `fourlib:*` 词表）：
 *      `GET` 要 `org:read`，`POST` 要 `org:write`，缺则 `403 TOKEN_SCOPE_MISMATCH`（与 members 同码）。
 *      **fail-closed**：主体没有 `scopes`（装配侧没透传 / 端口没给）一律当"无 scope"拒绝，不是放行。
 *   7. **platform 层写入同样要 `org:write`**：`ownership.ts` 的 `assertWriteOwnership` 没有 platform 分支
 *      （任意已认证主体都能写公共层），而它不在本条白名单——所以这条闸只能落在这里，且必须覆盖
 *      `scope='platform'`（POST 一律要 `org:write`，天然覆盖，不按层例外）。
 *   8. **写入落审计 1 条**（`action='fourlib.upsert'`，顶层 `orgId`，`payload` 不含明文 value）；
 *      被拒的写入也落（`status='failure'` + `reason`）。审计是旁路：写失败只影响观测，不影响响应。
 *   9. **错误码落 response body**：归属错误按 `error.code` 回 `FOURLIB_NOT_OWNED` /
 *      `FOURLIB_OWNERSHIP_UNREGISTERED`（不再一律塌成 `FORBIDDEN`），客户端才能区分"没权限"与"没登记"。
 *
 * 明确不做的一件事（写进回执）：
 *   - **不实现分页 / 幂等表**：list 单层返回，量级由四库自身规模决定；`Idempotency-Key` 需要幂等表（DDL 别处），
 *     upsert 本身对同身份幂等，重复提交结果一致。
 */

import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuditEventInput } from '../audit/audit.types.js';
import { ORG_CONFIG_PATH_PREFIX, orgConfigError } from '../org/org-config.controller.js';
import type { FourLibService } from './fourlib.service.js';
import {
  FourLibValidationError,
  RESOURCE_TYPES,
  SCOPES,
  type FourLibResource,
  type MergedLayerEntry,
  type ResourceInput,
  type ResourceType,
  type Scope,
  type ScopeContext,
} from './fourlib.types.js';
import { FourLibOwnershipError } from './ownership.js';

/** 路径段：`/v1/orgs/<orgId>/fourlib/resource[/<type>/<scope>/<key>]`。 */
export const FOURLIB_SEGMENT = 'fourlib';
export const FOURLIB_RESOURCE_SEGMENT = 'resource';
/** body 上限：单条 value 是正文/规则文本，256KB 足够；不做流式写。 */
export const FOURLIB_MAX_BODY_BYTES = 256 * 1024;
/** 判据 2 的错误码（与 001 CHECK 同口径的 scope/scopeId 形状错误）。 */
export const FOURLIB_SCOPE_INVALID = 'FOURLIB_SCOPE_INVALID';

/* ───────────────────────────── 鉴权端口 ───────────────────────────── */

/**
 * 令牌主体。`typ` 决定写入上下文的主体来源（见 `contextFromSubject`）：
 * - `user`：`uid` 即 userId，可写 user 层；
 * - `agent`：`uid` 即 assistantId，`ownerUserId` 是其归属用户（assistant 层归属断言要用）；
 * - `service`：平台服务主体，默认只有 platform 层上下文。
 */
export interface FourLibSubject {
  uid: string;
  typ: 'user' | 'service' | 'agent';
  /**
   * 令牌 scope（`mount/route-table.ts` 的 `toControllerScopes()` 翻译后的旧词形态，与 `MountSubject.scopes` 同源）。
   *
   * B36-I07：**可选但 fail-closed** —— 缺省 / 空数组一律当"无 scope"，`GET` / `POST` 全拒。
   * 不能把"装配侧忘了透传"读成"权限无限"：装配错的现场必须是被 403 打出来，而不是悄悄全放开。
   */
  scopes?: readonly string[];
  /** 令牌绑定的组织；`undefined` = 平台服务主体（可跨 org）。 */
  orgId?: string;
  /** agent 令牌的归属用户；user 令牌恒为自身，可缺省。 */
  ownerUserId?: string;
  /** 项目上下文（project 层写入/读取需要）；缺省 = 无项目作用域。 */
  projectId?: string;
}

export type FourLibAuthResult =
  | { ok: true; subject: FourLibSubject }
  | { ok: false; status: 401 | 403; code: 'UNAUTHORIZED' | 'TOKEN_SCOPE_MISMATCH'; message: string };

/** 鉴权端口：真令牌校验器（HS256 + scope + epoch）上线后替换实现，端点逻辑不动。 */
export interface FourLibAuthPort {
  authorize(headers: Record<string, string | undefined>): FourLibAuthResult;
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
 * 演示期实现（fail-closed）：令牌未配置 → 一律 401；比较用常量时间（先比长度，`timingSafeEqual`
 * 长度不等会抛）。与 `staticOrgConfigTokenAuth` / `staticMembersTokenAuth` 同构但**不复用**：
 * 三个端点各自独立换真校验器时互不牵连。
 */
export function staticFourLibTokenAuth(options: {
  token: string | undefined;
  subject: FourLibSubject;
}): FourLibAuthPort {
  const want = typeof options.token === 'string' ? options.token.trim() : '';
  const deny: FourLibAuthResult = { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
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

export interface FourLibHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

export interface FourLibHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** 服务端口：结构上即满足 `FourLibService`；测试可传真实例或桩。 */
export type FourLibServicePort = Pick<FourLibService, 'upsertFor' | 'merge'>;

/* ───────────────────────────── 审计端口 ───────────────────────────── */

/** 写入审计的动作名（判据 3/4 钉死这一个词）。 */
export const FOURLIB_AUDIT_UPSERT_ACTION = 'fourlib.upsert';

/**
 * 审计端口：与 `AuditService.record` 同签名（结构兼容，不依赖 Nest）。
 *
 * 与 `OrgMembersAuditPort`（`org/members.service.ts:211`）是**函数**端口同一手法：直接传 `AuditService`
 * 实例会在 `this.audit(event)` 处抛 TypeError，而下面的 try/catch 会把它静默吞掉（零审计且不报错），
 * 所以装配侧必须显式适配成函数（`mount.module.ts` 的 `audit: (input) => audit.record(input)` 就是这个形状）。
 *
 * 不注入 = 不写审计（未接线），本文件绝不造假的审计实现。
 */
export type FourLibAuditPort = (input: AuditEventInput) => Promise<void>;

export interface FourLibControllerOptions {
  auth: FourLibAuthPort;
  service: FourLibServicePort;
  /** B36-I07：写入审计端口（不注入 = 不写，见 `FourLibAuditPort`）。 */
  audit?: FourLibAuditPort;
  /** 审计写失败时的观测口（业务与响应都不因此失败）。 */
  onAuditError?: (error: Error, input: AuditEventInput) => void;
  maxBodyBytes?: number;
  onError?: (error: Error, context: { phase: 'auth' | 'read' | 'write'; orgId?: string }) => void;
}

function jsonResponse(status: number, payload: unknown): FourLibHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  };
}

/* ───────────────────────────── 路由 ───────────────────────────── */

const ORG_ID_FORBIDDEN = /[\s.]/;

export type FourLibPathMatch =
  | { kind: 'collection'; orgId: string }
  | {
      kind: 'item';
      orgId: string;
      /** 路径段原文（未做枚举校验，由控制器判 400）。 */
      resourceTypeSegment: string;
      scopeSegment: string;
      key: string;
    };

/**
 * 解析路径：只认集合与单条两种形状，**整段**匹配。
 * 尾斜杠与 query 一律剥掉；段数不对、`fourlib` / `resource` 段名不符、段为空一律不命中
 * （`/v1/orgs/a/fourlibX`、`/v1/orgs/a/fourlib/resourceX`、`/v1/orgs/a/fourlib/resource/t/s` 都不命中）。
 * `orgId` 的字符约束由控制器兜（本函数只做结构判定）。
 */
export function matchFourLibPath(path: string): FourLibPathMatch | null {
  const clean = (path.split('?')[0] ?? '').replace(/\/+$/, '');
  const prefix = `${ORG_CONFIG_PATH_PREFIX}/`;
  if (!clean.startsWith(prefix)) return null;
  const parts = clean.slice(prefix.length).split('/');
  if (parts.length !== 3 && parts.length !== 6) return null;
  const [rawOrgId, segment, resourceSegment, rawType, rawScope, rawKey] = parts;
  if (rawOrgId === undefined || rawOrgId === '' || segment !== FOURLIB_SEGMENT) return null;
  if (resourceSegment !== FOURLIB_RESOURCE_SEGMENT) return null;
  let orgId: string;
  try {
    orgId = decodeURIComponent(rawOrgId);
  } catch {
    return null;
  }
  if (parts.length === 3) return { kind: 'collection', orgId };
  if (rawType === undefined || rawType === '' || rawScope === undefined || rawScope === '') return null;
  if (rawKey === undefined || rawKey === '') return null;
  try {
    return {
      kind: 'item',
      orgId,
      resourceTypeSegment: decodeURIComponent(rawType),
      scopeSegment: decodeURIComponent(rawScope),
      key: decodeURIComponent(rawKey),
    };
  } catch {
    return null;
  }
}

function queryOf(path: string): URLSearchParams {
  const index = path.indexOf('?');
  return new URLSearchParams(index === -1 ? '' : path.slice(index + 1));
}

/* ───────────────────────────── 上下文 ───────────────────────────── */

/**
 * 主体 → 四库上下文。租户维度恒取路径 `orgId`（不看 body，body 多带 `orgId` 直接 400）。
 * 写入侧的层与主体不一致由 `upsertFor` 内的 `assertWriteOwnership` 拒绝（403 FORBIDDEN）。
 */
function contextFromSubject(subject: FourLibSubject, orgId: string): ScopeContext {
  const ctx: ScopeContext = { orgId };
  if (subject.typ === 'user') ctx.userId = subject.uid;
  if (subject.typ === 'agent') {
    ctx.assistantId = subject.uid;
    if (subject.ownerUserId !== undefined) ctx.userId = subject.ownerUserId;
  }
  if (subject.projectId !== undefined) ctx.projectId = subject.projectId;
  return ctx;
}

/** 主体在某一层上的自身标识；无该层主体 → null。 */
function ownScopeId(ctx: ScopeContext, scope: Scope): string | null {
  if (scope === 'platform') return null;
  const raw = scope === 'user' ? ctx.userId : scope === 'assistant' ? ctx.assistantId : ctx.projectId;
  const trimmed = (raw ?? '').trim();
  return trimmed === '' ? null : trimmed;
}

/** 读侧可见层：platform 恒可读；其余层必须是主体自身的层（跨层只读走 adminOverview）。 */
function assertLayerVisible(
  subject: FourLibSubject,
  orgId: string,
  scope: Scope,
  scopeId: string | null,
): FourLibHttpResponse | null {
  if (scope === 'platform') return null;
  if (ownScopeId(contextFromSubject(subject, orgId), scope) === scopeId) return null;
  return orgConfigError(403, 'FORBIDDEN', `只能读取自身的 ${scope} 作用域层`, { scope, scopeId });
}

/* ───────────────────────────── 校验 ───────────────────────────── */

function isResourceType(value: string): value is ResourceType {
  return (RESOURCE_TYPES as readonly string[]).includes(value);
}

function isScope(value: string): value is Scope {
  return (SCOPES as readonly string[]).includes(value);
}

/* ───────────────────────────── 判权（B36-I07） ───────────────────────────── */

/**
 * 令牌 scope 判定：与 `org/members.controller.ts:458` 的 `hasScope` 同口径（含 `*` 通配）。
 *
 * **fail-closed**：主体没有 `scopes` 字段（装配侧没透传）→ 一律 false。把"拿不到 scope"当"无限制"
 * 是本条要修的越权口子，不能再留一处。
 */
export function hasFourLibScope(subject: FourLibSubject, scope: string): boolean {
  const scopes = subject.scopes;
  if (scopes === undefined || scopes.length === 0) return false;
  return scopes.includes(scope) || scopes.includes('*');
}

/** 审计 actor 串（`<type>:<id>`，与 `audit.types.ts` 的 `formatAuditActor` 同形）。 */
function actorOf(subject: FourLibSubject): string {
  const id = subject.uid.trim() === '' ? 'unknown' : subject.uid.trim();
  return `${subject.typ}:${id}`;
}

/**
 * 从原始 body 尽力取审计目标，**只给审计用**：不校验、不解析成 `ResourceInput`、**绝不触碰 value**。
 *
 * 存在的理由：判权必须在校验之前（缺权限的坏 body 也该是 403），但被拒写入的审计同样要能说出
 * "想写哪条" —— 只带 `scope` 的话 `payload.key` 恒为 null，"谁试过写公共层的哪条规则"就查不出来。
 * 取不到（坏 JSON / 字段类型不对 / 空串）就对应该字段留 `undefined`，`scope` 回落 `'platform'`。
 */
function auditTargetOf(raw: string): {
  scope: Scope;
  resourceType?: string;
  scopeId?: string;
  key?: string;
} {
  /** 只认非空字符串；其余（数字、对象、空串、缺字段）一律当"没给"，不臆造 `''`。 */
  const textOf = (value: unknown): string | undefined =>
    typeof value === 'string' && value !== '' ? value : undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const body = parsed as Record<string, unknown>;
      const rawScope = textOf(body['scope']);
      const resourceType = textOf(body['resourceType']);
      const scopeId = textOf(body['scopeId']);
      const key = textOf(body['key']);
      return {
        // scope 非法 / 缺失 → 按平台级事件记（与原 `auditScopeOf` 行为一致）
        scope: rawScope !== undefined && isScope(rawScope) ? rawScope : 'platform',
        ...(resourceType === undefined ? {} : { resourceType }),
        ...(scopeId === undefined ? {} : { scopeId }),
        ...(key === undefined ? {} : { key }),
      };
    }
  } catch {
    // 坏 JSON 的 400 由 `parseFourLibUpsertBody` 报，这里只管审计落点
  }
  return { scope: 'platform' };
}

/** 只关心审计落点层的调用方（oversize / 400 分支）继续用这个签名。 */
function auditScopeOf(raw: string): Scope {
  return auditTargetOf(raw).scope;
}

const RESOURCE_TYPES_TEXT = RESOURCE_TYPES.join('/');
const SCOPES_TEXT = SCOPES.join('/');
const UPSERT_KEYS = ['resourceType', 'scope', 'scopeId', 'key', 'value', 'label', 'payload'] as const;

export type FourLibUpsertParse =
  | { ok: true; input: ResourceInput }
  | { ok: false; field: string; message: string; scopeInvalid?: boolean; scope?: string };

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

/**
 * upsert body：只收 `{resourceType, scope, scopeId?, key, value, label?, payload?}`。
 * 多一个键就 400（同 members 口径：收了不认比拒收更坏；`orgId` 只认路径里的）。
 * `scopeId` 形状错误单列 `scopeInvalid`，落到 400 `FOURLIB_SCOPE_INVALID`。
 */
export function parseFourLibUpsertBody(raw: string): FourLibUpsertParse {
  const parsed = parseJsonObject(raw);
  if (!parsed.ok) return { ok: false, field: 'body', message: parsed.error };
  const body = parsed.value;
  const extra = Object.keys(body).filter((key) => !(UPSERT_KEYS as readonly string[]).includes(key));
  if (extra.length > 0) {
    return { ok: false, field: 'body', message: `四库资源只接受 {${UPSERT_KEYS.join(', ')}}，不接受 ${extra.join('/')}` };
  }

  const resourceType = body.resourceType;
  if (typeof resourceType !== 'string' || !isResourceType(resourceType)) {
    return { ok: false, field: 'resourceType', message: `resourceType 只能是 ${RESOURCE_TYPES_TEXT}` };
  }
  const scope = body.scope;
  if (typeof scope !== 'string' || !isScope(scope)) {
    return { ok: false, field: 'scope', message: `scope 只能是 ${SCOPES_TEXT}` };
  }
  const key = body.key;
  if (typeof key !== 'string' || key.trim() === '') {
    return { ok: false, field: 'key', message: 'key 必须是非空字符串' };
  }
  const value = body.value;
  if (typeof value !== 'string') {
    return { ok: false, field: 'value', message: 'value 必须是字符串' };
  }
  const label = body.label;
  if (label !== undefined && typeof label !== 'string') {
    return { ok: false, field: 'label', message: 'label 必须是字符串' };
  }
  const payload = body.payload;
  if (payload !== undefined && (payload === null || typeof payload !== 'object' || Array.isArray(payload))) {
    return { ok: false, field: 'payload', message: 'payload 必须是对象' };
  }

  // scope/scopeId 形状：与 001 `chk_fourlib_scope_id` 同口径（platform ⇒ NULL；其余 ⇒ 非空串）
  const rawScopeId = body.scopeId;
  let scopeId: string | null = null;
  if (scope === 'platform') {
    if (rawScopeId !== undefined && rawScopeId !== null) {
      return {
        ok: false,
        field: 'scopeId',
        scope,
        scopeInvalid: true,
        message: 'platform 作用域不允许携带 scopeId',
      };
    }
  } else {
    if (typeof rawScopeId !== 'string' || rawScopeId.trim() === '') {
      return {
        ok: false,
        field: 'scopeId',
        scope,
        scopeInvalid: true,
        message: `${scope} 作用域必须携带非空 scopeId`,
      };
    }
    scopeId = rawScopeId.trim();
  }

  return {
    ok: true,
    input: {
      resourceType,
      scope,
      scopeId,
      key: key.trim(),
      value,
      ...(label === undefined ? {} : { label }),
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    },
  };
}

type ScopeTarget = { ok: true; scope: Scope; scopeId: string | null } | { ok: false; response: FourLibHttpResponse };

/** query 里的 `(scope, scopeId)`：scope 必填；platform 层不许带非空 scopeId，其余层 scopeId 必填。 */
function resolveScopeTarget(scopeRaw: string | null, scopeIdRaw: string | null): ScopeTarget {
  const scopeText = scopeRaw === null ? '' : scopeRaw.trim();
  if (scopeText === '') {
    return { ok: false, response: orgConfigError(400, 'INVALID_ARGUMENT', 'scope 必填', { field: 'scope' }) };
  }
  if (!isScope(scopeText)) {
    return {
      ok: false,
      response: orgConfigError(400, 'INVALID_ARGUMENT', `scope 只能是 ${SCOPES_TEXT}`, { field: 'scope' }),
    };
  }
  const scope = scopeText;
  const scopeIdText = scopeIdRaw === null ? '' : scopeIdRaw.trim();
  if (scope === 'platform') {
    if (scopeIdText !== '') {
      return {
        ok: false,
        response: orgConfigError(400, FOURLIB_SCOPE_INVALID, 'platform 作用域不允许携带 scopeId', {
          field: 'scopeId',
          scope,
        }),
      };
    }
    return { ok: true, scope, scopeId: null };
  }
  if (scopeIdText === '') {
    return {
      ok: false,
      response: orgConfigError(400, FOURLIB_SCOPE_INVALID, `${scope} 作用域必须携带非空 scopeId`, {
        field: 'scopeId',
        scope,
      }),
    };
  }
  return { ok: true, scope, scopeId: scopeIdText };
}

/* ───────────────────────────── 出参视图 ───────────────────────────── */

/** 写响应视图：身份五元组 + 元数据，**不含 value**（判据 1）。 */
export interface FourLibResourceMeta {
  orgId: string;
  resourceType: ResourceType;
  scope: Scope;
  scopeId: string | null;
  key: string;
  label?: string;
  createdAt: string;
  updatedAt: string;
}

/** 读响应视图：元数据 + 正文（读接口不给正文没有意义）。 */
export interface FourLibReadView extends FourLibResourceMeta {
  value: string;
  payload?: Record<string, unknown>;
}

function metaOf(resource: FourLibResource, orgId: string): FourLibResourceMeta {
  return {
    orgId: resource.orgId ?? orgId,
    resourceType: resource.resourceType,
    scope: resource.scope,
    scopeId: resource.scopeId,
    key: resource.key,
    ...(resource.label === undefined ? {} : { label: resource.label }),
    createdAt: resource.createdAt,
    updatedAt: resource.updatedAt,
  };
}

function readViewOf(resource: FourLibResource, orgId: string): FourLibReadView {
  return {
    ...metaOf(resource, orgId),
    value: resource.value,
    ...(resource.payload === undefined ? {} : { payload: resource.payload }),
  };
}

/* ───────────────────────────── 控制器 ───────────────────────────── */

export class FourLibController {
  readonly maxBodyBytes: number;

  constructor(private readonly options: FourLibControllerOptions) {
    this.maxBodyBytes = options.maxBodyBytes ?? FOURLIB_MAX_BODY_BYTES;
  }

  async handleHttp(request: FourLibHttpRequest): Promise<FourLibHttpResponse> {
    const method = (request.method ?? 'GET').toUpperCase();
    const matched = matchFourLibPath(request.path);
    if (matched === null) return orgConfigError(404, 'NOT_FOUND', '路由不存在');

    const allowed =
      (matched.kind === 'collection' && (method === 'GET' || method === 'POST')) ||
      (matched.kind === 'item' && method === 'GET');
    if (!allowed) {
      // 契约无 405，与 I21 / 成员端点同口径回 NOT_FOUND
      return orgConfigError(404, 'NOT_FOUND', '路由或方法不支持');
    }

    const auth = this.options.auth.authorize(request.headers);
    if (!auth.ok) {
      this.notify(new Error(`fourlib 鉴权失败：${auth.code}`), { phase: 'auth' });
      return orgConfigError(auth.status, auth.code, auth.message);
    }
    const subject = auth.subject;
    if (subject.uid.trim() === '') {
      return orgConfigError(401, 'UNAUTHORIZED', '缺少主体');
    }

    const { orgId } = matched;
    if (subject.orgId !== undefined && subject.orgId !== orgId) {
      return orgConfigError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId });
    }
    if (orgId === '' || ORG_ID_FORBIDDEN.test(orgId)) {
      return orgConfigError(400, 'INVALID_ARGUMENT', 'orgId 不能含空白或点号', { field: 'orgId' });
    }

    // B36-I07 判权（fail-closed）：写要 `org:write`、读要 `org:read`，判在控制器层而不是只靠挂载侧。
    // 挂载层（`route-table.ts:117-119`）取的是**读级别** `org:read`，写级别必须由这里补上；
    // platform 层写入也走这道闸（`ownership.ts:231-292` 无 platform 分支，且不在本条白名单）。
    const write = matched.kind === 'collection' && method === 'POST';
    const required = write ? 'org:write' : 'org:read';
    if (!hasFourLibScope(subject, required)) {
      if (write) {
        // 判据 4：被拒的写入也落审计（status='failure'），否则"谁试过写公共层"完全无痕。
        // 判权先于解析，所以这里用 `auditTargetOf` 从**原始 body** 尽力取目标（不校验、不碰 value）：
        // 只带 scope 会让 `payload.key` 恒为 null，"想写哪条"无从查证。
        await this.recordUpsert(subject, orgId, {
          ...auditTargetOf(request.body ?? ''),
          status: 'failure',
          reason: 'TOKEN_SCOPE_MISMATCH',
        });
      }
      return this.scopeMismatch(subject, required);
    }

    if (matched.kind === 'item') return this.handleGetOne(subject, orgId, matched, request.path);
    if (method === 'POST') return this.handleUpsert(subject, orgId, request);
    return this.handleList(subject, orgId, request.path);
  }

  /** `403 TOKEN_SCOPE_MISMATCH`（与 members 同码）；`details` 带 required/have，便于客户端自查。 */
  private scopeMismatch(subject: FourLibSubject, required: string): FourLibHttpResponse {
    const have = [...(subject.scopes ?? [])];
    const message =
      subject.scopes === undefined
        ? `令牌 scope 未透传（装配缺口），${required} 一律拒绝`
        : `令牌 scope 不含 ${required}`;
    return orgConfigError(403, 'TOKEN_SCOPE_MISMATCH', message, { required, have });
  }

  /** 判据 1 / 2 / 3：解析 → 校验 → `upsertFor`（归属断言在 service 内）；成功与被拒都落审计（判据 3 / 4）。 */
  private async handleUpsert(
    subject: FourLibSubject,
    orgId: string,
    request: FourLibHttpRequest,
  ): Promise<FourLibHttpResponse> {
    const startedAt = Date.now();
    const raw = request.body ?? '';
    const oversize = this.checkBodySize(request);
    if (oversize !== null) {
      await this.recordUpsert(subject, orgId, {
        scope: auditScopeOf(raw),
        status: 'failure',
        reason: 'INVALID_ARGUMENT',
        startedAt,
      });
      return oversize;
    }
    const parsed = parseFourLibUpsertBody(raw);
    if (!parsed.ok) {
      const response =
        parsed.scopeInvalid === true
          ? orgConfigError(400, FOURLIB_SCOPE_INVALID, parsed.message, {
              field: parsed.field,
              ...(parsed.scope === undefined ? {} : { scope: parsed.scope }),
            })
          : orgConfigError(400, 'INVALID_ARGUMENT', parsed.message, { field: parsed.field });
      await this.recordUpsert(subject, orgId, {
        // 解析失败时层不一定已知：审计只认 body 里那个合法词，取不到按平台级事件记
        scope: auditScopeOf(raw),
        status: 'failure',
        reason: parsed.scopeInvalid === true ? FOURLIB_SCOPE_INVALID : 'INVALID_ARGUMENT',
        startedAt,
      });
      return response;
    }
    const target = parsed.input;
    try {
      const saved = await this.options.service.upsertFor(contextFromSubject(subject, orgId), {
        ...target,
        orgId,
      });
      // 审计先于响应：写入已落库，留痕不能等（审计失败只丢观测，不改响应 —— 见 `recordUpsert`）
      await this.recordUpsert(subject, orgId, {
        scope: target.scope,
        scopeId: target.scopeId,
        resourceType: target.resourceType,
        key: target.key,
        status: 'success',
        startedAt,
      });
      // 201：upsert 语义（同身份覆盖也算写入成功），判据 1 钉死 201
      return jsonResponse(201, metaOf(saved, orgId));
    } catch (error) {
      await this.recordUpsert(subject, orgId, {
        scope: target.scope,
        scopeId: target.scopeId,
        resourceType: target.resourceType,
        key: target.key,
        status: 'failure',
        reason: error instanceof FourLibOwnershipError ? error.code : 'UPSTREAM_UNAVAILABLE',
        startedAt,
      });
      return this.handleServiceError(error, { phase: 'write', orgId });
    }
  }

  /** 判据 4：list 必须带 resourceType + scope；非 platform 必须带 scopeId。 */
  private async handleList(
    subject: FourLibSubject,
    orgId: string,
    path: string,
  ): Promise<FourLibHttpResponse> {
    const query = queryOf(path);
    const resourceTypeRaw = query.get('resourceType');
    const resourceTypeText = resourceTypeRaw === null ? '' : resourceTypeRaw.trim();
    if (resourceTypeText === '') {
      return orgConfigError(400, 'INVALID_ARGUMENT', 'resourceType 必填', { field: 'resourceType' });
    }
    if (!isResourceType(resourceTypeText)) {
      return orgConfigError(400, 'INVALID_ARGUMENT', `resourceType 只能是 ${RESOURCE_TYPES_TEXT}`, {
        field: 'resourceType',
      });
    }
    const target = resolveScopeTarget(query.get('scope'), query.get('scopeId'));
    if (!target.ok) return target.response;

    const denied = assertLayerVisible(subject, orgId, target.scope, target.scopeId);
    if (denied !== null) return denied;

    try {
      const merged = await this.options.service.merge(
        resourceTypeText,
        contextFromSubject(subject, orgId),
      );
      const scope = target.scope;
      const rows = merged.entries
        .map((entry) => entry.layers.find((layer) => layer.scope === scope))
        .filter((layer): layer is MergedLayerEntry => layer !== undefined)
        .map((layer) => layer.resource)
        .sort((a, b) => a.key.localeCompare(b.key));
      return jsonResponse(200, {
        orgId,
        resourceType: resourceTypeText,
        scope,
        scopeId: target.scopeId,
        total: rows.length,
        items: rows.map((row) => readViewOf(row, orgId)),
      });
    } catch (error) {
      return this.handleServiceError(error, { phase: 'read', orgId });
    }
  }

  /** 单条读取：路径给定 type/scope/key，scopeId 走 query（非 platform 必填）。 */
  private async handleGetOne(
    subject: FourLibSubject,
    orgId: string,
    matched: Extract<FourLibPathMatch, { kind: 'item' }>,
    path: string,
  ): Promise<FourLibHttpResponse> {
    if (!isResourceType(matched.resourceTypeSegment)) {
      return orgConfigError(400, 'INVALID_ARGUMENT', `resourceType 只能是 ${RESOURCE_TYPES_TEXT}`, {
        field: 'resourceType',
      });
    }
    if (!isScope(matched.scopeSegment)) {
      return orgConfigError(400, 'INVALID_ARGUMENT', `scope 只能是 ${SCOPES_TEXT}`, { field: 'scope' });
    }
    const query = queryOf(path);
    const target = resolveScopeTarget(matched.scopeSegment, query.get('scopeId'));
    if (!target.ok) return target.response;

    const key = matched.key.trim();
    if (key === '') {
      return orgConfigError(400, 'INVALID_ARGUMENT', 'key 不能为空', { field: 'key' });
    }

    const denied = assertLayerVisible(subject, orgId, target.scope, target.scopeId);
    if (denied !== null) return denied;

    try {
      const merged = await this.options.service.merge(
        matched.resourceTypeSegment,
        contextFromSubject(subject, orgId),
      );
      const scope = target.scope;
      const entry = merged.entries.find((item) => item.key === key);
      const row = entry?.layers.find((layer) => layer.scope === scope)?.resource;
      if (row === undefined) {
        return orgConfigError(404, 'NOT_FOUND', '资源不存在', {
          resourceType: matched.resourceTypeSegment,
          scope,
          scopeId: target.scopeId,
          key,
        });
      }
      return jsonResponse(200, readViewOf(row, orgId));
    } catch (error) {
      return this.handleServiceError(error, { phase: 'read', orgId });
    }
  }

  private checkBodySize(request: FourLibHttpRequest): FourLibHttpResponse | null {
    const raw = request.body ?? '';
    if (Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes) {
      return orgConfigError(400, 'INVALID_ARGUMENT', `body 超过上限 ${this.maxBodyBytes} 字节`, {
        field: 'body',
      });
    }
    return null;
  }

  /**
   * 归属/校验错误 → 契约词表内的 403/400；存储层炸了 → 503（不把 SQL 原文透出去）。
   *
   * B36-I07 判据 6：归属类错误的 `Error.code`（`FOURLIB_NOT_OWNED` / `FOURLIB_OWNERSHIP_UNREGISTERED`）
   * **必须落 response body 的 `error.code`**。原先一律塌成 `403 FORBIDDEN`，码只活在 `Error.code` 里，
   * 客户端无法区分"不属于你"（重试无用）与"未登记"（可对账补登记）—— 那是两种完全不同的处置。
   */
  private handleServiceError(
    error: unknown,
    context: { phase: 'read' | 'write'; orgId?: string },
  ): FourLibHttpResponse {
    const err = error instanceof Error ? error : new Error(String(error));
    this.notify(err, context);
    if (error instanceof FourLibOwnershipError) {
      return orgConfigError(403, error.code, error.message, {
        reason: error.reason,
        kind: error.subject.kind,
        subjectId: error.subject.subjectId,
      });
    }
    if (error instanceof FourLibValidationError) {
      return orgConfigError(400, 'INVALID_ARGUMENT', error.message, {
        ...(error.field === undefined ? {} : { field: error.field }),
      });
    }
    return orgConfigError(503, 'UPSTREAM_UNAVAILABLE', '四库数据暂不可用，稍后重试');
  }

  /**
   * 写入审计（判据 3 / 4）：一次写入对应**至多 1 条** `action='fourlib.upsert'`。
   *
   * 三条铁律：
   *   - **顶层 `orgId`**：`audit_events.org_id` 只认显式入参（B35-I05 口径），不从 payload 反推；
   *   - **payload 不含明文 value**：001 的 `value` 是 TEXT 明文列，落审计等于再铺一遍正文；
   *   - **审计失败不影响响应**：端口抛错只走 `onAuditError`（未接就是没有），不把写请求变成 503 ——
   *     与 `org/members.service.ts` 的 `writeAudit` 同口径。
   */
  private async recordUpsert(
    subject: FourLibSubject,
    orgId: string,
    detail: {
      scope: Scope;
      status: 'success' | 'failure';
      scopeId?: string | null;
      resourceType?: string;
      key?: string;
      reason?: string;
      startedAt?: number;
    },
  ): Promise<void> {
    const audit = this.options.audit;
    if (audit === undefined) return;
    const event: AuditEventInput = {
      actor: actorOf(subject),
      scope: detail.scope,
      action: FOURLIB_AUDIT_UPSERT_ACTION,
      orgId,
      status: detail.status,
      ...(detail.resourceType === undefined ? {} : { resourceType: detail.resourceType }),
      ...(detail.key === undefined ? {} : { resourceId: `${detail.resourceType ?? 'resource'}:${detail.key}` }),
      ...(detail.startedAt === undefined ? {} : { latencyMs: Math.max(0, Date.now() - detail.startedAt) }),
      payload: {
        resourceType: detail.resourceType ?? null,
        scope: detail.scope,
        scopeId: detail.scopeId ?? null,
        key: detail.key ?? null,
        ...(detail.reason === undefined ? {} : { reason: detail.reason }),
      },
    };
    try {
      await audit(event);
    } catch (error) {
      this.notifyAuditError(error instanceof Error ? error : new Error(String(error)), event);
    }
  }

  private notifyAuditError(error: Error, input: AuditEventInput): void {
    try {
      this.options.onAuditError?.(error, input);
    } catch {
      // 观测自己炸了不能拖垮响应
    }
  }

  private notify(error: Error, context: { phase: 'auth' | 'read' | 'write'; orgId?: string }): void {
    try {
      this.options.onError?.(error, context);
    } catch {
      // 观测自己炸了不能拖垮响应
    }
  }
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
export function createFourLibNodeHandler(
  controller: FourLibController,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase();
      let body = '';
      try {
        if (method === 'POST') {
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
