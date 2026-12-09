/**
 * B32-I12 · 插件登记控制器（设计 v2.5 §3.6 插件行）。
 *
 * 端点：
 *   `POST   /v1/plugins`              → 201 登记（记包名、版本、校验值）
 *   `GET    /v1/plugins`              → 200 列表
 *   `GET    /v1/plugins/:id`          → 200 详情
 *   `PATCH  /v1/plugins/:id`          → 200 更新（改名字/包/版本/校验值/启停）
 *   `DELETE /v1/plugins/:id`          → 200 删除
 *   `POST   /v1/plugins/:id/verify`   → 200 校验通过（版本 + 校验值都与运行时层一致）
 *
 * 口径四条（台账 §5 · I12）：
 *   ① 登记只记 `name` / `package` / `version` / `checksum`，**不装包**、不留实现与密钥；
 *   ② 「可用 / 未内置」由控制面据桥的只读清单判定（`GET /v1/runtime/catalog`），
 *      清单扫不动时判定降级为**全部未内置**——空清单绝不等于全部可用；
 *   ③ 未内置插件不许进预设：`active` 只对 builtin 记录开放，强开一律 409 `PLUGIN_NOT_BUILTIN`；
 *   ④ `verify` 逐字段比对清单：版本不符 409 `PLUGIN_VERSION_MISMATCH`、校验值不符 409
 *      `PLUGIN_CHECKSUM_MISMATCH`、清单里没有 409 `PLUGIN_NOT_BUILTIN`。
 *
 * 鉴权与 I13/I21/I23 同款：端口 + 演示期静态令牌（fail-closed）+ `plugin:rw` 词表闸门。
 * 平台令牌验签（HS256 + scope + epoch）归身份面，本条不重复实现。
 */

import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  PluginNameConflictError,
  PluginNotFoundError,
  assertUsableInPreset,
  findCatalogEntry,
  type PluginRepository,
  type PluginStatus,
  type PluginUpdateInput,
  type RegisteredPlugin,
  type RuntimeCatalogPort,
  type RuntimeCatalogSnapshot,
} from './plugin.repository.js';

export const PLUGINS_PATH = '/v1/plugins';
export const PLUGIN_MAX_BODY_BYTES = 16 * 1024;

/* ───────────────────────────── 鉴权 ───────────────────────────── */

export const PLUGIN_SCOPE = 'plugin:rw';

/**
 * scope 词表（逐字照抄 `agents.controller.ts` / `mcp-registry.controller.ts`，唯一权威；改它必须改契约）。
 * 基础 8 词逐字未动（R4）；B32-I09 增补 `session:rw` / `plugin:rw` / `mcp:rw` 三词。
 */
