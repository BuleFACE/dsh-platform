/**
 * B29-I16 · agent 注册与查询（契约 §3.1-A3）：
 *   `POST /v1/agents` → `201 {agentId, name, orgId, status:"active", createdAt}`
 *   `GET  /v1/agents?orgId=&status=` → §1.5 分页
 *
 * 契约与表的两处差异（都按"最小偏差 + 记账"处理，见回执 §五）：
 *   1. 请求是 `{name, orgId, description}`，而 `agent_identity` 表是
 *      `display_name / responsible_id`（**没有 description 列**）。→ `name` 落 `display_name`；
 *      `description` **校验后在入口丢弃**（不落库就没有"我存了"的错觉，回执写明）。
 *   2. `responsible_id` 是 NOT NULL，契约里没有这个字段。→ **取令牌主体 `sub`**（谁建谁负责），
 *      与 I25 的 `createdBy` 同一口径：由调用方指定的"负责人"等于把问责关系交给客户端。
 *
 * B30-I19 增量（agent ↔ preset 最小绑定）：
 *   - `POST /v1/agents` 接受可选 `presetId`：给了就先查 `preset` 存在性，不存在回 `404 PRESET_NOT_FOUND`
 *     （与 `GET /v1/presets/:id` 同一错误码口径）；存在则落 `agent_identity.preset_id`。
 *   - `GET /v1/agents/:id` 详情视图回带 `presetId`（未绑定为 `null`）；列表项视图仍不带。
 *   - 本条只做"能绑、能读、能渲染"；组织 / 权限 / 多预设绑定语义归 B31，本条不做权限模型。
 *
 * 另外两点：
 *   - `agent 令牌的 sub 即 agentId、typ=agent`（契约 A3 末句）是**签发侧**的事（I14/I15），
 *     本端点只负责"注册"这一半；令牌账本条不碰。
 *   - 仓储 `listAgents(orgId, {status, limit})` **只有 limit、没有 cursor**，且默认 100。
 *     本条用 `AGENT_SCAN_LIMIT = 1000` 一次取回再在内存里做 cursor 分页；超过 1000 个 agent 的组织
 *     分页会截断（回执 §五-3 登记为 B30 债务）。
 *
 * B36-I03 增量（补偿式归属登记，**不是事务**）：
 *   identity 在库 `dsh`（`createSessionPgPool`），四库归属在库 `dsh_fourlib`
 *   （`createFourLibPgPool`），两个连接池指向不同数据库，**跨库没有本地事务**。
 *   因此这里只有补偿式一致性，没有“同事务提交”：
 *   1. `repository.createAgent` 成功后调用可选的 `ownership.registerAssistant(uid, agentId)`；
 *   2. 登记抛错 → 立刻 `setAgentStatus(agentId,'retired')` 把 agent 置废，并落审计 `status=failure` 带 code；
 *   3. 补偿（置 retired）也抛错 → 返回 `503` + `AGENT_ORPHANED` 并落审计，**绝不静默 201**；
 *   4. 未注入 `ownership` 时维持既有行为（无归属登记），装配接线不在本条白名单内。
 */

import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuditEventInput } from '../audit/audit.types.js';
import {
  AGENT_STATUSES,
  type AgentIdentity,
  type AgentStatus,
  IdentityConflictError,
  type IdentityRepository,
  canTransitionAgent,
  isAgentStatus,
} from './identity.repository.js';

export const AGENTS_PATH = '/v1/agents';
export const AGENT_MAX_BODY_BYTES = 16 * 1024;
export const AGENT_MAX_LIMIT = 200;
export const AGENT_DEFAULT_LIMIT = 50;
/** 仓储 `listAgents` 的 limit 是"取多少条"，这里给足再在内存里分页（B30 应下推 SQL）。 */
export const AGENT_SCAN_LIMIT = 1000;
export const AGENT_NAME_MAX_LENGTH = 64;

export type AgentRoute = { kind: 'collection' } | { kind: 'item'; agentId: string };

/** 认两种形状：`/v1/agents` 与 `/v1/agents/:agentId`；其余（多级段、兄弟路径）一律 null。 */
export function matchAgentRoute(clean: string): AgentRoute | null {
  if (clean === AGENTS_PATH) return { kind: 'collection' };
  if (!clean.startsWith(`${AGENTS_PATH}/`)) return null;
  const rest = clean.slice(AGENTS_PATH.length + 1);
  if (rest === '' || rest.includes('/')) return null;
  return { kind: 'item', agentId: decodeURIComponent(rest) };
}

