/**
 * B29-I23 · 预设三件套（契约 §3.2-B2）：
 *   `POST /v1/presets` / `POST /v1/presets/:presetId/publish` / `GET /v1/presets` / `GET /v1/presets/:presetId`
 *
 * 契约逐字要点：
 *   - 新建 → `201 {presetId, name, version, status:"draft", digest:"sha256:…", createdAt}`。
 *   - publish → `200 {presetId, version, status:"published", digest, publishedAt}`；
 *     **重复 publish 同一 draft → `409 PRESET_STATE_CONFLICT`**。
 *   - 列表 → §1.5 分页：`?orgId=&status=` + `{items, nextCursor, hasMore}`，`limit` 越界按 200 截断、
 *     非数字才 `400 INVALID_LIMIT`。
 *   - 单条 → 含 `manifest` **原文**（预设是管家的行为契约，读的人要能看到全文）。
 *   - `digest` **由服务端对 manifest 规范化后算 SHA-256，客户端不得自己算**（§3.2-B2）。
 *
 * 与仓储（I22）的两处口径差，必须记账（见回执 §五）：
 *   1. 仓储 `preset_id` 前缀是 `ps_`，契约 §1.2 写的是 `prs_`。**本条不改仓储**（白名单只有 controller），
 *      出参原样回存储值——`presetId` 是服务端生成的，客户端本来就不得构造，前缀差异不影响可交互性，
 *      但读契约写断言的人会以为不一致。
 *   2. 仓储 `publish` 把 `version` +1（新建 1 → 首次发布 **2**），契约示例写的是发布后 `version: 1`。
 *      本条按仓储真值回（版本号是"这行内容被发布过几次"，与 I22 的语义自洽）。
 *   3. 仓储没有 `digest` 列 → digest **按需计算、不落库**：同 manifest 必得同 digest（规范化是确定性的），
 *      所以「读到的 digest == 发布时的 digest」成立；但库里改过 manifest 也无法被 digest 校验发现。
 *
 * 鉴权与 I21 同款：端口 + 演示期静态令牌（fail-closed）。平台令牌校验（HS256 + scope + epoch）是 I14/I15 的活。
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  PresetNameConflictError,
  type Preset,
  type PresetRepository,
  type PresetStatus,
} from './preset.repository.js';
import { PresetComposeError, composePreset } from './preset-composer.js';
import type { OrgConfig } from './org-config.repository.js';

export const PRESETS_PATH = '/v1/presets';
export const PRESET_MAX_BODY_BYTES = 256 * 1024;
export const PRESET_MAX_LIMIT = 200;
export const PRESET_DEFAULT_LIMIT = 50;

/* ───────────────────────────── 鉴权端口 ───────────────────────────── */

export interface PresetSubject {
  uid: string;
  orgId?: string;
  scopes: string[];
  typ: 'user' | 'service' | 'agent';
}

export type PresetAuthResult =
  | { ok: true; subject: PresetSubject }
  | { ok: false; status: 401 | 403; code: 'UNAUTHORIZED' | 'TOKEN_SCOPE_MISMATCH'; message: string };

export interface PresetAuthPort {
  authorize(headers: Record<string, string | undefined>): PresetAuthResult;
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

/** 演示期实现（fail-closed）：未配置令牌 → 一律 401；消息不区分失败原因（§1.3）。 */
export function staticPresetTokenAuth(options: {
  token: string | undefined;
  subject: PresetSubject;
}): PresetAuthPort {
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

export interface PresetHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

export interface PresetHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface PresetControllerOptions {
  auth: PresetAuthPort;
  repository: Pick<
    PresetRepository,
    'create' | 'get' | 'listByOrg' | 'publish' | 'updateManifest' | 'deleteDraft' | 'archive'
  >;
  maxBodyBytes?: number;
  onError?: (
    error: Error,
    context: { phase: 'auth' | 'create' | 'publish' | 'list' | 'get' | 'update' | 'delete' | 'archive' },
  ) => void;
}

function jsonResponse(status: number, payload: unknown): PresetHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  };
}