export const PLUGIN_SCOPE_VOCABULARY = [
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

/** 装配期自检：`/v1/plugins` 认的词必须在词表内；词表漂移宁可起不来。 */
export function assertPluginScopeInVocabulary(): void {
  if (!(PLUGIN_SCOPE_VOCABULARY as readonly string[]).includes(PLUGIN_SCOPE)) {
    throw new Error(`plugin 端点用了词表外的 scope：${PLUGIN_SCOPE}（词表只许 ${PLUGIN_SCOPE_VOCABULARY.join('/')}）`);
  }
}

export interface PluginSubject {
  uid: string;
  orgId?: string;
  scopes: string[];
  typ: 'user' | 'service' | 'agent';
}

export type PluginAuthResult =
  | { ok: true; subject: PluginSubject }
  | { ok: false; status: 401 | 403; code: 'UNAUTHORIZED' | 'TOKEN_SCOPE_MISMATCH'; message: string };

export interface PluginAuthPort {
  authorize(headers: Record<string, string | undefined>): PluginAuthResult;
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

/** 演示期静态令牌实现（fail-closed）：未配置令牌 → 一律 401，不区分失败原因。 */
export function staticPluginTokenAuth(options: { token: string | undefined; subject: PluginSubject }): PluginAuthPort {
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

export interface PluginHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

export interface PluginHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export type PluginRoute =
  | { kind: 'collection' }
  | { kind: 'item'; pluginId: string }
  | { kind: 'verify'; pluginId: string };

/** 认 collection / item / verify 三种形状；其余多级段一律 null。 */
export function matchPluginRoute(clean: string): PluginRoute | null {
  if (/^\/v1\/plugins\/?$/.test(clean)) return { kind: 'collection' };
  const verify = /^\/v1\/plugins\/([^/]+)\/verify\/?$/.exec(clean);
  if (verify !== null) return { kind: 'verify', pluginId: decodeURIComponent(verify[1] ?? '') };
  const item = /^\/v1\/plugins\/([^/]+)\/?$/.exec(clean);
  if (item !== null) return { kind: 'item', pluginId: decodeURIComponent(item[1] ?? '') };
  return null;
}

function jsonResponse(status: number, payload: unknown): PluginHttpResponse {
  return { status, headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(payload) };
}

/** 契约 §1.3 错误信封。 */
export function pluginError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): PluginHttpResponse {
  return jsonResponse(status, { error: { code, message, ...(details === undefined ? {} : { details }) } });
}

/* ───────────────────────────── body 解析 ───────────────────────────── */

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CHECKSUM_RE = /^sha256:[0-9a-f]{64}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type JsonParse = { ok: true; body: Record<string, unknown> } | { ok: false; response: PluginHttpResponse };

function parseJson(raw: string): JsonParse {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { ok: false, response: pluginError(400, 'INVALID_ARGUMENT', 'body 不能为空', { field: 'body' }) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, response: pluginError(400, 'INVALID_ARGUMENT', 'body 不是合法 JSON', { field: 'body' }) };
  }
  if (!isPlainRecord(parsed)) {
    return { ok: false, response: pluginError(400, 'INVALID_ARGUMENT', 'body 必须是对象', { field: 'body' }) };
  }
  return { ok: true, body: parsed };
}

interface FieldError {
  field: string;
  message: string;
}

/** `name` / `package` / `version` 三者同一种非空字符串口径；`package` 允许包名或包路径（不含空白）。 */
function readText(body: Record<string, unknown>, field: string, options: { pattern?: RegExp } = {}): string | FieldError {
  const raw = body[field];
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '') return { field, message: `${field} 不能为空` };
  if (/\s/.test(value)) return { field, message: `${field} 不能含空白` };
  if (options.pattern !== undefined && !options.pattern.test(value)) {
    return { field, message: `${field} 形状非法：${value}` };
  }
  return value;
}

function readChecksum(body: Record<string, unknown>, field = 'checksum'): string | FieldError {
  const raw = body[field];
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '') return { field, message: `${field} 不能为空（登记必须记校验值）` };
  if (!CHECKSUM_RE.test(value)) return { field, message: `${field} 必须是 sha256:<64 位小写 hex>` };
  return value;
}

function readStatus(body: Record<string, unknown>, field = 'status'): PluginStatus | FieldError | undefined {
  if (body[field] === undefined) return undefined;
  if (body[field] !== 'active' && body[field] !== 'disabled') {
    return { field, message: `${field} 必须是 active 或 disabled` };
  }
  return body[field];
}

function isFieldError(value: unknown): value is FieldError {
  return isPlainRecord(value) && typeof value.field === 'string' && typeof value.message === 'string';
}

/* ───────────────────────────── 出参视图 ───────────────────────────── */

export interface PluginView {
  pluginId: string;
  name: string;
  package: string;
  version: string;
  checksum: string;
  /** 控制面判定（据桥清单）；true 才代表「可用」。 */
  builtin: boolean;
  status: PluginStatus;
  /** 能否写进预设 = 可用 且 已启用；给读的人一个直接答案，不用自己算两个字段。 */
  usableInPresets: boolean;
  createdAt: string;
  updatedAt: string;
}

