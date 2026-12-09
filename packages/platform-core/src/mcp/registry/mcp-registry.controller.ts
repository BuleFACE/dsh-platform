/**
 * B32-I13 · MCP 连接登记控制器（设计 v2.5 §3.6 MCP 连接行）。
 *
 * 端点：
 *   `POST   /v1/mcp/servers`              → 201 登记一条连接
 *   `GET    /v1/mcp/servers`              → 200 列表（视图脱敏，不回明文密钥）
 *   `GET    /v1/mcp/servers/:id`          → 200 详情（视图脱敏）
 *   `PATCH  /v1/mcp/servers/:id`          → 200 更新
 *   `DELETE /v1/mcp/servers/:id`          → 200 删除
 *   `POST   /v1/mcp/servers/:id/test`    → 200 测试连接（initialize + tools/list，10s 超时）
 *
 * 口径四条（台账 §5 · I13）：
 *   ① 两种传输 `stdio` / `streamable-http` 均可登记，不自创第三种；
 *   ② 明文密钥一律拒绝（`MCP_SECRET_INLINE_REJECTED`），只收引用型；引用形状非法
 *      `MCP_SECRET_REF_INVALID`、运行期引用缺失 `MCP_SECRET_REF_MISSING`，与明文被拒区分；
 *   ③ test 走 MCP `initialize` + `tools/list`，超时 10s；超时 / 连接失败 / 协议错误各有明确错误码；
 *   ④ 响应与日志脱敏：token、Authorization、私钥等密钥键一律打码，单测断言序列化响应不含明文。
 *
 * 边界：只做登记 + 测试连接；真实 MCP 客户端适配器归集成段，本条不引 MCP SDK 运行时依赖。
 */

import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  isMcpTransport,
  isValidSecretRef,
  McpRegistryConflictError,
  McpRegistryNotFoundError,
  type McpRegistryRepository,
  type McpServerCreateInput,
  type McpServerUpdateInput,
  type McpServerStatus,
  type RegisteredMcpServer,
  type SecretRef,
  type StdioConfig,
  type StreamableHttpConfig,
} from './mcp-registry.repository.js';

export const MCP_REGISTRY_PATH_PREFIX = '/v1/mcp/servers';
export const MCP_REGISTRY_MAX_BODY_BYTES = 16 * 1024;
/** test 动作默认超时 10s（设计口径，不许放宽成无超时）。 */
export const MCP_TEST_DEFAULT_TIMEOUT_MS = 10_000;

/* ───────────────────────────── 鉴权 ───────────────────────────── */

export const MCP_SCOPE = 'mcp:rw';

/**
 * scope 词表（逐字照抄 `agents.controller.ts`，唯一权威；改它必须改契约）。
 * 基础 8 词逐字未动（R4）；B32-I09 增补 `session:rw` / `plugin:rw` / `mcp:rw` 三词。
 */