/** 契约 §1.3 错误信封。 */
export function presetError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): PresetHttpResponse {
  return jsonResponse(status, {
    error: { code, message, ...(details === undefined ? {} : { details }) },
  });
}

/** 时间归一（契约 §7.1）：仓储给的是 `Date.toString()`，出参必须是毫秒 ISO。 */
export function toIso(value: string | Date | null | undefined, field: string): string {
  if (value === null || value === undefined || value === '') {
    throw new Error(`preset：${field} 为空，无法归一成 ISO`);
  }
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) throw new Error(`preset：${field} 不是合法时刻（${String(value)}）`);
  return new Date(ms).toISOString();
}

/* ───────────────────────────── digest ───────────────────────────── */

/**
 * 规范化 JSON：对象键**递归排序**、数组保序、去掉 `undefined`。
 * 目的只有一个——同一个 manifest 的语义相同则字节相同，digest 才能当"内容指纹"用。
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
}

/** 服务端算 digest（客户端不得自己算，§3.2-B2）。 */
export function presetDigest(manifest: Record<string, unknown>): string {
  return `sha256:${createHash('sha256').update(canonicalJson(manifest), 'utf8').digest('hex')}`;
}

/* ───────────────────────────── 路由与查询 ───────────────────────────── */

export type PresetRoute =
  | { kind: 'collection' }
  | { kind: 'publish'; presetId: string }
  | { kind: 'archive'; presetId: string }
  | { kind: 'item'; presetId: string };

/** 认四种形状：`/v1/presets`、`/v1/presets/:id`、`/v1/presets/:id/publish`、`/v1/presets/:id/archive`。 */
export function matchPresetRoute(path: string): PresetRoute | null {
  const clean = (path.split('?')[0] ?? '').replace(/\/+$/, '');
  if (clean === PRESETS_PATH) return { kind: 'collection' };
  if (!clean.startsWith(`${PRESETS_PATH}/`)) return null;
  const rest = clean.slice(PRESETS_PATH.length + 1);
  const segments = rest.split('/');
  if (segments.length === 1 && segments[0] !== '') {
    return { kind: 'item', presetId: decodeURIComponent(segments[0] ?? '') };
  }
  if (segments.length === 2 && segments[0] !== '' && segments[1] === 'publish') {
    return { kind: 'publish', presetId: decodeURIComponent(segments[0] ?? '') };
  }
  if (segments.length === 2 && segments[0] !== '' && segments[1] === 'archive') {
    return { kind: 'archive', presetId: decodeURIComponent(segments[0] ?? '') };
  }
  return null;
}

export interface PresetListQuery {
  orgId: string;
  status?: PresetStatus;
  limit: number;
  cursor: string | null;
}

export type PresetQueryParse = { ok: true; query: PresetListQuery } | { ok: false; code: string; message: string };

/** `?orgId=&status=&limit=&cursor=`（§1.5）。 */
export function parsePresetListQuery(rawQuery: string | undefined): PresetQueryParse {
  const params = new URLSearchParams(rawQuery ?? '');
  const orgId = (params.get('orgId') ?? '').trim();
  if (orgId === '') return { ok: false, code: 'INVALID_ARGUMENT', message: 'orgId 必填' };
  if (/[\s.]/.test(orgId)) return { ok: false, code: 'INVALID_ARGUMENT', message: 'orgId 不能含空白或点号' };

  const statusRaw = (params.get('status') ?? '').trim();
  let status: PresetStatus | undefined;
  if (statusRaw !== '') {
    if (statusRaw !== 'draft' && statusRaw !== 'published') {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'status 只能是 draft / published' };
    }
    status = statusRaw;
  }

  const limitRaw = params.get('limit');
  let limit = PRESET_DEFAULT_LIMIT;
  if (limitRaw !== null && limitRaw.trim() !== '') {
    const parsedLimit = Number(limitRaw);
    if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
      return { ok: false, code: 'INVALID_LIMIT', message: 'limit 必须是正整数' };
    }
    // 越界按 200 截断而不是报错（§1.5）
    limit = Math.min(parsedLimit, PRESET_MAX_LIMIT);
  }

  const cursorRaw = params.get('cursor');
  return { ok: true, query: { orgId, ...(status === undefined ? {} : { status }), limit, cursor: cursorRaw === null || cursorRaw.trim() === '' ? null : cursorRaw.trim() } };
}