export function toPluginView(plugin: RegisteredPlugin): PluginView {
  return {
    pluginId: plugin.pluginId,
    name: plugin.name,
    package: plugin.package,
    version: plugin.version,
    checksum: plugin.checksum,
    builtin: plugin.builtin,
    status: plugin.status,
    usableInPresets: plugin.builtin && plugin.status === 'active',
    createdAt: plugin.createdAt,
    updatedAt: plugin.updatedAt,
  };
}

/* ───────────────────────────── 控制器 ───────────────────────────── */

export interface PluginControllerOptions {
  auth: PluginAuthPort;
  repository: PluginRepository;
  catalog: RuntimeCatalogPort;
  maxBodyBytes?: number;
  onError?: (error: Error, context: { phase: 'auth' | 'create' | 'list' | 'detail' | 'update' | 'remove' | 'verify' }) => void;
}

export class PluginController {
  readonly maxBodyBytes: number;

  constructor(private readonly options: PluginControllerOptions) {
    this.maxBodyBytes = options.maxBodyBytes ?? PLUGIN_MAX_BODY_BYTES;
    assertPluginScopeInVocabulary();
  }

  async handleHttp(request: PluginHttpRequest): Promise<PluginHttpResponse> {
    const method = (request.method ?? 'GET').toUpperCase();
    const clean = (request.path.split('?')[0] ?? '').replace(/\/+$/, '');
    const route = matchPluginRoute(clean);
    if (route === null) return pluginError(404, 'NOT_FOUND', '路由不存在');

    const auth = this.options.auth.authorize(request.headers);
    if (!auth.ok) {
      this.notify(new Error(`插件登记鉴权失败：${auth.code}`), { phase: 'auth' });
      return pluginError(auth.status, auth.code, auth.message);
    }
    if (!this.hasPluginScope(auth.subject)) {
      return pluginError(403, 'TOKEN_SCOPE_MISMATCH', `令牌 scope 不覆盖 ${PLUGIN_SCOPE}`);
    }

    if (route.kind === 'collection' && method === 'POST') return this.handleCreate(request);
    if (route.kind === 'collection' && method === 'GET') return this.handleList();
    if (route.kind === 'item' && method === 'GET') return this.handleDetail(route.pluginId);
    if (route.kind === 'item' && method === 'PATCH') return this.handleUpdate(route.pluginId, request);
    if (route.kind === 'item' && method === 'DELETE') return this.handleRemove(route.pluginId);
    if (route.kind === 'verify' && method === 'POST') return this.handleVerify(route.pluginId);
    return pluginError(404, 'NOT_FOUND', `不支持 ${method} ${clean}`);
  }

  private hasPluginScope(subject: PluginSubject): boolean {
    return subject.scopes.includes(PLUGIN_SCOPE) || subject.scopes.includes('*');
  }

  /** 取一次清单快照；桥不可达时返回 `scanned=false`（判定降级，不抛给调用方当 5xx）。 */
  private async snapshot(phase: 'create' | 'update' | 'verify'): Promise<RuntimeCatalogSnapshot> {
    try {
      return await this.options.catalog.scan();
    } catch (error) {
      this.notify(asError(error), { phase });
      return { scanned: false, entries: [], reason: asError(error).message };
    }
  }

