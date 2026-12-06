/**
 * B29-I40 · 管家 MCP 端点：`POST /mcp`（streamable-http）+ 服务令牌校验。
 *
 * 定位：I38/I39 交了 5 个工具（`task.create` / `task.update` / `task.get` / `schedule.create` / `org.members`），
 * 本条把它们挂到一个真实的 HTTP 端点上，供但丁（I44 的唤醒执行）在容器内回连。
 *
 * 四条硬口径：
 *   1. **服务令牌，不是用户令牌**。`/mcp` 的调用方是「管家进程」而不是某个终端用户，凭据是一枚**服务令牌**：
 *      `Authorization: Bearer <token>`（或 `X-Dsh-Service-Token`）。比对用 `timingSafeEqual`、先比长度、
 *      拒绝含空白；**未配置令牌时一律 401**（fail-closed）——没配凭据不是「免鉴权」，而是「谁也别进」。
 *      用户主令牌（`MainTokenService`）与内部令牌（`archive.internalToken`）都不是这枚，理由见回执：前者绑人、
 *      后者绑「门户→平台」这条边，混用会让「谁能调管家工具」失去边界。
 *   2. **组织上下文由平台注入，模型改不了**。`X-Dsh-Org-Id` / `X-Dsh-Trigger-Event` / `X-Dsh-Principal`
 *      由唤醒执行（I44）在建连时带上；`tools/call` 缺任何一项直接 `-32602`，不做「兜底用默认组织」。
 *   3. **streamable-http 的最小可用子集**：单端点、`POST` 收发 JSON-RPC、响应 `application/json`
 *      （规范允许服务端不升级为 SSE）；`initialize` 协商 `MCP-Protocol-Version` 并下发 `Mcp-Session-Id`，
 *      后续请求原样带回。**不支持** 服务端主动推送 / `GET` 长连 SSE（B29 的管家是请求-响应式，不需要）。
 *   4. **一具尸体不拖垮一个连接**：`tools/call` 里工具自己回 `isError`（I38/I39 的口径），端点再兜一层——
 *      工具抛异常 → JSON-RPC `-32603`，但连接继续可用；坏 JSON / 超大 body 只影响当次请求。
 *
 * 与 Nest 的关系：核心是**框架无关**的 `McpController.handleHttp()`（纯入参 → 纯出参），
 * 这样既能在 platform-core 进程里被 Nest 挂上（I46 装配），也能在冒烟里被 `http.createServer` 直接驱动
 * （esbuild 不支持 `emitDecoratorMetadata`，Nest 起不来，见回执）。`createMcpNodeHandler()` 就是那个薄壳。
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { OrgTools, OrgToolResult } from './tools/org-tools.js';
import type { TaskTools, TaskToolContext, TaskToolResult } from './tools/task-tools.js';

/** 端点路径（I46 装配与 I44 回连共用）。 */
export const MCP_ENDPOINT_PATH = '/mcp';
/** 本端点实现所依据的规范版本。 */
export const MCP_PROTOCOL_VERSION = '2025-03-26';
/** 可协商的版本集合（客户端要老版本时降级回它，避免直接拒）。 */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2025-06-18'] as const;
/** 服务令牌请求头（两选一，`Authorization` 优先）。 */
export const MCP_SERVICE_TOKEN_HEADER = 'x-dsh-service-token';
/** body 上限：工具参数是「一句话 + 几个 id」，256KB 已经很宽松。 */
export const MCP_MAX_BODY_BYTES = 256 * 1024;

const HEADER_ORG = 'x-dsh-org-id';
const HEADER_TRIGGER = 'x-dsh-trigger-event';
const HEADER_PRINCIPAL = 'x-dsh-principal';
const HEADER_SESSION = 'x-dsh-session-id';
const HEADER_AGENT = 'x-dsh-agent-id';

/* ───────────────────────────── 鉴权 ───────────────────────────── */

export type ServiceAuthResult =
  | { ok: true }
  | { ok: false; status: 401; code: 'UNAUTHORIZED' | 'MCP_TOKEN_MISCONFIGURED'; detail: string };

/** 服务令牌校验端口（I46 可以换成从 Secret 读的版本，逻辑不变）。 */
export interface McpServiceAuth {
  verify(token: string | undefined): ServiceAuthResult;
}

