/**
 * B32-I10b · 凭据签发、列表与吊销（设计 v2.4 §3.1 凭据行）。
 *
 * 端点：
 *   `POST   /v1/agents/:id/credentials`        → 201，**密钥只在本次响应返回一次**
 *   `GET    /v1/agents/:id/credentials`       → 200 列表，响应体**不含** secret/token/secret_hash
 *   `DELETE /v1/agents/:id/credentials/:cid`  → 200 吊销；吊销后该凭据换令牌立即 401（验签侧 `verifyCredential` 只取 active）
 *
 * 边界（台账 §5 · I10b）：
 *   - **不改 `identity.repository.ts`**：`issueCredential` / `listCredentials` / `revokeCredential` 均在位，
 *     本条只做 HTTP 形状、鉴权预检与序列化过滤；仓储缺「按智能体列表」时只读 `listCredentials(agentId)`，不新增仓储方法。
 *   - 明文 secret 不落库、不进日志、不回显；仓储只存 scrypt 哈希（I10 既有口径）。
 *   - 吊销后的 401 映射在 `/v1/auth/token`（`service-auth.controller.ts`）既有路径上：
 *     revoked 凭据不再出现在 active 列表，`verifyCredential` 回 mismatch → 401，本条不重复实现验签。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  AGENT_SCOPE,
  type AgentAuthPort,
  type AgentSubject,
} from './agents.controller.js';
import {
  type AgentCredential,
  type AgentIdentity,
  IdentityConflictError,
} from './identity.repository.js';

export const CREDENTIALS_PATH_PREFIX = '/v1/agents';
export const CREDENTIAL_MAX_BODY_BYTES = 8 * 1024;

/* ───────────────────────────── HTTP 形状 ───────────────────────────── */

export interface CredentialHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

export interface CredentialHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** 路由：collection（`…/credentials`）或 item（`…/credentials/:cid`）。 */
export type CredentialRoute =
  | { kind: 'collection'; agentId: string }
  | { kind: 'item'; agentId: string; credentialId: string };

/** 认 `/v1/agents/:id/credentials` 与 `/v1/agents/:id/credentials/:cid`；其余多级段一律 null。 */
export function matchCredentialRoute(clean: string): CredentialRoute | null {
  const collection = /^\/v1\/agents\/([^/]+)\/credentials\/?$/.exec(clean);
  if (collection !== null) {
    return { kind: 'collection', agentId: decodeURIComponent(collection[1] ?? '') };
  }
  const item = /^\/v1\/agents\/([^/]+)\/credentials\/([^/]+)\/?$/.exec(clean);
  if (item !== null) {
    return {
      kind: 'item',
      agentId: decodeURIComponent(item[1] ?? ''),
      credentialId: decodeURIComponent(item[2] ?? ''),
    };
  }
  return null;
}

function jsonResponse(status: number, payload: unknown): CredentialHttpResponse {
  return { status, headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(payload) };
}

/** 契约 §1.3 错误信封。 */
export function credentialError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): CredentialHttpResponse {
  return jsonResponse(status, { error: { code, message, ...(details === undefined ? {} : { details }) } });
}

/* ───────────────────────────── 端口 ───────────────────────────── */

/** 最小仓储形状：只引用 I10 既有三方法 + 预检取 agent；本条不新增仓储方法。 */
export interface CredentialRepositoryPort {
  getAgent(agentId: string): Promise<AgentIdentity | null>;
  issueCredential(input: { agentId: string; expiresAt?: Date | null }): Promise<{
    credential: AgentCredential;
    secret: string;
  }>;
  listCredentials(
    agentId: string,
    options?: { includeRevoked?: boolean; limit?: number },
  ): Promise<AgentCredential[]>;
  revokeCredential(credentialId: string): Promise<AgentCredential>;
}

export interface CredentialControllerOptions {
  auth: AgentAuthPort;
  repository: CredentialRepositoryPort;
  maxBodyBytes?: number;
  onError?: (error: Error, context: { phase: 'auth' | 'issue' | 'list' | 'revoke' }) => void;
}

/* ───────────────────────────── 出参 ───────────────────────────── */