  private async handleCreate(request: PluginHttpRequest): Promise<PluginHttpResponse> {
    const raw = request.body ?? '';
    if (Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes) {
      return pluginError(400, 'INVALID_ARGUMENT', `body 超过上限 ${this.maxBodyBytes} 字节`, { field: 'body' });
    }
    const parsed = parseJson(raw);
    if (!parsed.ok) return parsed.response;

    const body = parsed.body;
    const name = readText(body, 'name', { pattern: NAME_RE });
    if (isFieldError(name)) return pluginError(400, 'INVALID_ARGUMENT', name.message, { field: name.field });
    const pkg = readText(body, 'package');
    if (isFieldError(pkg)) return pluginError(400, 'INVALID_ARGUMENT', pkg.message, { field: pkg.field });
    const version = readText(body, 'version');
    if (isFieldError(version)) return pluginError(400, 'INVALID_ARGUMENT', version.message, { field: version.field });
    const checksum = readChecksum(body);
    if (isFieldError(checksum)) return pluginError(400, 'INVALID_ARGUMENT', checksum.message, { field: checksum.field });
    const status = readStatus(body);
    if (isFieldError(status)) return pluginError(400, 'INVALID_ARGUMENT', status.message, { field: status.field });

    const snapshot = await this.snapshot('create');
    const entry = findCatalogEntry(snapshot, pkg);
    const builtin = entry !== null;
    // 缺省：内置→active（可直接进预设）；未内置→disabled（登记下来但标明未内置）。
    const nextStatus: PluginStatus = status ?? (builtin ? 'active' : 'disabled');
    try {
      assertUsableInPreset({ package: pkg, builtin, status: nextStatus });
    } catch (error) {
      return pluginError(409, 'PLUGIN_NOT_BUILTIN', asError(error).message, {
        package: pkg,
        scanned: snapshot.scanned,
        ...(snapshot.reason === undefined ? {} : { reason: snapshot.reason }),
      });
    }

    try {
      const record = await this.options.repository.create({ name, package: pkg, version, checksum, builtin, status: nextStatus });
      return jsonResponse(201, toPluginView(record));
    } catch (error) {
      if (error instanceof PluginNameConflictError) {
        return pluginError(409, 'PLUGIN_NAME_CONFLICT', error.message);
      }
      this.notify(asError(error), { phase: 'create' });
      return pluginError(503, 'UPSTREAM_UNAVAILABLE', '插件登记失败，稍后重试');
    }
  }

  private async handleList(): Promise<PluginHttpResponse> {
    try {
      const records = await this.options.repository.list();
      return jsonResponse(200, { items: records.map((record) => toPluginView(record)) });
    } catch (error) {
      this.notify(asError(error), { phase: 'list' });
      return pluginError(503, 'UPSTREAM_UNAVAILABLE', '插件列表读取失败，稍后重试');
    }
  }

  private async handleDetail(pluginId: string): Promise<PluginHttpResponse> {
    if (pluginId.trim() === '') return pluginError(400, 'INVALID_ARGUMENT', 'pluginId 不能为空');
    try {
      const record = await this.options.repository.get(pluginId);
      if (record === null) return pluginError(404, 'PLUGIN_NOT_FOUND', `插件不存在（${pluginId}）`);
      return jsonResponse(200, toPluginView(record));
    } catch (error) {
      this.notify(asError(error), { phase: 'detail' });
      return pluginError(503, 'UPSTREAM_UNAVAILABLE', '插件读取失败，稍后重试');
    }
  }