export const MCP_SCOPE_VOCABULARY = [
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

/** 装配期自检：`/v1/mcp/servers` 认的词必须在词表内；词表漂移宁可起不来。 */
export function assertMcpScopeInVocabulary(): void {
  if (!(MCP_SCOPE_VOCABULARY as readonly string[]).includes(MCP_SCOPE)) {
    throw new Error(`mcp 端点用了词表外的 scope：${MCP_SCOPE}（词表只许 ${MCP_SCOPE_VOCABULARY.join('/')}）`);
  }
}

export interface McpSubject {
  uid: string;
  orgId?: string;
  scopes: string[];
  typ: 'user' | 'service' | 'agent';
}

export type McpAuthResult =
  | { ok: true; subject: McpSubject }
  | { ok: false; status: 401 | 403; code: 'UNAUTHORIZED' | 'TOKEN_SCOPE_MISMATCH'; message: string };

export interface McpAuthPort {
  authorize(headers: Record<string, string | undefined>): McpAuthResult;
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

/** 演示期静态令牌实现（fail-closed）；平台令牌验签归身份面，本条不重复实现。 */
export function staticMcpTokenAuth(options: { token: string | undefined; subject: McpSubject }): McpAuthPort {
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

export interface McpRegistryHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

export interface McpRegistryHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export type McpRegistryRoute =
  | { kind: 'collection' }
  | { kind: 'item'; serverId: string }
  | { kind: 'test'; serverId: string };

/** 认 collection / item / test 三种形状；其余多级段一律 null。 */
export function matchMcpRegistryRoute(clean: string): McpRegistryRoute | null {
  if (/^\/v1\/mcp\/servers\/?$/.test(clean)) return { kind: 'collection' };
  const test = /^\/v1\/mcp\/servers\/([^/]+)\/test\/?$/.exec(clean);
  if (test !== null) return { kind: 'test', serverId: decodeURIComponent(test[1] ?? '') };
  const item = /^\/v1\/mcp\/servers\/([^/]+)\/?$/.exec(clean);
  if (item !== null) return { kind: 'item', serverId: decodeURIComponent(item[1] ?? '') };
  return null;
}

function jsonResponse(status: number, payload: unknown): McpRegistryHttpResponse {
  return { status, headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(payload) };
}

/** 契约 §1.3 错误信封。 */
export function mcpRegistryError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): McpRegistryHttpResponse {
  return jsonResponse(status, { error: { code, message, ...(details === undefined ? {} : { details }) } });
}

/* ───────────────────────────── 脱敏 ───────────────────────────── */

/** 密钥键名：命中即把值打码，响应与日志都不回显原文。 */
const SECRET_KEY_PATTERN = /secret|token|authorization|api[-_]?key|private[-_]?key|password|passwd|credential/i;

/** 内联密钥字段名：出现在 `secretRef` 子树之外即判明文密钥被拒。 */
const INLINE_SECRET_FIELD = /^(secret|apikey|api_key|token|accesstoken|access_token|authorization|privatekey|private_key|password|passwd|credential)$/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 递归扫描内联明文密钥；`secretRef` 子树是引用形状，不下钻判明文。 */
function findInlineSecret(node: unknown, path: string[]): string | null {
  if (Array.isArray(node)) {
    for (const [index, item] of node.entries()) {
      const hit = findInlineSecret(item, [...path, String(index)]);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (!isPlainRecord(node)) return null;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'secretRef') continue;
    const isSecretField = INLINE_SECRET_FIELD.test(key) || SECRET_KEY_PATTERN.test(key);
    if (isSecretField && value !== null && value !== undefined && value !== '') {
      return [...path, key].join('.');
    }
    const hit = findInlineSecret(value, [...path, key]);
    if (hit !== null) return hit;
  }
  return null;
}

function redactMap(map: Record<string, string> | null | undefined): Record<string, string> | undefined {
  if (map === null || map === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(map)) {
    out[key] = SECRET_KEY_PATTERN.test(key) ? '***' : value;
  }
  return out;
}

/* ───────────────────────────── 测试连接端口 ───────────────────────────── */

export interface McpToolSummary {
  name: string;
  description?: string;
}

export interface McpTestServerInfo {
  name?: string;
  version?: string;
}

export interface McpTestSuccess {
  ok: true;
  tools: McpToolSummary[];
  serverInfo?: McpTestServerInfo;
}

/** 测试连接失败的归一错误；code 与控制器错误码一一对应。 */
export type McpTestFailureCode =
  | 'MCP_TEST_TIMEOUT'
  | 'MCP_TEST_CONNECT_FAILED'
  | 'MCP_TEST_PROTOCOL_ERROR'
  | 'MCP_SECRET_REF_MISSING';

export class McpTestTimeoutError extends Error {
  readonly code: McpTestFailureCode = 'MCP_TEST_TIMEOUT';
  constructor(message = '测试连接超时') {
    super(message);
    this.name = 'McpTestTimeoutError';
  }
}

export class McpTestConnectError extends Error {
  readonly code: McpTestFailureCode = 'MCP_TEST_CONNECT_FAILED';
  constructor(message = '测试连接失败') {
    super(message);
    this.name = 'McpTestConnectError';
  }
}

export class McpTestProtocolError extends Error {
  readonly code: McpTestFailureCode = 'MCP_TEST_PROTOCOL_ERROR';
  constructor(message = 'MCP 协议错误') {
    super(message);
    this.name = 'McpTestProtocolError';
  }
}

export class McpSecretRefMissingError extends Error {
  readonly code: McpTestFailureCode = 'MCP_SECRET_REF_MISSING';
  constructor(message = '引用的密钥不存在') {
    super(message);
    this.name = 'McpSecretRefMissingError';
  }
}

export interface McpConnectionTester {
  /** 对已登记连接跑 initialize + tools/list；超时由端口内部按 timeoutMs 执行。 */
  test(server: RegisteredMcpServer, options: { timeoutMs: number }): Promise<McpTestSuccess>;
}

/* ───────────────────────────── 出参视图 ───────────────────────────── */

export interface McpServerView {
  serverId: string;
  name: string;
  transport: RegisteredMcpServer['transport'];
  status: McpServerStatus;
  stdio?: StdioConfig;
  http?: StreamableHttpConfig;
  secretRef: SecretRef | null;
  createdAt: string;
  updatedAt: string;
}

/** 视图：密钥键值打码；`secretRef` 只回引用，不回被引用的明文。 */
export function toMcpServerView(server: RegisteredMcpServer): McpServerView {
  const view: McpServerView = {
    serverId: server.serverId,
    name: server.name,
    transport: server.transport,
    status: server.status,
    secretRef: server.secretRef,
    createdAt: server.createdAt,
    updatedAt: server.updatedAt,
  };
  if (server.stdio !== null) {
    view.stdio = { command: server.stdio.command, args: server.stdio.args ? [...server.stdio.args] : [], env: redactMap(server.stdio.env) ?? {} };
  }
  if (server.http !== null) {
    view.http = { url: server.http.url, headers: redactMap(server.http.headers) ?? {} };
  }
  return view;
}

/* ───────────────────────────── body 解析 ───────────────────────────── */

function asStringMap(value: unknown): Record<string, string> | null {
  if (!isPlainRecord(value)) return null;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') return null;
    out[key] = item;
  }
  return out;
}

interface ParsedCreate {
  ok: true;
  body: McpServerCreateInput;
}

interface ParsedFailure {
  ok: false;
  status: 400;
  code: string;
  message: string;
  field: string;
}

type CreateParse = ParsedCreate | ParsedFailure;

interface ParsedConfig {
  ok: true;
  config: Pick<McpServerCreateInput, 'stdio' | 'http'>;
}

function parseTransportConfig(
  transport: unknown,
  body: Record<string, unknown>,
): ParsedConfig | ParsedFailure {
  if (!isMcpTransport(transport)) {
    return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'transport 必须是 stdio 或 streamable-http', field: 'transport' };
  }
  if (transport === 'stdio') {
    const raw = body.stdio;
    if (!isPlainRecord(raw)) {
      return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'stdio 传输必须带 stdio 配置', field: 'stdio' };
    }
    const command = typeof raw.command === 'string' ? raw.command.trim() : '';
    if (command === '') {
      return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'stdio.command 不能为空', field: 'stdio.command' };
    }
    const args = Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === 'string') : [];
    const env = asStringMap(raw.env ?? {});
    if (env === null) {
      return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'stdio.env 必须是字符串键值对', field: 'stdio.env' };
    }
    return { ok: true, config: { stdio: { command, args, env } } };
  }
  const raw = body.http;
  if (!isPlainRecord(raw)) {
    return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'streamable-http 传输必须带 http 配置', field: 'http' };
  }
  const url = typeof raw.url === 'string' ? raw.url.trim() : '';
  if (!/^https?:\/\//.test(url)) {
    return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'http.url 必须是 http(s) 地址', field: 'http.url' };
  }
  const headers = asStringMap(raw.headers ?? {});
  if (headers === null) {
    return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'http.headers 必须是字符串键值对', field: 'http.headers' };
  }
  return { ok: true, config: { http: { url, headers } } };
}