/* ───────────────────────────── 鉴权端口 ───────────────────────────── */

export interface AgentSubject {
  uid: string;
  orgId?: string;
  scopes: string[];
  typ: 'user' | 'service' | 'agent';
}

export type AgentAuthResult =
  | { ok: true; subject: AgentSubject }
  | { ok: false; status: 401 | 403; code: 'UNAUTHORIZED' | 'TOKEN_SCOPE_MISMATCH'; message: string };

export interface AgentAuthPort {
  authorize(headers: Record<string, string | undefined>): AgentAuthResult;
}

/* ─────────────────────── B36-I03 归属登记 / 审计端口 ─────────────────────── */

/** 归属登记失败、且补偿已把 agent 置 retired 时的错误码（可重试创建）。 */
export const AGENT_OWNERSHIP_REGISTER_FAILED = 'AGENT_OWNERSHIP_REGISTER_FAILED';
/** 归属登记与补偿退役**都**失败：agent 处于孤儿态，必须人工对账。 */
export const AGENT_ORPHANED = 'AGENT_ORPHANED';

/**
 * 归属登记端口（`fourlib/ownership.ts` 的 `OwnershipRegistry.registerAssistant` 同形）。
 *
 * 为什么是可选依赖：identity 与四库分属两个库，装配侧是否把四库归属注册表接进来由
 * 部署形态决定；缺省时本端点维持既有行为，不因未接线而构造失败。
 * `orgId` 是可选第三参：四库注册表在构造时按实例绑定组织（`PgOwnershipRegistry`），
 * 传了也只会被 2 参实现忽略；但适配器 / 测试桩可据此断言落库组织。
 */
export interface AgentOwnershipPort {
  registerAssistant(userId: string, assistantId: string, orgId?: string): Promise<void>;
}

/** 审计端口（`AuditService.record` 同形）：登记失败与孤儿态都要留痕，且审计自爆不拖垮响应。 */
export interface AgentAuditPort {
  record(event: AuditEventInput): Promise<void> | void;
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

/** 演示期实现（fail-closed）；平台令牌（HS256/ES256 + scope + epoch）是 I14/I15/I17 的活。 */
export function staticAgentTokenAuth(options: { token: string | undefined; subject: AgentSubject }): AgentAuthPort {
  const want = typeof options.token === 'string' ? options.token.trim() : '';
  return {
    authorize(headers) {
      if (want === '') return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
      const provided = bearerOf(headers);
      if (provided === undefined || provided === '' || provided.length !== want.length) {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
      }
      if (!timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(want, 'utf8'))) {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
      }
      return { ok: true, subject: options.subject };
    },
  };
}

/* ───────────────────────────── HTTP 形状 ───────────────────────────── */

export interface AgentHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

export interface AgentHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface AgentControllerOptions {
  auth: AgentAuthPort;
  repository: Pick<IdentityRepository, 'createAgent' | 'listAgents' | 'getAgent' | 'setAgentStatus'>;
  /**
   * 预设存在性探针（B30-I19）：`presetId` 给定时先验存在性，不存在 → 404 `PRESET_NOT_FOUND`。
   * 由装配侧注入 `PresetRepository.get` 的薄封装；缺省时不做存在性校验（保留既有调用方口径）。
   */
  presetExists?: (presetId: string) => Promise<boolean>;
  /**
   * B36-I03：归属登记端口。缺省 = 不登记（保持既有装配口径）；接线后创建成功即登记，
   * 失败走补偿（置 retired + 审计），补偿失败回 503 `AGENT_ORPHANED`。
   */
  ownership?: AgentOwnershipPort;
  /** B36-I03：审计端口（可选）。登记失败 / 孤儿态各落一条 `status=failure` 事件。 */
  audit?: AgentAuditPort;
  maxBodyBytes?: number;
  onError?: (error: Error, context: { phase: 'auth' | 'create' | 'list' | 'get' | 'patch' | 'delete' | 'ownership' }) => void;
}

function jsonResponse(status: number, payload: unknown): AgentHttpResponse {
  return { status, headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(payload) };
}