  private async handleUpdate(pluginId: string, request: PluginHttpRequest): Promise<PluginHttpResponse> {
    if (pluginId.trim() === '') return pluginError(400, 'INVALID_ARGUMENT', 'pluginId 不能为空');
    const raw = request.body ?? '';
    if (Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes) {
      return pluginError(400, 'INVALID_ARGUMENT', `body 超过上限 ${this.maxBodyBytes} 字节`, { field: 'body' });
    }
    const parsed = parseJson(raw);
    if (!parsed.ok) return parsed.response;

    const body = parsed.body;
    const patch: PluginUpdateInput = {};
    if (body.name !== undefined) {
      const name = readText(body, 'name', { pattern: NAME_RE });
      if (isFieldError(name)) return pluginError(400, 'INVALID_ARGUMENT', name.message, { field: name.field });
      patch.name = name;
    }
    if (body.package !== undefined) {
      const pkg = readText(body, 'package');
      if (isFieldError(pkg)) return pluginError(400, 'INVALID_ARGUMENT', pkg.message, { field: pkg.field });
      patch.package = pkg;
    }
    if (body.version !== undefined) {
      const version = readText(body, 'version');
      if (isFieldError(version)) return pluginError(400, 'INVALID_ARGUMENT', version.message, { field: version.field });
      patch.version = version;
    }
    if (body.checksum !== undefined) {
      const checksum = readChecksum(body);
      if (isFieldError(checksum)) return pluginError(400, 'INVALID_ARGUMENT', checksum.message, { field: checksum.field });
      patch.checksum = checksum;
    }
    const status = readStatus(body);
    if (isFieldError(status)) return pluginError(400, 'INVALID_ARGUMENT', status.message, { field: status.field });
    if (status !== undefined) patch.status = status;

    let current: RegisteredPlugin | null;
    try {
      current = await this.options.repository.get(pluginId);
    } catch (error) {
      this.notify(asError(error), { phase: 'update' });
      return pluginError(503, 'UPSTREAM_UNAVAILABLE', '插件读取失败，稍后重试');
    }
    if (current === null) return pluginError(404, 'PLUGIN_NOT_FOUND', `插件不存在（${pluginId}）`);

    // 包名/版本/校验值任一改动都重判「可用」：判定必须跟着当前登记内容走，不能吃旧快照。
    const nextPackage = patch.package ?? current.package;
    const snapshot = await this.snapshot('update');
    const builtin = findCatalogEntry(snapshot, nextPackage) !== null;
    const nextStatus = patch.status ?? current.status;
    try {
      assertUsableInPreset({ package: nextPackage, builtin, status: nextStatus });
    } catch (error) {
      return pluginError(409, 'PLUGIN_NOT_BUILTIN', asError(error).message, {
        package: nextPackage,
        scanned: snapshot.scanned,
        ...(snapshot.reason === undefined ? {} : { reason: snapshot.reason }),
      });
    }

    try {
      const record = await this.options.repository.update(pluginId, { ...patch, builtin });
      return jsonResponse(200, toPluginView(record));
    } catch (error) {
      if (error instanceof PluginNotFoundError) {
        return pluginError(404, 'PLUGIN_NOT_FOUND', `插件不存在（${pluginId}）`);
      }
      if (error instanceof PluginNameConflictError) {
        return pluginError(409, 'PLUGIN_NAME_CONFLICT', error.message);
      }
      this.notify(asError(error), { phase: 'update' });
      return pluginError(503, 'UPSTREAM_UNAVAILABLE', '插件更新失败，稍后重试');
    }
  }

  private async handleRemove(pluginId: string): Promise<PluginHttpResponse> {
    if (pluginId.trim() === '') return pluginError(400, 'INVALID_ARGUMENT', 'pluginId 不能为空');
    try {
      await this.options.repository.remove(pluginId);
      return jsonResponse(200, { pluginId, deleted: true });
    } catch (error) {
      if (error instanceof PluginNotFoundError) {
        return pluginError(404, 'PLUGIN_NOT_FOUND', `插件不存在（${pluginId}）`);
      }
      this.notify(asError(error), { phase: 'remove' });
      return pluginError(503, 'UPSTREAM_UNAVAILABLE', '插件删除失败，稍后重试');
    }
  }