function constantTimeEqual(provided: string, expected: string): boolean {
  if (/\s/.test(provided)) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 固定服务令牌校验：`expected` 为空 → 一律 401（fail-closed），不静默放行。
 * 生产用 `platform` 的 secret 注入；测试用明文常量。
 */
export function staticServiceTokenAuth(expected: string | undefined): McpServiceAuth {
  const want = typeof expected === 'string' ? expected.trim() : '';
  return {
    verify(token: string | undefined): ServiceAuthResult {
      if (want === '') {
        return {
          ok: false,
          status: 401,
          code: 'MCP_TOKEN_MISCONFIGURED',
          detail: '服务令牌未配置（DSH_MCP_SERVICE_TOKEN），/mcp 一律拒绝',
        };
      }
      if (typeof token !== 'string' || token === '') {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', detail: '缺少服务令牌' };
      }
      if (!constantTimeEqual(token, want)) {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', detail: '服务令牌无效' };
      }
      return { ok: true };
    },
  };
}

/* ───────────────────────────── HTTP 形状 ───────────────────────────── */

export type McpHeaders = Record<string, string | undefined>;

export interface McpHttpRequest {
  method: string;
  headers: McpHeaders;
  body?: string;
}

export interface McpHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface McpControllerOptions {
  auth: McpServiceAuth;
  taskTools: Pick<TaskTools, 'definitions' | 'call'>;
  orgTools: Pick<OrgTools, 'definitions' | 'call'>;
  /** `initialize` 回给自己的名字/版本（排障时一眼看出是谁）。 */
  serverInfo?: { name: string; version: string };
  maxBodyBytes?: number;
  /** 观测回调；自爆不影响响应。 */
  onError?: (error: Error, context: { method?: string; tool?: string }) => void;
}

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcSuccess {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: unknown;
}

interface JsonRpcFailure {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: { code: number; message: string; data?: unknown };
}

/** JSON-RPC 错误码（够用即可，不自造体系）。 */
export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;

function jsonResponse(status: number, payload: unknown, extra: Record<string, string> = {}): McpHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extra },
    body: JSON.stringify(payload),
  };
}