interface ParsedSecretRef {
  ok: true;
  ref: SecretRef | null;
}

function parseSecretRef(value: unknown): ParsedSecretRef | ParsedFailure {
  if (value === undefined || value === null) return { ok: true, ref: null };
  if (!isValidSecretRef(value)) {
    return { ok: false, status: 400, code: 'MCP_SECRET_REF_INVALID', message: 'secretRef 形状非法：provider 须为 env/secret，name 不能为空', field: 'secretRef' };
  }
  return { ok: true, ref: value };
}

function parseCreateBody(raw: string): CreateParse {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'body 不能为空', field: 'body' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'body 不是合法 JSON', field: 'body' };
  }
  if (!isPlainRecord(parsed)) return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'body 必须是对象', field: 'body' };

  const inlineHit = findInlineSecret(parsed, []);
  if (inlineHit !== null) {
    return {
      ok: false,
      status: 400,
      code: 'MCP_SECRET_INLINE_REJECTED',
      message: '不接受内联明文密钥；请用 secretRef 引用（环境变量名 / Secret）',
      field: inlineHit,
    };
  }

  const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
  if (name === '') return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'name 不能为空', field: 'name' };

  const config = parseTransportConfig(parsed.transport, parsed);
  if (!config.ok) return config;

  const secretRef = parseSecretRef(parsed.secretRef);
  if (!secretRef.ok) return secretRef;

  return {
    ok: true,
    body: {
      name,
      transport: parsed.transport as McpServerCreateInput['transport'],
      ...config.config,
      ...(secretRef.ref === null ? {} : { secretRef: secretRef.ref }),
    },
  };
}