/** 契约 §1.3 错误信封。 */
export function agentError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): AgentHttpResponse {
  return jsonResponse(status, { error: { code, message, ...(details === undefined ? {} : { details }) } });
}

/** 时间归一（§7.1）：仓储 `createdAt` 是 `Date.toString()`，出参必须是毫秒 ISO。 */
export function toIso(value: string | Date | null | undefined, field: string): string {
  if (value === null || value === undefined || value === '') {
    throw new Error(`agent：${field} 为空，无法归一成 ISO`);
  }
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) throw new Error(`agent：${field} 不是合法时刻（${String(value)}）`);
  return new Date(ms).toISOString();
}

/* ───────────────────────────── 出参 ───────────────────────────── */

/** 契约 A3 的响应形状：`name`（不是 `displayName`），不含 `responsibleId`。 */
export interface AgentView {
  agentId: string;
  name: string;
  orgId: string;
  status: AgentStatus;
  createdAt: string;
}

export function toAgentView(agent: AgentIdentity): AgentView {
  return {
    agentId: agent.agentId,
    name: agent.displayName,
    orgId: agent.orgId,
    status: agent.status,
    createdAt: toIso(agent.createdAt, 'createdAt'),
  };
}

/**
 * 详情视图（`GET /v1/agents/:id`）：比列表项多回 `responsibleId`（I07 `dsh agent show` 解析该键）
 * 与 `presetId`（B30-I19；未绑定为 `null`）。字段名对齐 I07 CLI / I08 SDK 既有解析。
 */
export interface AgentDetailView {
  agentId: string;
  name: string;
  orgId: string;
  responsibleId: string;
  status: AgentStatus;
  presetId: string | null;
  createdAt: string;
}

export function toAgentDetailView(agent: AgentIdentity): AgentDetailView {
  return {
    agentId: agent.agentId,
    name: agent.displayName,
    orgId: agent.orgId,
    responsibleId: agent.responsibleId,
    status: agent.status,
    presetId: agent.presetId,
    createdAt: toIso(agent.createdAt, 'createdAt'),
  };
}

/* ───────────────────────────── body / query ───────────────────────────── */

export interface AgentCreateBody {
  name: string;
  orgId: string | null;
  /** 契约里有、库里没有：校验通过后丢弃（回执 §五-1）。 */
  description: string;
  /** B30-I19：可选绑定预设；`null` = 不绑定。 */
  presetId: string | null;
}

export type AgentBodyParse = { ok: true; body: AgentCreateBody } | { ok: false; field: string; message: string };

export function parseAgentCreateBody(raw: string): AgentBodyParse {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: false, field: 'body', message: 'body 不能为空' };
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
  if (typeof name !== 'string' || name.trim() === '') return { ok: false, field: 'name', message: 'name 必填且不能为空' };
  if (name.trim().length > AGENT_NAME_MAX_LENGTH) {
    return { ok: false, field: 'name', message: `name 最多 ${String(AGENT_NAME_MAX_LENGTH)} 字` };
  }

  const orgId = obj.orgId;
  if (orgId !== undefined && orgId !== null && typeof orgId !== 'string') {
    return { ok: false, field: 'orgId', message: 'orgId 必须是字符串或 null' };
  }
  if (typeof orgId === 'string' && (orgId.trim() === '' || /[\s.]/.test(orgId))) {
    return { ok: false, field: 'orgId', message: 'orgId 不能为空、不能含空白或点号' };
  }

  const description = obj.description ?? '';
  if (typeof description !== 'string') return { ok: false, field: 'description', message: 'description 必须是字符串' };
  if (description.length > 500) return { ok: false, field: 'description', message: 'description 最多 500 字' };

  let presetId: string | null = null;
  const presetRaw = obj.presetId;
  if (presetRaw !== undefined && presetRaw !== null) {
    if (typeof presetRaw !== 'string' || presetRaw.trim() === '') {
      return { ok: false, field: 'presetId', message: 'presetId 必须是非空字符串或 null' };
    }
    presetId = presetRaw.trim();
  }

  return {
    ok: true,
    body: { name: name.trim(), orgId: typeof orgId === 'string' ? orgId : null, description, presetId },
  };
}

export type AgentStatusBodyParse =
  | { ok: true; body: { status: AgentStatus } }
  | { ok: false; field: string; message: string };