function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcFailure {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function header(headers: McpHeaders, name: string): string | undefined {
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function extractToken(headers: McpHeaders): string | undefined {
  const auth = header(headers, 'authorization');
  if (auth !== undefined && auth !== '') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    return match === null ? undefined : (match[1] ?? '').trim();
  }
  const direct = header(headers, MCP_SERVICE_TOKEN_HEADER);
  return direct !== undefined && direct.trim() !== '' ? direct.trim() : undefined;
}

function acceptsJson(headers: McpHeaders): boolean {
  const accept = header(headers, 'accept');
  if (accept === undefined || accept.trim() === '') return true; // curl/脚本常常不带 Accept
  return /application\/json|\*\/\*|text\/event-stream/i.test(accept);
}

/** 唤醒上下文：三项缺一不可（组织边界 + 幂等键 + 调用者）。 */
export interface McpCallContext extends TaskToolContext {
  agentId?: string;
}

export type ContextResolution =
  | { ok: true; context: McpCallContext }
  | { ok: false; missing: string[] };

export function resolveCallContext(headers: McpHeaders, sessionId?: string): ContextResolution {
  const orgId = header(headers, HEADER_ORG)?.trim();
  const triggerEvent = header(headers, HEADER_TRIGGER)?.trim();
  const principal = header(headers, HEADER_PRINCIPAL)?.trim();
  const missing: string[] = [];
  if (!orgId) missing.push(HEADER_ORG);
  if (!triggerEvent) missing.push(HEADER_TRIGGER);
  if (!principal) missing.push(HEADER_PRINCIPAL);
  if (missing.length > 0) return { ok: false, missing };
  const explicitSession = header(headers, HEADER_SESSION)?.trim() ?? sessionId;
  const agentId = header(headers, HEADER_AGENT)?.trim();
  return {
    ok: true,
    context: {
      orgId: orgId as string,
      triggerEventId: triggerEvent as string,
      principalId: principal as string,
      ...(explicitSession === undefined || explicitSession === '' ? {} : { sessionId: explicitSession }),
      ...(agentId === undefined || agentId === '' ? {} : { agentId }),
    },
  };
}

/* ───────────────────────────── 工具汇总 ───────────────────────────── */

interface ToolLike {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/* ───────────────────────────── 控制器 ───────────────────────────── */

export class McpController {
  /** body 上限（薄壳也用它做流式截断，避免先收满再判）。 */
  readonly maxBodyBytes: number;
  private readonly serverInfo: { name: string; version: string };

  constructor(private readonly options: McpControllerOptions) {
    this.maxBodyBytes = options.maxBodyBytes ?? MCP_MAX_BODY_BYTES;
    this.serverInfo = options.serverInfo ?? { name: 'dsh-butler', version: '0.1.0' };
  }

  /** `tools/list` 的合并视图：先 task 后 org（顺序稳定，便于快照断言）。 */
  tools(): ToolLike[] {
    const tasks = this.options.taskTools.definitions() as ToolLike[];
    const orgs = this.options.orgTools.definitions() as ToolLike[];
    return [...tasks, ...orgs];
  }

  /** 只做能力发现，不起 HTTP：I46 装配时可直接 `app.post('/mcp', …)`。 */
  async callTool(name: string, args: Record<string, unknown> | undefined, context: McpCallContext): Promise<TaskToolResult | OrgToolResult> {
    const taskNames = this.options.taskTools.definitions().map((d) => d.name as string);
    if (taskNames.includes(name)) return this.options.taskTools.call(name, args, context);
    return this.options.orgTools.call(name, args, context);
  }

  /** 纯函数式入口：给一个请求，回一个响应（不碰 socket）。 */
  async handleHttp(request: McpHttpRequest): Promise<McpHttpResponse> {
    const method = (request.method ?? 'GET').toUpperCase();
    if (method !== 'POST') {
      return jsonResponse(405, rpcError(null, RPC_INVALID_REQUEST, `仅支持 POST ${MCP_ENDPOINT_PATH}（streamable-http）`), {
        allow: 'POST',
      });
    }

    const auth = this.options.auth.verify(extractToken(request.headers));
    if (!auth.ok) {
      this.notify(new Error(`MCP 鉴权失败：${auth.detail}`), { method });
      return jsonResponse(401, { error: { code: auth.code, message: auth.detail } });
    }

    if (!acceptsJson(request.headers)) {
      return jsonResponse(406, { error: { code: 'NOT_ACCEPTABLE', message: 'Accept 需包含 application/json' } });
    }

    const raw = request.body ?? '';
    if (Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes) {
      return jsonResponse(413, rpcError(null, RPC_INVALID_REQUEST, `body 超过上限 ${this.maxBodyBytes} 字节`));
    }

    let parsed: unknown;
    try {
      parsed = raw.trim() === '' ? undefined : JSON.parse(raw);
    } catch {
      return jsonResponse(400, rpcError(null, RPC_PARSE_ERROR, 'JSON 解析失败'));
    }
    if (parsed === undefined || parsed === null) {
      return jsonResponse(400, rpcError(null, RPC_INVALID_REQUEST, '空 body：需要 JSON-RPC 请求'));
    }

    const sessionHeader = header(request.headers, 'mcp-session-id');
    const sessionId = sessionHeader !== undefined && sessionHeader.trim() !== '' ? sessionHeader.trim() : undefined;
    // `initialize` 且客户端没带会话 → 下发一枚（后续请求原样带回；本端点不依赖它做状态）
    const isInitialize = !Array.isArray(parsed) && (parsed as { method?: unknown }).method === 'initialize';
    const issued = isInitialize && sessionId === undefined ? newMcpSessionId() : undefined;
    const sessionHeaders = issued === undefined ? this.sessionHeaders(sessionId) : { 'mcp-session-id': issued };

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) return jsonResponse(400, rpcError(null, RPC_INVALID_REQUEST, '空批量请求'));
      const results: Array<JsonRpcSuccess | JsonRpcFailure> = [];
      for (const item of parsed) {
        const one = await this.dispatchOne(item, request.headers, sessionId);
        if (one !== null) results.push(one);
      }
      // 全是通知（无 id）→ 202 无 body，与规范一致
      if (results.length === 0) return { status: 202, headers: {}, body: '' };
      return jsonResponse(200, results, sessionHeaders);
    }

    const single = await this.dispatchOne(parsed, request.headers, sessionId);
    if (single === null) return { status: 202, headers: sessionHeaders, body: '' };
    return jsonResponse(200, single, sessionHeaders);
  }

  private sessionHeaders(sessionId: string | undefined): Record<string, string> {
    return sessionId === undefined ? {} : { 'mcp-session-id': sessionId };
  }

  /** 单条 JSON-RPC：通知（无 id）返回 null（不回包）。 */
  private async dispatchOne(
    message: unknown,
    headers: McpHeaders,
    sessionId: string | undefined,
  ): Promise<JsonRpcSuccess | JsonRpcFailure | null> {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      return rpcError(null, RPC_INVALID_REQUEST, 'JSON-RPC 消息必须是对象');
    }
    const msg = message as Partial<JsonRpcRequest> & { id?: JsonRpcId };
    const id: JsonRpcId = msg.id === undefined ? null : (msg.id as JsonRpcId);
    const isNotification = msg.id === undefined;
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || msg.method === '') {
      return isNotification ? null : rpcError(id, RPC_INVALID_REQUEST, '需要 jsonrpc:"2.0" 与 method');
    }

    try {
      const result = await this.invoke(msg.method, msg.params ?? {}, headers, sessionId);
      if (result.kind === 'notification') return null;
      if (result.kind === 'error') return isNotification ? null : rpcError(id, result.code, result.message, result.data);
      return isNotification ? null : { jsonrpc: '2.0', id, result: result.value };
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.notify(err, { method: msg.method });
      return isNotification ? null : rpcError(id, RPC_INTERNAL_ERROR, `内部错误：${err.message}`);
    }
  }

  private async invoke(
    method: string,
    params: Record<string, unknown>,
    headers: McpHeaders,
    sessionId: string | undefined,
  ): Promise<
    | { kind: 'result'; value: unknown }
    | { kind: 'notification' }
    | { kind: 'error'; code: number; message: string; data?: unknown }
  > {
    switch (method) {
      case 'initialize': {
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
        const supported = (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested ?? '');
        return {
          kind: 'result',
          value: {
            protocolVersion: supported ? (requested as string) : MCP_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: this.serverInfo,
            instructions:
              '你是组织管家。工具的组织边界由平台注入，不要也不需要在参数里填 orgId/owner。' +
              '同一触发事件内重复调用写工具是幂等的。',
            ...(supported ? {} : { _requested: requested ?? null }),
          },
        };
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return { kind: 'notification' };
      case 'ping':
        return { kind: 'result', value: {} };
      case 'tools/list':
        return { kind: 'result', value: { tools: this.tools() } };
      case 'tools/call': {
        const name = params.name;
        if (typeof name !== 'string' || name === '') {
          return { kind: 'error', code: RPC_INVALID_PARAMS, message: 'tools/call 需要 name' };
        }
        const args = params.arguments;
        if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
          return { kind: 'error', code: RPC_INVALID_PARAMS, message: 'arguments 必须是对象' };
        }
        const resolved = resolveCallContext(headers, sessionId);
        if (!resolved.ok) {
          return {
            kind: 'error',
            code: RPC_INVALID_PARAMS,
            message: `缺少平台注入的调用上下文：${resolved.missing.join(', ')}`,
            data: { missing: resolved.missing },
          };
        }
        const result = await this.callTool(name, args as Record<string, unknown> | undefined, resolved.context);
        return { kind: 'result', value: result };
      }
      default:
        return { kind: 'error', code: RPC_METHOD_NOT_FOUND, message: `未知方法 ${method}` };
    }
  }

  private notify(error: Error, context: { method?: string; tool?: string }): void {
    try {
      this.options.onError?.(error, context);
    } catch {
      // 观测自爆不影响响应
    }
  }
}