  /**
   * `POST /v1/plugins/:id/verify`：拿登记值时逐字段对清单。
   * 顺序固定：先在不在清单（含扫不动降级）→ 再版本 → 最后校验值；一次只回第一个不符，不合并报错。
   */
  private async handleVerify(pluginId: string): Promise<PluginHttpResponse> {
    if (pluginId.trim() === '') return pluginError(400, 'INVALID_ARGUMENT', 'pluginId 不能为空');
    let record: RegisteredPlugin | null;
    try {
      record = await this.options.repository.get(pluginId);
    } catch (error) {
      this.notify(asError(error), { phase: 'verify' });
      return pluginError(503, 'UPSTREAM_UNAVAILABLE', '插件读取失败，稍后重试');
    }
    if (record === null) return pluginError(404, 'PLUGIN_NOT_FOUND', `插件不存在（${pluginId}）`);

    const snapshot = await this.snapshot('verify');
    const entry = findCatalogEntry(snapshot, record.package);
    if (entry === null) {
      return pluginError(409, 'PLUGIN_NOT_BUILTIN', `运行时层清单里没有 ${record.package}`, {
        pluginId,
        package: record.package,
        scanned: snapshot.scanned,
        ...(snapshot.reason === undefined ? {} : { reason: snapshot.reason }),
      });
    }
    if (entry.version !== record.version) {
      return pluginError(409, 'PLUGIN_VERSION_MISMATCH', '登记版本与运行时层不一致', {
        pluginId,
        registered: record.version,
        runtime: entry.version,
      });
    }
    if (entry.checksum !== record.checksum) {
      return pluginError(409, 'PLUGIN_CHECKSUM_MISMATCH', '登记校验值与运行时层不一致', {
        pluginId,
        registered: record.checksum,
        runtime: entry.checksum,
      });
    }

    // 校验通过 → 刷新判定位（这条记录现在确实是内置的），状态不擅自改（要不要 active 由 PATCH 明说）。
    try {
      const refreshed = await this.options.repository.update(pluginId, { builtin: true });
      return jsonResponse(200, {
        pluginId,
        builtin: true,
        verified: true,
        version: refreshed.version,
        checksum: refreshed.checksum,
        usableInPresets: refreshed.builtin && refreshed.status === 'active',
      });
    } catch (error) {
      this.notify(asError(error), { phase: 'verify' });
      return pluginError(503, 'UPSTREAM_UNAVAILABLE', '插件校验结果落库失败，稍后重试');
    }
  }

  private notify(error: Error, context: { phase: 'auth' | 'create' | 'list' | 'detail' | 'update' | 'remove' | 'verify' }): void {
    try {
      this.options.onError?.(error, context);
    } catch {
      // 观测自爆不拖垮响应
    }
  }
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

/**
 * 取请求体（B33-I03 真机修复，口径同 B30-I17 `readMountBody`）。
 *
 * Nest 的 Express 适配器在模块中间件之前就装了 `express.json()`；对 `application/json`
 * 请求，原始流已被它消费完，这里再 `for await (const chunk of req)` 只能读到空串——
 * 于是 `POST /v1/plugins` 带合法 JSON 一律 400「body 不能为空」。
 *
 * 口径：**已经解析过就直接用解析结果**（重新序列化成字符串，控制器那边仍只认 `string`），
 * 没解析过（非 json content-type）才读流。不改 `main.ts` 的 bodyParser 装配，也不引第二套解析器。
 * 超限回 `null`（调用方回 400）。
 */
export async function readPluginBody(req: IncomingMessage, limit: number): Promise<string | null> {
  const parsed = (req as IncomingMessage & { body?: unknown }).body;
  if (parsed !== undefined && parsed !== null && !Buffer.isBuffer(parsed)) {
    const text = typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
    return Buffer.byteLength(text, 'utf8') > limit ? null : text;
  }
  return readBody(req, limit);
}

export function createPluginNodeHandler(
  controller: PluginController,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      let body: string | null = '';
      try {
        const shellMethod = (req.method ?? 'GET').toUpperCase();
        if (shellMethod === 'POST' || shellMethod === 'PATCH') {
          body = await readPluginBody(req, controller.maxBodyBytes);
        }
      } catch {
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: { code: 'INVALID_ARGUMENT', message: 'body 读取失败或超限' } }));
        return;
      }
      if (body === null) {
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(
          JSON.stringify({ error: { code: 'INVALID_ARGUMENT', message: `body 超过上限 ${controller.maxBodyBytes} 字节` } }),
        );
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