/**
 * PATCH `/v1/agents/:id` 请求体：只认 `{status}`；取值必须落在三态内。
 * 非法迁移由控制器对照状态机再判 409（`AGENT_STATUS_TRANSITION_INVALID`）。
 */
export function parseAgentStatusBody(raw: string): AgentStatusBodyParse {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: false, field: 'body', message: 'body 不能为空' };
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
  if (!isAgentStatus(obj.status)) {
    return { ok: false, field: 'status', message: `status 只能是 ${AGENT_STATUSES.join(' / ')}` };
  }
  return { ok: true, body: { status: obj.status } };
}

export interface AgentListQuery {
  orgId: string;
  status?: AgentStatus;
  limit: number;
  cursor: string | null;
}

export type AgentQueryParse = { ok: true; query: AgentListQuery } | { ok: false; code: string; message: string };

export function parseAgentListQuery(rawQuery: string | undefined): AgentQueryParse {
  const params = new URLSearchParams(rawQuery ?? '');
  const orgId = (params.get('orgId') ?? '').trim();
  if (orgId === '') return { ok: false, code: 'INVALID_ARGUMENT', message: 'orgId 必填' };
  if (/[\s.]/.test(orgId)) return { ok: false, code: 'INVALID_ARGUMENT', message: 'orgId 不能含空白或点号' };

  const statusRaw = (params.get('status') ?? '').trim();
  let status: AgentStatus | undefined;
  if (statusRaw !== '') {
    if (!isAgentStatus(statusRaw)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `status 只能是 ${AGENT_STATUSES.join(' / ')}` };
    }
    status = statusRaw;
  }

  const limitRaw = params.get('limit');
  let limit = AGENT_DEFAULT_LIMIT;
  if (limitRaw !== null && limitRaw.trim() !== '') {
    const parsedLimit = Number(limitRaw);
    if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
      return { ok: false, code: 'INVALID_LIMIT', message: 'limit 必须是正整数' };
    }
    limit = Math.min(parsedLimit, AGENT_MAX_LIMIT);
  }

  const cursorRaw = params.get('cursor');
  return {
    ok: true,
    query: {
      orgId,
      ...(status === undefined ? {} : { status }),
      limit,
      cursor: cursorRaw === null || cursorRaw.trim() === '' ? null : cursorRaw.trim(),
    },
  };
}

/* ───────────────────────────── cursor ───────────────────────────── */

/** 仓储 `listAgents` 顺序是 `created_at DESC, agent_id DESC`，cursor 必须同序。 */
export function encodeAgentCursor(agent: AgentIdentity): string {
  return Buffer.from(`${toIso(agent.createdAt, 'createdAt')}\u001f${agent.agentId}`, 'utf8').toString('base64url');
}

export function decodeAgentCursor(cursor: string): { createdAt: string; agentId: string } | null {
  try {
    const text = Buffer.from(cursor, 'base64url').toString('utf8');
    const index = text.indexOf('\u001f');
    if (index <= 0) return null;
    const createdAt = text.slice(0, index);
    const agentId = text.slice(index + 1);
    if (agentId === '' || !Number.isFinite(new Date(createdAt).getTime())) return null;
    return { createdAt, agentId };
  } catch {
    return null;
  }
}

function isAfterDesc(a: { createdAt: string; agentId: string }, b: { createdAt: string; agentId: string }): boolean {
  const left = new Date(a.createdAt).getTime();
  const right = new Date(b.createdAt).getTime();
  if (left !== right) return left < right;
  return a.agentId < b.agentId;
}

/* ───────────────────────────── 控制器 ───────────────────────────── */

export class AgentController {
  readonly maxBodyBytes: number;

  constructor(private readonly options: AgentControllerOptions) {
    this.maxBodyBytes = options.maxBodyBytes ?? AGENT_MAX_BODY_BYTES;
    // 词表闸门：装配期就炸，别等到某个请求 403 得莫名其妙
    assertAgentScopeInVocabulary();
  }