/**
 * 凭据对外视图：**只回账本位字段**，不含 `secret` / `token` / `secret_hash`。
 * 仓储 `AgentCredential` 本身就不带哈希列；这里再显式列一遍字段，序列化层不过度展开。
 */
export interface CredentialView {
  credentialId: string;
  agentId: string;
  status: string;
  expiresAt: string | null;
  createdAt: string;
}

export function toCredentialView(credential: AgentCredential): CredentialView {
  return {
    credentialId: credential.credentialId,
    agentId: credential.agentId,
    status: credential.status,
    expiresAt: credential.expiresAt,
    createdAt: credential.createdAt,
  };
}

/* ───────────────────────────── body ───────────────────────────── */

interface IssueBody {
  expiresAt: Date | null;
}

type IssueBodyParse = { ok: true; body: IssueBody } | { ok: false; field: string; message: string };

/** 签发请求体：缺省 `{}`；`expiresAt` 可选 ISO 时刻，给了就必须可解析。 */
function parseIssueBody(raw: string): IssueBodyParse {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, body: { expiresAt: null } };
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
  const expiresRaw = obj.expiresAt;
  if (expiresRaw === undefined || expiresRaw === null) return { ok: true, body: { expiresAt: null } };
  if (typeof expiresRaw !== 'string' || expiresRaw.trim() === '') {
    return { ok: false, field: 'expiresAt', message: 'expiresAt 必须是 ISO 字符串或 null' };
  }
  const ms = Date.parse(expiresRaw);
  if (!Number.isFinite(ms)) return { ok: false, field: 'expiresAt', message: 'expiresAt 不是合法时刻' };
  return { ok: true, body: { expiresAt: new Date(ms) } };
}

/* ───────────────────────────── 控制器 ───────────────────────────── */

export class CredentialController {
  readonly maxBodyBytes: number;

  constructor(private readonly options: CredentialControllerOptions) {
    this.maxBodyBytes = options.maxBodyBytes ?? CREDENTIAL_MAX_BODY_BYTES;
  }

  async handleHttp(request: CredentialHttpRequest): Promise<CredentialHttpResponse> {
    const method = (request.method ?? 'GET').toUpperCase();
    const clean = (request.path.split('?')[0] ?? '').replace(/\/+$/, '');
    const route = matchCredentialRoute(clean);
    if (route === null) return credentialError(404, 'NOT_FOUND', '路由不存在');

    const auth = this.options.auth.authorize(request.headers);
    if (!auth.ok) {
      this.notify(new Error(`凭据鉴权失败：${auth.code}`), { phase: 'auth' });
      return credentialError(auth.status, auth.code, auth.message);
    }
    const subject = auth.subject;

    if (route.kind === 'collection' && method === 'POST') return this.handleIssue(route.agentId, request, subject);
    if (route.kind === 'collection' && method === 'GET') return this.handleList(route.agentId, subject);
    if (route.kind === 'item' && method === 'DELETE') return this.handleRevoke(route.agentId, route.credentialId, subject);
    return credentialError(404, 'NOT_FOUND', `不支持 ${method} ${clean}`);
  }

  /** 写/读预检：scope → agent 存在 → 跨 org 403。 */
  private async preflight(
    agentId: string,
    subject: AgentSubject,
    phase: 'issue' | 'list' | 'revoke',
  ): Promise<{ ok: true; agent: AgentIdentity } | { ok: false; response: CredentialHttpResponse }> {
    if (!this.hasAgentScope(subject)) {
      return { ok: false, response: credentialError(403, 'TOKEN_SCOPE_MISMATCH', `令牌 scope 不覆盖 ${AGENT_SCOPE}`) };
    }
    if (agentId.trim() === '') {
      return { ok: false, response: credentialError(400, 'INVALID_ARGUMENT', 'agentId 不能为空') };
    }
    let agent: AgentIdentity | null;
    try {
      agent = await this.options.repository.getAgent(agentId);
    } catch (error) {
      this.notify(asError(error), { phase });
      return { ok: false, response: credentialError(503, 'UPSTREAM_UNAVAILABLE', '智能体读取失败，稍后重试') };
    }
    if (agent === null) return { ok: false, response: credentialError(404, 'AGENT_NOT_FOUND', `agent 不存在（${agentId}）`) };
    if (subject.orgId !== undefined && agent.orgId !== subject.orgId) {
      return { ok: false, response: credentialError(403, 'ORG_MISMATCH', '跨组织访问被拒绝', { orgId: agent.orgId }) };
    }
    return { ok: true, agent };
  }

