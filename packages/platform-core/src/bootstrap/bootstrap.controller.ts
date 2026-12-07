/**
 * B32-I09 · 引导端点 `POST /v1/bootstrap`（设计 v2.4 §3.5）。
 *
 * 契约逐字要点：
 * - 空库（智能体表为空）下返回**首个智能体与首把凭据**；组织已存在则复用，不新建、不撞唯一约束。
 * - 第二次调用 → `409 ALREADY_BOOTSTRAPPED`。
 * - 引导令牌来自部署侧 Secret（`DSH__BOOTSTRAP__TOKEN`）：**未配置 → fail-closed 403**；
 *   令牌缺失 / 不符 → `401 UNAUTHORIZED`（常量时间比较，不区分"没带"还是"错了"，防枚举）。
 * - 凭据明文只在本创建响应返回一次，响应之后任何接口都不可再取。
 *
 * 与既有身份三面同款：框架无关 `handleHttp()`（纯入参 → 纯出参），Nest / HTTP 薄壳在装配侧；
 * 本文件不连池、不读 env，服务与端口由装配侧注入。
 */

import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BootstrapConflictError, BootstrapService } from './bootstrap.service.js';

export const BOOTSTRAP_PATH = '/v1/bootstrap';
export const BOOTSTRAP_MAX_BODY_BYTES = 16 * 1024;

/* ───────────────────────────── HTTP 形状 ───────────────────────────── */

export interface BootstrapHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

export interface BootstrapHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** 端点最小形状（供装配侧挂载；与 `IdentityHttpEndpoint` 同构）。 */
export interface BootstrapEndpoint {
  handleHttp(request: BootstrapHttpRequest): Promise<BootstrapHttpResponse>;
}

export interface BootstrapControllerOptions {
  service: BootstrapService;
  /** 部署侧引导令牌（`DSH__BOOTSTRAP__TOKEN`）；空串 / 未配置 → fail-closed 403。 */
  bootstrapToken: string;
  maxBodyBytes?: number;
  onError?: (error: Error, context: { phase: 'auth' | 'body' | 'bootstrap' }) => void;
}

const JSON_HEADERS: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' };

function jsonResponse(status: number, payload: unknown): BootstrapHttpResponse {
  return { status, headers: { ...JSON_HEADERS }, body: JSON.stringify(payload) };
}

/** 契约 §1.3 错误信封。 */
export function bootstrapError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): BootstrapHttpResponse {
  return jsonResponse(status, { error: { code, message, ...(details === undefined ? {} : { details }) } });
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

/** 引导令牌认两种形状：`X-Bootstrap-Token` 头，或 `Authorization: Bearer <token>`。 */
function bootstrapTokenOf(headers: Record<string, string | undefined>): string | undefined {
  const direct = headerValue(headers, 'x-bootstrap-token');
  if (direct !== undefined && direct.trim() !== '') return direct.trim();
  return bearerOf(headers);
}

/** 常量时间比较；长度不等直接返回 false，不抛错。 */
function safeTokenEqual(provided: string, want: string): boolean {
  if (provided.length !== want.length) return false;
  return timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(want, 'utf8'));
}

/* ───────────────────────────── body ───────────────────────────── */

export interface BootstrapBody {
  agentName: string | null;
  orgName: string | null;
}

export type BootstrapBodyParse = { ok: true; body: BootstrapBody } | { ok: false; field: string; message: string };

/**
 * body 全可选：空 body / `{}` 走默认名。`name` 是 `agentName` 的别名（与既有 agent 端点请求词对齐）。
 * 这里只做形状与长度校验；名称归一在服务层做。
 */