  async handleHttp(request: AgentHttpRequest): Promise<AgentHttpResponse> {
    const method = (request.method ?? 'GET').toUpperCase();
    const clean = (request.path.split('?')[0] ?? '').replace(/\/+$/, '');
    const route = matchAgentRoute(clean);
    if (route === null) return agentError(404, 'NOT_FOUND', '路由不存在');

    const auth = this.options.auth.authorize(request.headers);
    if (!auth.ok) {
      this.notify(new Error(`agent 鉴权失败：${auth.code}`), { phase: 'auth' });
      return agentError(auth.status, auth.code, auth.message);
    }
    const subject = auth.subject;

    if (route.kind === 'collection' && method === 'POST') return this.handleCreate(request, subject);
    if (route.kind === 'collection' && method === 'GET') return this.handleList(request, subject);
    if (route.kind === 'item' && method === 'GET') return this.handleGet(route.agentId, subject);
    if (route.kind === 'item' && method === 'PATCH') return this.handlePatch(route.agentId, request, subject);
    if (route.kind === 'item' && method === 'DELETE') return this.handleDelete(route.agentId, subject);
    // 契约 §5 无 405：与 I21/I23/I25/I37 口径一致按 NOT_FOUND 回
    return agentError(404, 'NOT_FOUND', `不支持 ${method} ${clean}`);
  }