/** `status=draft` 时仓储要 `includeDraft`；不传 status 时按契约默认只看 published。 */
export function shouldIncludeDraft(status: PresetStatus | undefined): boolean {
  return status === 'draft';
}

/* ───────────────────────────── 出参形状 ───────────────────────────── */

export interface PresetView {
  presetId: string;
  name: string;
  orgId: string | null;
  version: number;
  status: PresetStatus;
  digest: string;
  publishedAt: string | null;
  createdAt: string;
  manifest?: Record<string, unknown>;
}

/** 列表项不带 `manifest`（列表会很大），单条才带原文。 */
export function toPresetView(preset: Preset, options: { includeManifest?: boolean } = {}): PresetView {
  return {
    presetId: preset.presetId,
    name: preset.name,
    orgId: preset.orgId,
    version: preset.version,
    status: preset.status,
    digest: presetDigest(preset.manifest),
    publishedAt: preset.publishedAt === null ? null : toIso(preset.publishedAt, 'publishedAt'),
    createdAt: toIso(preset.createdAt, 'createdAt'),
    ...(options.includeManifest === true ? { manifest: preset.manifest } : {}),
  };
}

/* ───────────────────────────── body / cursor ───────────────────────────── */

export interface PresetCreateBody {
  name: string;
  orgId: string | null;
  manifest: Record<string, unknown>;
}

export type PresetBodyParse = { ok: true; body: PresetCreateBody } | { ok: false; field: string; message: string };

export interface PresetUpdateBody {
  manifest: Record<string, unknown>;
}

export type PresetUpdateParse = { ok: true; body: PresetUpdateBody } | { ok: false; field: string; message: string };

export function parsePresetCreateBody(raw: string): PresetBodyParse {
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
  if (typeof name !== 'string' || name.trim() === '') {
    return { ok: false, field: 'name', message: 'name 必填且不能为空' };
  }
  if (name.trim().length > 64) return { ok: false, field: 'name', message: 'name 最多 64 字' };

  const orgId = obj.orgId;
  if (orgId !== undefined && orgId !== null && typeof orgId !== 'string') {
    return { ok: false, field: 'orgId', message: 'orgId 必须是字符串或 null' };
  }
  if (typeof orgId === 'string' && (orgId.trim() === '' || /[\s.]/.test(orgId))) {
    return { ok: false, field: 'orgId', message: 'orgId 不能为空、不能含空白或点号' };
  }

  const manifest = obj.manifest ?? {};
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, field: 'manifest', message: 'manifest 必须是对象' };
  }

  return {
    ok: true,
    body: {
      name: name.trim(),
      orgId: typeof orgId === 'string' ? orgId : null,
      manifest: manifest as Record<string, unknown>,
    },
  };
}

/** `PUT /v1/presets/:id` body：`{manifest}` 全量回写；只收 manifest 对象，不带 name/orgId。 */
export function parsePresetUpdateBody(raw: string): PresetUpdateParse {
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
  const manifest = obj.manifest;
  if (manifest === undefined) return { ok: false, field: 'manifest', message: 'manifest 必填' };
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, field: 'manifest', message: 'manifest 必须是对象' };
  }
  return { ok: true, body: { manifest: manifest as Record<string, unknown> } };
}

/**
 * 写期校验：复用 composer 合成管线对候选 manifest 跑形状 / 密钥校验（规则单一来源仍是
 * composer，控制器不另写一份插件规则）。不查库、不取组织上下文——只在内存拼一条「探针」
 * 预设与空组织，把 composer 里与状态 / 组织 / 默认模型相关的闸绕开；探针不落库、不出参。
 * 抛 `PresetComposeError`：`bad-manifest` / `bad-mcp` / `duplicate-mcp-server` /
 * `bad-plugin` 为候选 body 形状问题；`not-published` / `org-mismatch` / `model-missing`
 * 是探针构造不应触发的内部码，交由控制器按 503 兜底。
 */