/* ───────────────────────────── node 薄壳（冒烟/自托管用） ───────────────────────────── */

/**
 * 把控制器挂到裸 `http.Server` 上：读 body（带上限）→ `handleHttp` → 写响应。
 * 不在本文件里判定路径：调用方决定 `/mcp` 是否指向它（冒烟里就是唯一路由）。
 */
export function createMcpNodeHandler(controller: McpController): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res): void => {
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      size += chunk.length;
      if (size > controller.maxBodyBytes) {
        aborted = true;
        res.statusCode = 413;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify(rpcError(null, RPC_INVALID_REQUEST, 'body 超过上限')));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      const headers: McpHeaders = {};
      for (const [key, value] of Object.entries(req.headers)) {
        headers[key] = Array.isArray(value) ? value.join(', ') : value;
      }
      const body = Buffer.concat(chunks).toString('utf8');
      void controller
        .handleHttp({ method: req.method ?? 'GET', headers, body })
        .then((response) => {
          res.statusCode = response.status;
          for (const [key, value] of Object.entries(response.headers)) res.setHeader(key, value);
          res.end(response.body);
        })
        .catch((error: unknown) => {
          res.statusCode = 500;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.end(JSON.stringify(rpcError(null, RPC_INTERNAL_ERROR, error instanceof Error ? error.message : String(error))));
        });
    });
  };
}

/** 生成一次性 session id（`initialize` 时由调用方决定是否下发）。 */
export function newMcpSessionId(): string {
  return `mcp-${randomBytes(8).toString('hex')}`;
}