interface ParsedUpdate {
  ok: true;
  patch: McpServerUpdateInput;
}

type UpdateParse = ParsedUpdate | ParsedFailure;

function parseUpdateBody(raw: string): UpdateParse {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'body 不能为空', field: 'body' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'body 不是合法 JSON', field: 'body' };
  }
  if (!isPlainRecord(parsed)) return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'body 必须是对象', field: 'body' };

  const inlineHit = findInlineSecret(parsed, []);
  if (inlineHit !== null) {
    return {
      ok: false,
      status: 400,
      code: 'MCP_SECRET_INLINE_REJECTED',
      message: '不接受内联明文密钥；请用 secretRef 引用（环境变量名 / Secret）',
      field: inlineHit,
    };
  }

  const patch: McpServerUpdateInput = {};
  if (parsed.name !== undefined) {
    const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
    if (name === '') return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'name 不能为空', field: 'name' };
    patch.name = name;
  }
  if (parsed.status !== undefined) {
    if (parsed.status !== 'active' && parsed.status !== 'disabled') {
      return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'status 必须是 active 或 disabled', field: 'status' };
    }
    patch.status = parsed.status;
  }
  if (parsed.stdio !== undefined) {
    if (!isPlainRecord(parsed.stdio)) return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'stdio 配置必须是对象', field: 'stdio' };
    const command = typeof parsed.stdio.command === 'string' ? parsed.stdio.command.trim() : '';
    if (command === '') return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'stdio.command 不能为空', field: 'stdio.command' };
    const env = asStringMap(parsed.stdio.env ?? {});
    if (env === null) return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'stdio.env 必须是字符串键值对', field: 'stdio.env' };
    patch.stdio = {
      command,
      args: Array.isArray(parsed.stdio.args) ? parsed.stdio.args.filter((a): a is string => typeof a === 'string') : [],
      env,
    };
  }
  if (parsed.http !== undefined) {
    if (!isPlainRecord(parsed.http)) return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'http 配置必须是对象', field: 'http' };
    const url = typeof parsed.http.url === 'string' ? parsed.http.url.trim() : '';
    if (!/^https?:\/\//.test(url)) return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'http.url 必须是 http(s) 地址', field: 'http.url' };
    const headers = asStringMap(parsed.http.headers ?? {});
    if (headers === null) return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: 'http.headers 必须是字符串键值对', field: 'http.headers' };
    patch.http = { url, headers };
  }
  if (parsed.secretRef !== undefined) {
    const secretRef = parseSecretRef(parsed.secretRef);
    if (!secretRef.ok) return secretRef;
    patch.secretRef = secretRef.ref;
  }
  return { ok: true, patch };
}

/* ───────────────────────────── 控制器 ───────────────────────────── */

export interface McpRegistryControllerOptions {
  auth: McpAuthPort;
  repository: McpRegistryRepository;
  tester: McpConnectionTester;
  maxBodyBytes?: number;
  timeoutMs?: number;
  onError?: (error: Error, context: { phase: 'auth' | 'create' | 'list' | 'detail' | 'update' | 'remove' | 'test' }) => void;
}

export class McpRegistryController {
  readonly maxBodyBytes: number;
  readonly timeoutMs: number;

  constructor(private readonly options: McpRegistryControllerOptions) {
    this.maxBodyBytes = options.maxBodyBytes ?? MCP_REGISTRY_MAX_BODY_BYTES;
    this.timeoutMs = options.timeoutMs ?? MCP_TEST_DEFAULT_TIMEOUT_MS;
    assertMcpScopeInVocabulary();
  }