  private async handleCreate(request: AgentHttpRequest, subject: AgentSubject): Promise<AgentHttpResponse> {
    if (!hasAgentScope(subject)) {
      return agentError(403, 'TOKEN_SCOPE_MISMATCH', `令牌 scope 不覆盖 ${AGENT_SCOPE}`);
    }
    const raw = request.body ?? '';
    if (Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes) {
      return agentError(400, 'INVALID_ARGUMENT', `body 超过上限 ${this.maxBodyBytes} 字节`, { field: 'body' });
    }
    const parsed = parseAgentCreateBody(raw);
    if (!parsed.ok) return agentError(400, 'INVALID_ARGUMENT', parsed.message, { field: parsed.field });
    const body = parsed.body;

    // 跨 org：令牌绑了组织就不许替别的组织注册 agent（§3.2-B1 同款口径，403 不 404）
    if (subject.orgId !== undefined && body.orgId !== null && body.orgId !== subject.orgId) {
      return agentError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId: body.orgId });
    }
    // orgId 缺省 → 落到令牌绑定组织；都没有（服务主体且未指定）→ 400：agent 必须挂在某个组织下
    const targetOrgId = body.orgId ?? subject.orgId ?? null;
    if (targetOrgId === null) {
      return agentError(400, 'INVALID_ARGUMENT', 'orgId 必填（或使用绑定组织的令牌）', { field: 'orgId' });
    }

    // B30-I19：绑定预设先验存在性；不存在回 404 PRESET_NOT_FOUND（与 GET /v1/presets/:id 同码）。
    if (body.presetId !== null) {
      const exists = this.options.presetExists === undefined ? true : await this.options.presetExists(body.presetId);
      if (!exists) {
        return agentError(404, 'PRESET_NOT_FOUND', `预设不存在（${body.presetId}）`, { presetId: body.presetId });
      }
    }

    let created: AgentIdentity;
    try {
      created = await this.options.repository.createAgent({
        orgId: targetOrgId,
        displayName: body.name,
        // responsibleId 取令牌主体：谁建谁负责（契约里没有该字段，见文件头）
        responsibleId: subject.uid,
        ...(body.presetId === null ? {} : { presetId: body.presetId }),
      });
    } catch (error) {
      if (error instanceof IdentityConflictError) {
        return agentError(409, 'CONFLICT', 'agent 已存在', { orgId: targetOrgId, name: body.name });
      }
      this.notify(asError(error), { phase: 'create' });
      return agentError(503, 'UPSTREAM_UNAVAILABLE', 'agent 注册失败，稍后重试');
    }

    // B36-I03：创建（库 dsh）成功后补偿式登记归属（库 dsh_fourlib）——跨库无本地事务。
    const ownershipFailure = await this.registerOwnership(created, subject, targetOrgId);
    if (ownershipFailure !== null) return ownershipFailure;

    // B30-I24：201 回带 `presetId`（未绑定为 `null`），与 GET 详情同一字段口径；
    // 列表项视图仍只用 `toAgentView`（不带 presetId）。
    return jsonResponse(201, { ...toAgentView(created), presetId: created.presetId });
  }

  /**
   * B36-I03 补偿式归属登记。返回 null = 登记成功（或未接线），否则返回错误响应。
   *
   * 顺序不可交换：先 create 后 register，登记失败就**反向补偿**（retired），而不是试图回滚
   * 一个不存在的跨库事务。登记失败但补偿成功 → 503 `AGENT_OWNERSHIP_REGISTER_FAILED`；
   * 补偿也失败 → 503 `AGENT_ORPHANED`（agent 留在 active 但无归属，必须人工对账）。
   */
  private async registerOwnership(
    created: AgentIdentity,
    subject: AgentSubject,
    orgId: string,
  ): Promise<AgentHttpResponse | null> {
    const ownership = this.options.ownership;
    if (ownership === undefined) return null;

    try {
      await ownership.registerAssistant(subject.uid, created.agentId, orgId);
      return null;
    } catch (error) {
      const registerError = asError(error);
      this.notify(registerError, { phase: 'ownership' });

      // 补偿：把刚建好的 agent 置 retired（identity 库本地单库更新，可重试，不需要事务）。
      try {
        await this.options.repository.setAgentStatus(created.agentId, 'retired');
      } catch (compensateError) {
        const orphaned = asError(compensateError);
        this.notify(orphaned, { phase: 'ownership' });
        await this.recordOwnershipFailure(created, subject, orgId, AGENT_ORPHANED, {
          registerError: registerError.message,
          compensateError: orphaned.message,
        });
        return agentError(
          503,
          AGENT_ORPHANED,
          '归属登记失败且补偿退役失败，agent 处于孤儿状态，需人工对账',
          { agentId: created.agentId, code: AGENT_ORPHANED, orgId },
        );
      }

      await this.recordOwnershipFailure(created, subject, orgId, AGENT_OWNERSHIP_REGISTER_FAILED, {
        registerError: registerError.message,
      });
      return agentError(
        503,
        AGENT_OWNERSHIP_REGISTER_FAILED,
        '归属登记失败，agent 已置为 retired，可稍后重试创建',
        { agentId: created.agentId, code: AGENT_OWNERSHIP_REGISTER_FAILED, orgId, retired: true },
      );
    }
  }

  /** 登记失败的审计落痕：`status=failure` + `payload.code`；审计自爆不改变响应。 */
  private async recordOwnershipFailure(
    created: AgentIdentity,
    subject: AgentSubject,
    orgId: string,
    code: string,
    extra: Record<string, unknown>,
  ): Promise<void> {
    const audit = this.options.audit;
    if (audit === undefined) return;
    try {
      await audit.record({
        scope: 'assistant',
        action: 'agent.ownership.register',
        status: 'failure',
        resourceType: 'agent',
        resourceId: created.agentId,
        orgId,
        principal: { type: 'user', id: subject.uid },
        payload: {
          code,
          assistantId: created.agentId,
          ownerUserId: subject.uid,
          orgId,
          ...extra,
        },
      });
    } catch (error) {
      this.notify(asError(error), { phase: 'ownership' });
    }
  }

  private async handleList(request: AgentHttpRequest, subject: AgentSubject): Promise<AgentHttpResponse> {
    if (!hasAgentScope(subject)) {
      return agentError(403, 'TOKEN_SCOPE_MISMATCH', `令牌 scope 不覆盖 ${AGENT_SCOPE}`);
    }
    const rawQuery = request.path.includes('?') ? request.path.slice(request.path.indexOf('?') + 1) : '';
    const parsed = parseAgentListQuery(rawQuery);
    if (!parsed.ok) return agentError(400, parsed.code, parsed.message);
    const query = parsed.query;
    if (subject.orgId !== undefined && query.orgId !== subject.orgId) {
      return agentError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId: query.orgId });
    }

    try {
      const rows = await this.options.repository.listAgents(query.orgId, {
        ...(query.status === undefined ? {} : { status: query.status }),
        limit: AGENT_SCAN_LIMIT,
      });
      let start = 0;
      if (query.cursor !== null) {
        const decoded = decodeAgentCursor(query.cursor);
        if (decoded === null) return agentError(400, 'INVALID_ARGUMENT', 'cursor 不合法');
        const index = rows.findIndex(
          (agent) => agent.agentId === decoded.agentId && toIso(agent.createdAt, 'createdAt') === decoded.createdAt,
        );
        start =
          index >= 0
            ? index + 1
            : rows.filter(
                (agent) => !isAfterDesc({ createdAt: toIso(agent.createdAt, 'createdAt'), agentId: agent.agentId }, decoded),
              ).length;
      }
      const page = rows.slice(start, start + query.limit);
      const hasMore = start + page.length < rows.length;
      return jsonResponse(200, {
        items: page.map((agent) => toAgentView(agent)),
        nextCursor: hasMore && page.length > 0 ? encodeAgentCursor(page[page.length - 1] as AgentIdentity) : null,
        hasMore,
        // 扫满上限 → 如实说"可能还有漏的"，别让客户端把"没有下一页"当成"没有更多"
        ...(rows.length >= AGENT_SCAN_LIMIT ? { truncated: true } : {}),
      });
    } catch (error) {
      this.notify(asError(error), { phase: 'list' });
      return agentError(503, 'UPSTREAM_UNAVAILABLE', 'agent 列表读取失败，稍后重试');
    }
  }

  private async handleGet(agentId: string, subject: AgentSubject): Promise<AgentHttpResponse> {
    if (!hasAgentScope(subject)) {
      return agentError(403, 'TOKEN_SCOPE_MISMATCH', `令牌 scope 不覆盖 ${AGENT_SCOPE}`);
    }
    if (agentId.trim() === '') return agentError(400, 'INVALID_ARGUMENT', 'agentId 不能为空');
    let agent: AgentIdentity | null;
    try {
      agent = await this.options.repository.getAgent(agentId);
    } catch (error) {
      this.notify(asError(error), { phase: 'get' });
      return agentError(503, 'UPSTREAM_UNAVAILABLE', 'agent 读取失败，稍后重试');
    }
    if (agent === null) return agentError(404, 'AGENT_NOT_FOUND', `agent 不存在（${agentId}）`);
    if (subject.orgId !== undefined && agent.orgId !== subject.orgId) {
      return agentError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId: agent.orgId });
    }
    return jsonResponse(200, toAgentDetailView(agent));
  }

  /**
   * 写路径（PATCH / DELETE）预检：scope → agentId 非空 → 取 agent → 404 → 跨 org 403。
   * 状态机判定与退役终态拦截在各处理器内做。
   */
  private async authorizeWritable(
    agentId: string,
    subject: AgentSubject,
    phase: 'patch' | 'delete',
  ): Promise<{ ok: true; agent: AgentIdentity } | { ok: false; response: AgentHttpResponse }> {
    if (!hasAgentScope(subject)) {
      return { ok: false, response: agentError(403, 'TOKEN_SCOPE_MISMATCH', `令牌 scope 不覆盖 ${AGENT_SCOPE}`) };
    }
    if (agentId.trim() === '') {
      return { ok: false, response: agentError(400, 'INVALID_ARGUMENT', 'agentId 不能为空') };
    }
    let agent: AgentIdentity | null;
    try {
      agent = await this.options.repository.getAgent(agentId);
    } catch (error) {
      this.notify(asError(error), { phase });
      return { ok: false, response: agentError(503, 'UPSTREAM_UNAVAILABLE', 'agent 读取失败，稍后重试') };
    }
    if (agent === null) return { ok: false, response: agentError(404, 'AGENT_NOT_FOUND', `agent 不存在（${agentId}）`) };
    if (subject.orgId !== undefined && agent.orgId !== subject.orgId) {
      return { ok: false, response: agentError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId: agent.orgId }) };
    }
    return { ok: true, agent };
  }

  private async handlePatch(agentId: string, request: AgentHttpRequest, subject: AgentSubject): Promise<AgentHttpResponse> {
    const preflight = await this.authorizeWritable(agentId, subject, 'patch');
    if (!preflight.ok) return preflight.response;

    const parsed = parseAgentStatusBody(request.body ?? '');
    if (!parsed.ok) return agentError(400, 'INVALID_ARGUMENT', parsed.message, { field: parsed.field });
    const target = parsed.body.status;

    // retired 是终态：已退役智能体不再接受任何写入（含复活 / 再退役）。
    if (preflight.agent.status === 'retired') {
      return agentError(409, 'AGENT_STATUS_TRANSITION_INVALID', '已退役智能体不接受写入', {
        from: preflight.agent.status,
        to: target,
      });
    }
    if (!canTransitionAgent(preflight.agent.status, target)) {
      return agentError(409, 'AGENT_STATUS_TRANSITION_INVALID', '非法状态迁移', {
        from: preflight.agent.status,
        to: target,
      });
    }

    try {
      const updated = await this.options.repository.setAgentStatus(agentId, target);
      return jsonResponse(200, toAgentDetailView(updated));
    } catch (error) {
      if (error instanceof IdentityConflictError) {
        return agentError(409, 'CONFLICT', 'agent 状态冲突', { agentId });
      }
      this.notify(asError(error), { phase: 'patch' });
      return agentError(503, 'UPSTREAM_UNAVAILABLE', 'agent 状态更新失败，稍后重试');
    }
  }

  private async handleDelete(agentId: string, subject: AgentSubject): Promise<AgentHttpResponse> {
    const preflight = await this.authorizeWritable(agentId, subject, 'delete');
    if (!preflight.ok) return preflight.response;

    // 软删除 = 置 retired；已退役是终态，重复退役仍按非法迁移 409（不做幂等 200）。
    if (preflight.agent.status === 'retired') {
      return agentError(409, 'AGENT_STATUS_TRANSITION_INVALID', '智能体已退役（软删除终态）', {
        from: 'retired',
        to: 'retired',
      });
    }

    try {
      const retired = await this.options.repository.setAgentStatus(agentId, 'retired');
      return jsonResponse(200, toAgentDetailView(retired));
    } catch (error) {
      if (error instanceof IdentityConflictError) {
        return agentError(409, 'CONFLICT', 'agent 状态冲突', { agentId });
      }
      this.notify(asError(error), { phase: 'delete' });
      return agentError(503, 'UPSTREAM_UNAVAILABLE', 'agent 退役失败，稍后重试');
    }
  }

  private notify(
    error: Error,
    context: { phase: 'auth' | 'create' | 'list' | 'get' | 'patch' | 'delete' | 'ownership' },
  ): void {
    try {
      this.options.onError?.(error, context);
    } catch {
      // 观测自爆不拖垮响应
    }
  }
}