function probeManifestViaComposer(manifest: Record<string, unknown>, presetId: string): void {
  const probePreset: Preset = {
    presetId,
    name: '__write-validate__',
    orgId: null,
    version: 1,
    manifest,
    status: 'published',
    publishedAt: null,
    createdAt: '',
    updatedAt: '',
  };
  const probeOrg: OrgConfig = {
    orgId: '__write-validate__',
    name: '',
    parentOrgId: null,
    responsibilities: '',
    members: [],
    subscriptions: [],
    schedules: [],
    createdAt: '',
    updatedAt: '',
  };
  composePreset({ preset: probePreset, org: probeOrg }, { defaultModel: '__probe__' });
}

/** cursor 对客户端不透明（§1.5）：这里编成 `base64url(name \u001f presetId)`。 */
export function encodePresetCursor(preset: Preset): string {
  return Buffer.from(`${preset.name}\u001f${preset.presetId}`, 'utf8').toString('base64url');
}

export function decodePresetCursor(cursor: string): { name: string; presetId: string } | null {
  try {
    const text = Buffer.from(cursor, 'base64url').toString('utf8');
    const index = text.indexOf('\u001f');
    if (index <= 0) return null;
    return { name: text.slice(0, index), presetId: text.slice(index + 1) };
  } catch {
    return null;
  }
}

/* ───────────────────────────── 控制器 ───────────────────────────── */

export class PresetController {
  readonly maxBodyBytes: number;

  constructor(private readonly options: PresetControllerOptions) {
    this.maxBodyBytes = options.maxBodyBytes ?? PRESET_MAX_BODY_BYTES;
  }

  async handleHttp(request: PresetHttpRequest): Promise<PresetHttpResponse> {
    const method = (request.method ?? 'GET').toUpperCase();
    const route = matchPresetRoute(request.path);
    if (route === null) return presetError(404, 'NOT_FOUND', '路由不存在');

    const auth = this.options.auth.authorize(request.headers);
    if (!auth.ok) {
      this.notify(new Error(`preset 鉴权失败：${auth.code}`), { phase: 'auth' });
      return presetError(auth.status, auth.code, auth.message);
    }
    const subject = auth.subject;

    if (route.kind === 'collection' && method === 'GET') return this.handleList(request, subject);
    if (route.kind === 'collection' && method === 'POST') return this.handleCreate(request, subject);
    if (route.kind === 'item' && method === 'GET') return this.handleGet(route.presetId, subject);
    if (route.kind === 'item' && method === 'PUT') return this.handleUpdate(route.presetId, request, subject);
    if (route.kind === 'item' && method === 'DELETE') return this.handleDelete(route.presetId, subject);
    if (route.kind === 'publish' && method === 'POST') return this.handlePublish(route.presetId, subject);
    if (route.kind === 'archive' && method === 'POST') return this.handleArchive(route.presetId, subject);

    // 契约 §5 没有 405；与 I37/I21 口径一致按 NOT_FOUND 回
    return presetError(404, 'NOT_FOUND', `不支持 ${method} ${request.path.split('?')[0] ?? ''}`);
  }