export function parseBootstrapBody(raw: string | undefined): BootstrapBodyParse {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return { ok: true, body: { agentName: null, orgName: null } };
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

  const asTrimmedString = (key: string): string | null | 'invalid' => {
    const value = obj[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') return 'invalid';
    return value.trim();
  };

  const rawAgentName = asTrimmedString('agentName');
  if (rawAgentName === 'invalid') {
    return { ok: false, field: 'agentName', message: 'agentName 必须是字符串' };
  }
  const rawAlias = asTrimmedString('name');
  if (rawAlias === 'invalid') {
    return { ok: false, field: 'name', message: 'name 必须是字符串' };
  }
  const rawOrgName = asTrimmedString('orgName');
  if (rawOrgName === 'invalid') {
    return { ok: false, field: 'orgName', message: 'orgName 必须是字符串' };
  }

  const agentName = rawAgentName ?? rawAlias;
  const orgName = rawOrgName;

  if (agentName !== null && agentName.length > 64) {
    return { ok: false, field: 'agentName', message: 'agentName 最多 64 字' };
  }
  if (orgName !== null && orgName.length > 64) {
    return { ok: false, field: 'orgName', message: 'orgName 最多 64 字' };
  }
  return { ok: true, body: { agentName, orgName } };
}

/* ───────────────────────────── 控制器 ───────────────────────────── */

export class BootstrapController {
  readonly maxBodyBytes: number;

  constructor(private readonly options: BootstrapControllerOptions) {
    this.maxBodyBytes = options.maxBodyBytes ?? BOOTSTRAP_MAX_BODY_BYTES;
  }

  async handleHttp(request: BootstrapHttpRequest): Promise<BootstrapHttpResponse> {
    if (request.method.toUpperCase() !== 'POST' || request.path.split('?')[0] !== BOOTSTRAP_PATH) {
      return bootstrapError(404, 'NOT_FOUND', '端点不存在');
    }

    // ① 部署侧 Secret 未配置 → fail-closed（沿用身份三面休眠 403 口径，不裸奔）。
    const wantToken = (this.options.bootstrapToken ?? '').trim();
    if (wantToken === '') {
      return bootstrapError(403, 'FORBIDDEN', '未配置引导令牌（DSH__BOOTSTRAP__TOKEN），引导面不可用');
    }

    // ② 令牌缺失 / 不符 → 401，不区分原因防枚举。
    const provided = bootstrapTokenOf(request.headers);
    if (provided === undefined || provided === '' || !safeTokenEqual(provided, wantToken)) {
      return bootstrapError(401, 'UNAUTHORIZED', '引导令牌缺失或无效');
    }

    // ③ body（全可选）。
    const parsed = parseBootstrapBody(request.body);
    if (!parsed.ok) {
      return bootstrapError(400, 'INVALID_ARGUMENT', parsed.message, { field: parsed.field });
    }

    // ④ 引导：组织复用 / 新建 + 首智能体 + 首凭据。
    try {
      const result = await this.options.service.bootstrap({
        ...(parsed.body.agentName === null ? {} : { agentName: parsed.body.agentName }),
        ...(parsed.body.orgName === null ? {} : { orgName: parsed.body.orgName }),
      });
      return jsonResponse(201, {
        agentId: result.agentId,
        orgId: result.orgId,
        credentialId: result.credentialId,
        secret: result.secret,
        orgCreated: result.orgCreated,
        orgName: result.orgName,
        createdAt: result.createdAt,
      });
    } catch (error) {
      if (error instanceof BootstrapConflictError) {
        return bootstrapError(409, 'ALREADY_BOOTSTRAPPED', '已完成引导，智能体表非空');
      }
      this.options.onError?.(asError(error), { phase: 'bootstrap' });
      return bootstrapError(503, 'UPSTREAM_UNAVAILABLE', '引导落库失败，稍后重试');
    }
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/* ───────────────────────────── node 薄壳 ───────────────────────────── */

/** 给冒烟 / 直挂用：把 `IncomingMessage` 读成 `BootstrapHttpRequest`。 */
export async function readBootstrapRequest(
  request: IncomingMessage,
  maxBodyBytes = BOOTSTRAP_MAX_BODY_BYTES,
): Promise<BootstrapHttpRequest> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buf.length;
    if (size > maxBodyBytes) throw new Error('请求体过大');
    chunks.push(buf);
  }
  const headers: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(request.headers)) {
    headers[key] = Array.isArray(value) ? value[0] : value;
  }
  return {
    method: request.method ?? 'GET',
    path: request.url ?? '/',
    headers,
    body: Buffer.concat(chunks).toString('utf8'),
  };
}

export function writeBootstrapResponse(response: ServerResponse, result: BootstrapHttpResponse): void {
  response.statusCode = result.status;
  for (const [key, value] of Object.entries(result.headers)) response.setHeader(key, value);
  response.end(result.body);
}