  private async handleIssue(
    agentId: string,
    request: CredentialHttpRequest,
    subject: AgentSubject,
  ): Promise<CredentialHttpResponse> {
    const preflight = await this.preflight(agentId, subject, 'issue');
    if (!preflight.ok) return preflight.response;

    if (preflight.agent.status === 'retired') {
      return credentialError(409, 'AGENT_NOT_ACTIVE', '已退役智能体不能签发凭据', { agentId });
    }

    const raw = request.body ?? '';
    if (Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes) {
      return credentialError(400, 'INVALID_ARGUMENT', `body 超过上限 ${this.maxBodyBytes} 字节`, { field: 'body' });
    }
    const parsed = parseIssueBody(raw);
    if (!parsed.ok) return credentialError(400, 'INVALID_ARGUMENT', parsed.message, { field: parsed.field });

    try {
      const { credential, secret } = await this.options.repository.issueCredential({
        agentId,
        expiresAt: parsed.body.expiresAt,
      });
      // 明文 secret 只在这一次响应里出现；后续列表/详情都不带它。
      return jsonResponse(201, { ...toCredentialView(credential), secret });
    } catch (error) {
      if (error instanceof IdentityConflictError) {
        return credentialError(409, 'CONFLICT', '凭据签发冲突', { agentId });
      }
      this.notify(asError(error), { phase: 'issue' });
      return credentialError(503, 'UPSTREAM_UNAVAILABLE', '凭据签发失败，稍后重试');
    }
  }

  private async handleList(agentId: string, subject: AgentSubject): Promise<CredentialHttpResponse> {
    const preflight = await this.preflight(agentId, subject, 'list');
    if (!preflight.ok) return preflight.response;

    try {
      const credentials = await this.options.repository.listCredentials(agentId, { includeRevoked: true });
      return jsonResponse(200, { items: credentials.map((item) => toCredentialView(item)) });
    } catch (error) {
      this.notify(asError(error), { phase: 'list' });
      return credentialError(503, 'UPSTREAM_UNAVAILABLE', '凭据列表读取失败，稍后重试');
    }
  }

  private async handleRevoke(
    agentId: string,
    credentialId: string,
    subject: AgentSubject,
  ): Promise<CredentialHttpResponse> {
    const preflight = await this.preflight(agentId, subject, 'revoke');
    if (!preflight.ok) return preflight.response;

    if (credentialId.trim() === '') {
      return credentialError(400, 'INVALID_ARGUMENT', 'credentialId 不能为空');
    }
    try {
      const revoked = await this.options.repository.revokeCredential(credentialId);
      // 吊销后凭据仍属于该 agent；跨属主的吊销由仓储条件 UPDATE 兜底（行数 0 → 下面 404）。
      if (revoked.agentId !== agentId) {
        return credentialError(404, 'CREDENTIAL_NOT_FOUND', `凭据不存在（${credentialId}）`);
      }
      return jsonResponse(200, toCredentialView(revoked));
    } catch (error) {
      if (error instanceof IdentityConflictError) {
        return credentialError(409, 'CONFLICT', '凭据吊销冲突', { credentialId });
      }
      // 仓储：凭据不存在或已吊销 → 归一 404（不区分，防枚举）。
      this.notify(asError(error), { phase: 'revoke' });
      return credentialError(404, 'CREDENTIAL_NOT_FOUND', `凭据不存在或已吊销（${credentialId}）`);
    }
  }

  private hasAgentScope(subject: AgentSubject): boolean {
    return subject.scopes.includes(AGENT_SCOPE) || subject.scopes.includes('*');
  }

  private notify(error: Error, context: { phase: 'auth' | 'issue' | 'list' | 'revoke' }): void {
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

export function createCredentialNodeHandler(
  controller: CredentialController,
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