  private async handleCreate(
    request: PresetHttpRequest,
    subject: PresetSubject,
  ): Promise<PresetHttpResponse> {
    if (!hasScope(subject, 'preset:write')) {
      return presetError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 preset:write');
    }
    const raw = request.body ?? '';
    if (Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes) {
      return presetError(400, 'INVALID_ARGUMENT', `body 超过上限 ${this.maxBodyBytes} 字节`, { field: 'body' });
    }
    const parsed = parsePresetCreateBody(raw);
    if (!parsed.ok) return presetError(400, 'INVALID_ARGUMENT', parsed.message, { field: parsed.field });
    const body = parsed.body;

    // 跨 org：令牌绑了 org 就不许替别的 org 建预设（§3.2-B1 同款口径，403 不 404）
    if (subject.orgId !== undefined && body.orgId !== null && body.orgId !== subject.orgId) {
      return presetError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId: body.orgId });
    }
    /**
     * `orgId` 缺省（=null）时**按令牌绑定的组织建**，而不是"悄悄建一条全组织可见的"：
     * 用户建一条平台通用预设等于把管家人格广播到所有组织，必须显式要求；用户侧漏传就落到自己组织。
     */
    const targetOrgId = body.orgId !== null ? body.orgId : subject.orgId !== undefined ? subject.orgId : null;
    if (targetOrgId === null && subject.typ === 'user') {
      return presetError(403, 'FORBIDDEN', '仅服务主体可创建平台通用预设（orgId=null）');
    }

    try {
      const created = await this.options.repository.create({
        name: body.name,
        orgId: targetOrgId,
        manifest: body.manifest,
      });
      const view = toPresetView(created);
      return jsonResponse(201, {
        presetId: view.presetId,
        name: view.name,
        version: view.version,
        status: view.status,
        digest: view.digest,
        createdAt: view.createdAt,
      });
    } catch (error) {
      if (error instanceof PresetNameConflictError) {
        return presetError(409, 'CONFLICT', '同组织下已有同名预设', { name: body.name, orgId: targetOrgId });
      }
      this.notify(asError(error), { phase: 'create' });
      return presetError(503, 'UPSTREAM_UNAVAILABLE', '预设创建失败，稍后重试');
    }
  }

  private async handlePublish(presetId: string, subject: PresetSubject): Promise<PresetHttpResponse> {
    if (!hasScope(subject, 'preset:write')) {
      return presetError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 preset:write');
    }
    if (presetId.trim() === '') return presetError(400, 'INVALID_ARGUMENT', 'presetId 不能为空');

    let current: Preset | null;
    try {
      current = await this.options.repository.get(presetId);
    } catch (error) {
      this.notify(asError(error), { phase: 'publish' });
      return presetError(503, 'UPSTREAM_UNAVAILABLE', '预设读取失败，稍后重试');
    }
    if (current === null) return presetError(404, 'PRESET_NOT_FOUND', `预设不存在（${presetId}）`);
    if (subject.orgId !== undefined && current.orgId !== null && current.orgId !== subject.orgId) {
      return presetError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId: current.orgId });
    }
    // 重复 publish 同一 draft → 409 PRESET_STATE_CONFLICT（契约 §3.2-B2 点名）
    if (current.status !== 'draft') {
      return presetError(409, 'PRESET_STATE_CONFLICT', '预设已发布，不能重复发布', {
        presetId,
        status: current.status,
        version: current.version,
      });
    }

    try {
      const published = await this.options.repository.publish(presetId);
      return jsonResponse(200, {
        presetId: published.presetId,
        version: published.version,
        status: published.status,
        digest: presetDigest(published.manifest),
        publishedAt: published.publishedAt === null ? null : toIso(published.publishedAt, 'publishedAt'),
      });
    } catch (error) {
      this.notify(asError(error), { phase: 'publish' });
      const message = asError(error).message;
      if (/并发冲突/.test(message)) {
        return presetError(409, 'PRESET_STATE_CONFLICT', '预设状态已被改写，请重新读取', { presetId });
      }
      if (/拒绝|不存在/.test(message)) {
        return presetError(409, 'PRESET_STATE_CONFLICT', '预设当前状态不允许发布', { presetId });
      }
      return presetError(503, 'UPSTREAM_UNAVAILABLE', '预设发布失败，稍后重试');
    }
  }

  /**
   * `PUT /v1/presets/:id`：全量回写 draft 的 manifest。
   * 只改 manifest 内容：`status / version / id / orgId / createdAt` 一律不动；published 明确拒绝
   * （线上预设不可悄悄改内容，要改走「改 draft → publish → version+1」）。写期校验走 composer
   * 探针（合成期同一套形状 / 密钥规则，单一来源在 composer），错误信封与 POST 一致。
   */
  private async handleUpdate(
    presetId: string,
    request: PresetHttpRequest,
    subject: PresetSubject,
  ): Promise<PresetHttpResponse> {
    if (!hasScope(subject, 'preset:write')) {
      return presetError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 preset:write');
    }
    if (presetId.trim() === '') return presetError(400, 'INVALID_ARGUMENT', 'presetId 不能为空');
    const raw = request.body ?? '';
    if (Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes) {
      return presetError(400, 'INVALID_ARGUMENT', `body 超过上限 ${this.maxBodyBytes} 字节`, { field: 'body' });
    }
    const parsed = parsePresetUpdateBody(raw);
    if (!parsed.ok) return presetError(400, 'INVALID_ARGUMENT', parsed.message, { field: parsed.field });

    let current: Preset | null;
    try {
      current = await this.options.repository.get(presetId);
    } catch (error) {
      this.notify(asError(error), { phase: 'update' });
      return presetError(503, 'UPSTREAM_UNAVAILABLE', '预设读取失败，稍后重试');
    }
    if (current === null) return presetError(404, 'PRESET_NOT_FOUND', `预设不存在（${presetId}）`);
    if (subject.orgId !== undefined && current.orgId !== null && current.orgId !== subject.orgId) {
      return presetError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId: current.orgId });
    }
    // published/archived 不打库、直接拒：已发布版本不可变（B32-I11 点名 PRESET_IMMUTABLE）。
    if (current.status !== 'draft') {
      return presetError(409, 'PRESET_IMMUTABLE', '已发布预设不可改内容：请改 draft 后重新 publish 升版本', {
        presetId,
        status: current.status,
        version: current.version,
      });
    }

    // 复用 composer 合成管线：plugins[] / mcp[] 形状、重名、明文密钥（含嵌套）落库前拦截。
    try {
      probeManifestViaComposer(parsed.body.manifest, presetId);
    } catch (error) {
      if (error instanceof PresetComposeError) {
        // not-published / org-mismatch / model-missing 是探针构造不应触发的内部码，不回给客户端当 body 错。
        if (error.code === 'not-published' || error.code === 'org-mismatch' || error.code === 'model-missing') {
          this.notify(asError(error), { phase: 'update' });
          return presetError(503, 'UPSTREAM_UNAVAILABLE', '预设校验失败，稍后重试');
        }
        return presetError(400, 'INVALID_ARGUMENT', error.message, {
          field: 'manifest',
          reason: error.code,
        });
      }
      this.notify(asError(error), { phase: 'update' });
      return presetError(503, 'UPSTREAM_UNAVAILABLE', '预设校验失败，稍后重试');
    }

    try {
      const updated = await this.options.repository.updateManifest(presetId, parsed.body.manifest);
      return jsonResponse(200, toPresetView(updated, { includeManifest: true }));
    } catch (error) {
      this.notify(asError(error), { phase: 'update' });
      const message = asError(error).message;
      if (/不存在/.test(message)) return presetError(404, 'PRESET_NOT_FOUND', `预设不存在（${presetId}）`);
      if (/并发冲突|拒绝/.test(message)) {
        return presetError(409, 'PRESET_STATE_CONFLICT', '预设当前状态不允许修改，或状态已被改写，请重新读取', {
          presetId,
        });
      }
      return presetError(503, 'UPSTREAM_UNAVAILABLE', '预设更新失败，稍后重试');
    }
  }

  /**
   * `DELETE /v1/presets/:id`：只允许删草稿。published/archived 是线上契约，不进物理删除路径。
   */
  private async handleDelete(presetId: string, subject: PresetSubject): Promise<PresetHttpResponse> {
    if (!hasScope(subject, 'preset:write')) {
      return presetError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 preset:write');
    }
    if (presetId.trim() === '') return presetError(400, 'INVALID_ARGUMENT', 'presetId 不能为空');

    let current: Preset | null;
    try {
      current = await this.options.repository.get(presetId);
    } catch (error) {
      this.notify(asError(error), { phase: 'delete' });
      return presetError(503, 'UPSTREAM_UNAVAILABLE', '预设读取失败，稍后重试');
    }
    if (current === null) return presetError(404, 'PRESET_NOT_FOUND', `预设不存在（${presetId}）`);
    if (subject.orgId !== undefined && current.orgId !== null && current.orgId !== subject.orgId) {
      return presetError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId: current.orgId });
    }
    if (current.status !== 'draft') {
      return presetError(409, 'PRESET_STATE_CONFLICT', '非草稿预设不能直接删除；请先归档', {
        presetId,
        status: current.status,
      });
    }

    try {
      await this.options.repository.deleteDraft(presetId);
      return { status: 204, headers: {}, body: '' };
    } catch (error) {
      this.notify(asError(error), { phase: 'delete' });
      const message = asError(error).message;
      if (/不存在/.test(message)) return presetError(404, 'PRESET_NOT_FOUND', `预设不存在（${presetId}）`);
      if (/并发冲突|拒绝/.test(message)) {
        return presetError(409, 'PRESET_STATE_CONFLICT', '预设当前状态不允许删除，或状态已被改写，请重新读取', {
          presetId,
        });
      }
      return presetError(503, 'UPSTREAM_UNAVAILABLE', '预设删除失败，稍后重试');
    }
  }

  /**
   * `POST /v1/presets/:id/archive`：published → archived。已 archived 再调为幂等（200 且状态不变）。
   */
  private async handleArchive(presetId: string, subject: PresetSubject): Promise<PresetHttpResponse> {
    if (!hasScope(subject, 'preset:write')) {
      return presetError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 preset:write');
    }
    if (presetId.trim() === '') return presetError(400, 'INVALID_ARGUMENT', 'presetId 不能为空');

    let current: Preset | null;
    try {
      current = await this.options.repository.get(presetId);
    } catch (error) {
      this.notify(asError(error), { phase: 'archive' });
      return presetError(503, 'UPSTREAM_UNAVAILABLE', '预设读取失败，稍后重试');
    }
    if (current === null) return presetError(404, 'PRESET_NOT_FOUND', `预设不存在（${presetId}）`);
    if (subject.orgId !== undefined && current.orgId !== null && current.orgId !== subject.orgId) {
      return presetError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId: current.orgId });
    }
    if (current.status === 'draft') {
      return presetError(409, 'PRESET_STATE_CONFLICT', '草稿不能归档；要撤草稿请删除', { presetId });
    }

    try {
      const archived = await this.options.repository.archive(presetId);
      return jsonResponse(200, toPresetView(archived, { includeManifest: true }));
    } catch (error) {
      this.notify(asError(error), { phase: 'archive' });
      const message = asError(error).message;
      if (/不存在/.test(message)) return presetError(404, 'PRESET_NOT_FOUND', `预设不存在（${presetId}）`);
      if (/并发冲突|拒绝/.test(message)) {
        return presetError(409, 'PRESET_STATE_CONFLICT', '预设当前状态不允许归档，或状态已被改写，请重新读取', {
          presetId,
        });
      }
      return presetError(503, 'UPSTREAM_UNAVAILABLE', '预设归档失败，稍后重试');
    }
  }

  private async handleGet(presetId: string, subject: PresetSubject): Promise<PresetHttpResponse> {    if (!hasScope(subject, 'preset:read')) {
      return presetError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 preset:read');
    }
    try {
      const preset = await this.options.repository.get(presetId);
      if (preset === null) return presetError(404, 'PRESET_NOT_FOUND', `预设不存在（${presetId}）`);
      if (subject.orgId !== undefined && preset.orgId !== null && preset.orgId !== subject.orgId) {
        return presetError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId: preset.orgId });
      }
      // draft 可见性：仅「同组织」service 主体可读本组织草稿；跨组织已在上一步挡住，
      // subject 未绑 orgId（undefined）或预设为平台通用（orgId=null）一律 fail-closed 仍拒。
      const sameOrgDraft = subject.orgId !== undefined && preset.orgId === subject.orgId;
      if (preset.status === 'draft' && subject.typ === 'service' && !sameOrgDraft) {
        return presetError(404, 'PRESET_NOT_FOUND', `预设不存在（${presetId}）`);
      }
      return jsonResponse(200, toPresetView(preset, { includeManifest: true }));
    } catch (error) {
      this.notify(asError(error), { phase: 'get' });
      return presetError(503, 'UPSTREAM_UNAVAILABLE', '预设读取失败，稍后重试');
    }
  }

  private async handleList(request: PresetHttpRequest, subject: PresetSubject): Promise<PresetHttpResponse> {
    if (!hasScope(subject, 'preset:read')) {
      return presetError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 preset:read');
    }
    const rawQuery = request.path.includes('?') ? request.path.slice(request.path.indexOf('?') + 1) : '';
    const parsed = parsePresetListQuery(rawQuery);
    if (!parsed.ok) return presetError(400, parsed.code, parsed.message);
    const query = parsed.query;
    if (subject.orgId !== undefined && query.orgId !== subject.orgId) {
      return presetError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId: query.orgId });
    }

    try {
      /**
       * 仓储 `listByOrg` 只有 `includeDraft` 一个开关、没有分页、也没有 `status=published` 之外的过滤，
       * 所以本条在内存里做「status 过滤 + cursor 分页」。**顺序必须与仓储一致**（`name ASC, preset_id ASC`），
       * 否则 cursor 会跳过/重复条目。
       */
      const all = await this.options.repository.listByOrg(query.orgId, {
        includeDraft: shouldIncludeDraft(query.status),
      });
      const filtered = query.status === undefined || query.status === 'published'
        ? all.filter((preset) => preset.status === 'published')
        : all.filter((preset) => preset.status === query.status);

      let start = 0;
      if (query.cursor !== null) {
        const decoded = decodePresetCursor(query.cursor);
        if (decoded === null) return presetError(400, 'INVALID_ARGUMENT', 'cursor 不合法');
        const index = filtered.findIndex(
          (preset) => preset.name === decoded.name && preset.presetId === decoded.presetId,
        );
        // cursor 指向的条目已被删/被改：从它应在的位置之后继续（用稳定排序二分太绕，线性比较即可）
        start = index >= 0 ? index + 1 : filtered.filter((preset) => comparePresetKey(preset, decoded) <= 0).length;
      }

      const page = filtered.slice(start, start + query.limit);
      const hasMore = start + page.length < filtered.length;
      return jsonResponse(200, {
        items: page.map((preset) => toPresetView(preset)),
        nextCursor: hasMore && page.length > 0 ? encodePresetCursor(page[page.length - 1] as Preset) : null,
        hasMore,
      });
    } catch (error) {
      this.notify(asError(error), { phase: 'list' });
      return presetError(503, 'UPSTREAM_UNAVAILABLE', '预设列表读取失败，稍后重试');
    }
  }

  private notify(error: Error, context: { phase: 'auth' | 'create' | 'publish' | 'list' | 'get' | 'update' | 'delete' | 'archive' }): void {
    try {
      this.options.onError?.(error, context);
    } catch {
      // 观测自爆不拖垮响应
    }
  }
}

/** 与仓储 `ORDER BY name ASC, preset_id ASC` 同一顺序。 */
function comparePresetKey(preset: Preset, key: { name: string; presetId: string }): number {
  if (preset.name !== key.name) return preset.name < key.name ? -1 : 1;
  if (preset.presetId === key.presetId) return 0;
  return preset.presetId < key.presetId ? -1 : 1;
}

function hasScope(subject: PresetSubject, scope: string): boolean {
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

export function createPresetNodeHandler(
  controller: PresetController,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      let body = '';
      try {
        if (['POST', 'PUT'].includes((req.method ?? 'GET').toUpperCase())) {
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