  async handleHttp(request: McpRegistryHttpRequest): Promise<McpRegistryHttpResponse> {
    const method = (request.method ?? 'GET').toUpperCase();
    const clean = (request.path.split('?')[0] ?? '').replace(/\/+$/, '');
    const route = matchMcpRegistryRoute(clean);
    if (route === null) return mcpRegistryError(404, 'NOT_FOUND', '路由不存在');

    const auth = this.options.auth.authorize(request.headers);
    if (!auth.ok) {
      this.notify(new Error(`MCP 登记鉴权失败：${auth.code}`), { phase: 'auth' });
      return mcpRegistryError(auth.status, auth.code, auth.message);
    }
    if (!this.hasMcpScope(auth.subject)) {
      return mcpRegistryError(403, 'TOKEN_SCOPE_MISMATCH', `令牌 scope 不覆盖 ${MCP_SCOPE}`);
    }

    if (route.kind === 'collection' && method === 'POST') return this.handleCreate(request);
    if (route.kind === 'collection' && method === 'GET') return this.handleList();
    if (route.kind === 'item' && method === 'GET') return this.handleDetail(route.serverId);
    if (route.kind === 'item' && method === 'PATCH') return this.handleUpdate(route.serverId, request);
    if (route.kind === 'item' && method === 'DELETE') return this.handleRemove(route.serverId);
    if (route.kind === 'test' && method === 'POST') return this.handleTest(route.serverId);
    return mcpRegistryError(404, 'NOT_FOUND', `不支持 ${method} ${clean}`);
  }

  private hasMcpScope(subject: McpSubject): boolean {
    return subject.scopes.includes(MCP_SCOPE) || subject.scopes.includes('*');
  }

  private async handleCreate(request: McpRegistryHttpRequest): Promise<McpRegistryHttpResponse> {
    const raw = request.body ?? '';
    if (Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes) {
      return mcpRegistryError(400, 'INVALID_ARGUMENT', `body 超过上限 ${this.maxBodyBytes} 字节`, { field: 'body' });
    }
    const parsed = parseCreateBody(raw);
    if (!parsed.ok) {
      return mcpRegistryError(parsed.status, parsed.code, parsed.message, { field: parsed.field });
    }
    try {
      const record = await this.options.repository.create(parsed.body);
      return jsonResponse(201, toMcpServerView(record));
    } catch (error) {
      if (error instanceof McpRegistryConflictError) {
        return mcpRegistryError(409, 'MCP_NAME_CONFLICT', error.message);
      }
      this.notify(asError(error), { phase: 'create' });
      return mcpRegistryError(503, 'UPSTREAM_UNAVAILABLE', 'MCP 连接登记失败，稍后重试');
    }
  }

  private async handleList(): Promise<McpRegistryHttpResponse> {
    try {
      const records = await this.options.repository.list();
      return jsonResponse(200, { items: records.map((record) => toMcpServerView(record)) });
    } catch (error) {
      this.notify(asError(error), { phase: 'list' });
      return mcpRegistryError(503, 'UPSTREAM_UNAVAILABLE', 'MCP 连接列表读取失败，稍后重试');
    }
  }

  private async handleDetail(serverId: string): Promise<McpRegistryHttpResponse> {
    if (serverId.trim() === '') return mcpRegistryError(400, 'INVALID_ARGUMENT', 'serverId 不能为空');
    try {
      const record = await this.options.repository.get(serverId);
      if (record === null) return mcpRegistryError(404, 'MCP_SERVER_NOT_FOUND', `MCP 连接不存在（${serverId}）`);
      return jsonResponse(200, toMcpServerView(record));
    } catch (error) {
      this.notify(asError(error), { phase: 'detail' });
      return mcpRegistryError(503, 'UPSTREAM_UNAVAILABLE', 'MCP 连接读取失败，稍后重试');
    }
  }

  private async handleUpdate(serverId: string, request: McpRegistryHttpRequest): Promise<McpRegistryHttpResponse> {
    if (serverId.trim() === '') return mcpRegistryError(400, 'INVALID_ARGUMENT', 'serverId 不能为空');
    const raw = request.body ?? '';
    if (Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes) {
      return mcpRegistryError(400, 'INVALID_ARGUMENT', `body 超过上限 ${this.maxBodyBytes} 字节`, { field: 'body' });
    }
    const parsed = parseUpdateBody(raw);
    if (!parsed.ok) return mcpRegistryError(parsed.status, parsed.code, parsed.message, { field: parsed.field });
    try {
      const record = await this.options.repository.update(serverId, parsed.patch);
      return jsonResponse(200, toMcpServerView(record));
    } catch (error) {
      if (error instanceof McpRegistryNotFoundError) {
        return mcpRegistryError(404, 'MCP_SERVER_NOT_FOUND', `MCP 连接不存在（${serverId}）`);
      }
      if (error instanceof McpRegistryConflictError) {
        return mcpRegistryError(409, 'MCP_NAME_CONFLICT', error.message);
      }
      this.notify(asError(error), { phase: 'update' });
      return mcpRegistryError(503, 'UPSTREAM_UNAVAILABLE', 'MCP 连接更新失败，稍后重试');
    }
  }