/**
 * 词表铁律（第 12 波裁定 2）。**`/v1/agents` 只用 `agent:rw` 这一个词**：
 * `POST` 与 `GET` 都判它，`rw` 本身就是读写超集，不需要再造 `agent:read`/`agent:write`。
 *
 * 这道闸门的意义（`I16fix` 的由来）：I16 初版判的是 `agent:read`/`agent:write`——那是词表外的
 * 第 9、第 10 个词。当时的绕法是装配侧把 `agent:rw` 翻译成两个词喂进来，等于让"代码里的第 9 个词"
 * 继续存在。现在翻译已撤，判定直接落在定稿词上；下面 `AGENT_SCOPE_VOCABULARY` 是**字面量闸门**，
 * 装配期自检 + 用例双重盯住：本文件出现词表外的词，测试就红。
 */
export const AGENT_SCOPE = 'agent:rw';

/**
 * scope 词表（逐字照抄 `auth.controller.ts`，唯一权威；改它必须改契约）。
 * 基础 8 词逐字未动（R4）；B32-I09 增补 `session:rw` / `plugin:rw` / `mcp:rw` 三词。
 */
export const AGENT_SCOPE_VOCABULARY = [
  'org:read',
  'org:write',
  'preset:rw',
  'task:rw',
  'agent:rw',
  'event:write',
  'session:read',
  'ticker:fire',
  'session:rw',
  'plugin:rw',
  'mcp:rw',
] as const;

/**
 * 装配期自检：`/v1/agents` 认的词必须在词表内。**抛错而不是打日志**——
 * 词表漂移是契约级缺陷，宁可起不来也别带着未登记词上线。
 */
export function assertAgentScopeInVocabulary(): void {
  if (!(AGENT_SCOPE_VOCABULARY as readonly string[]).includes(AGENT_SCOPE)) {
    throw new Error(`agents 端点用了词表外的 scope：${AGENT_SCOPE}（词表只许 ${AGENT_SCOPE_VOCABULARY.join('/')}）`);
  }
}

function hasAgentScope(subject: AgentSubject): boolean {
  return hasScope(subject, AGENT_SCOPE);
}

function hasScope(subject: AgentSubject, scope: string): boolean {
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

export function createAgentNodeHandler(
  controller: AgentController,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      let body = '';
      try {
        const shellMethod = (req.method ?? 'GET').toUpperCase();
        if (shellMethod === 'POST' || shellMethod === 'PATCH') {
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