  private async handleRemove(serverId: string): Promise<McpRegistryHttpResponse> {
    if (serverId.trim() === '') return mcpRegistryError(400, 'INVALID_ARGUMENT', 'serverId 不能为空');
    try {
      await this.options.repository.remove(serverId);
      return jsonResponse(200, { serverId, deleted: true });
    } catch (error) {
      if (error instanceof McpRegistryNotFoundError) {
        return mcpRegistryError(404, 'MCP_SERVER_NOT_FOUND', `MCP 连接不存在（${serverId}）`);
      }
      this.notify(asError(error), { phase: 'remove' });
      return mcpRegistryError(503, 'UPSTREAM_UNAVAILABLE', 'MCP 连接删除失败，稍后重试');
    }
  }

  private async handleTest(serverId: string): Promise<McpRegistryHttpResponse> {
    if (serverId.trim() === '') return mcpRegistryError(400, 'INVALID_ARGUMENT', 'serverId 不能为空');
    let record: RegisteredMcpServer | null;
    try {
      record = await this.options.repository.get(serverId);
    } catch (error) {
      this.notify(asError(error), { phase: 'test' });
      return mcpRegistryError(503, 'UPSTREAM_UNAVAILABLE', 'MCP 连接读取失败，稍后重试');
    }
    if (record === null) return mcpRegistryError(404, 'MCP_SERVER_NOT_FOUND', `MCP 连接不存在（${serverId}）`);

    try {
      const result = await this.options.tester.test(record, { timeoutMs: this.timeoutMs });
      return jsonResponse(200, { serverId, ok: true, tools: result.tools, ...(result.serverInfo === undefined ? {} : { serverInfo: result.serverInfo }) });
    } catch (error) {
      return this.mapTestError(asError(error), serverId);
    }
  }

  private mapTestError(error: Error, serverId: string): McpRegistryHttpResponse {
    const code = (error as { code?: string }).code;
    switch (code) {
      case 'MCP_TEST_TIMEOUT':
        return mcpRegistryError(504, 'MCP_TEST_TIMEOUT', error.message, { serverId });
      case 'MCP_TEST_CONNECT_FAILED':
        return mcpRegistryError(502, 'MCP_TEST_CONNECT_FAILED', error.message, { serverId });
      case 'MCP_TEST_PROTOCOL_ERROR':
        return mcpRegistryError(502, 'MCP_TEST_PROTOCOL_ERROR', error.message, { serverId });
      case 'MCP_SECRET_REF_MISSING':
        return mcpRegistryError(400, 'MCP_SECRET_REF_MISSING', error.message, { serverId });
      default:
        this.notify(error, { phase: 'test' });
        return mcpRegistryError(500, 'MCP_TEST_INTERNAL', '测试连接内部错误', { serverId });
    }
  }

  private notify(error: Error, context: { phase: 'auth' | 'create' | 'list' | 'detail' | 'update' | 'remove' | 'test' }): void {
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
 * 取请求体（B33-I03 真机修复，口径同 B30-I17 `readMountBody` / plugin `readPluginBody`）。
 *
 * Nest 的 Express 适配器在模块中间件之前就装了 `express.json()`；对 `application/json`
 * 请求，原始流已被它消费完，这里再读流只能读到空串。已经解析过就把解析结果重新序列化成
 * 字符串（控制器仍只认 `string`），没解析过才读流；超限回 `null`（调用方回 400）。
 */
export async function readMcpRegistryBody(req: IncomingMessage, limit: number): Promise<string | null> {
  const parsed = (req as IncomingMessage & { body?: unknown }).body;
  if (parsed !== undefined && parsed !== null && !Buffer.isBuffer(parsed)) {
    const text = typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
    return Buffer.byteLength(text, 'utf8') > limit ? null : text;
  }
  return readBody(req, limit);
}

export function createMcpRegistryNodeHandler(
  controller: McpRegistryController,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      let body: string | null = '';
      try {
        const shellMethod = (req.method ?? 'GET').toUpperCase();
        if (shellMethod === 'POST' || shellMethod === 'PATCH') {
          body = await readMcpRegistryBody(req, controller.maxBodyBytes);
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
