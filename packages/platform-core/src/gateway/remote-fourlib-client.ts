/**
 * 四库远端 HTTP 客户端（knowledge / rule / param）。
 *
 * 只实现 `docs/fourlib-endpoint-contract.md` v1 的读路径；不读 process.env、不拼业务地址，
 * endpoint / token / timeout / limit 全部由 PlatformConfig 注入。
 */
import type { MergedEntry, Scope } from '../fourlib/fourlib.types.js';
import { SCOPES, validateIdentity } from '../fourlib/fourlib.types.js';

export type RemoteResourceType = 'knowledge' | 'rule' | 'param';

export interface RemoteFourLibOptions {
  resourceType: RemoteResourceType;
  endpoint: string;
  token: string;
  timeoutMs: number;
  limit: number;
  fetch?: typeof fetch;
}

export type RemoteErrorCode =
  | 'FOURLIB_BAD_REQUEST'
  | 'FOURLIB_UNAUTHORIZED'
  | 'FOURLIB_FORBIDDEN'
  | 'FOURLIB_NOT_FOUND'
  | 'FOURLIB_RATE_LIMITED'
  | 'FOURLIB_UPSTREAM_ERROR'
  | 'FOURLIB_TIMEOUT'
  | 'FOURLIB_SCHEMA_INVALID';

export class FourLibRemoteError extends Error {
  constructor(
    public readonly code: RemoteErrorCode,
    message: string,
    public readonly status?: number,
    public readonly requestId?: string,
  ) {
    super(message);
    this.name = 'FourLibRemoteError';
  }
}

interface RemotePage {
  requestId: string;
  items: unknown[];
  nextPageToken: string | null;
}

interface RemoteParamItem {
  key: string;
  value: string;
  scope: Scope;
  scopeId: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(obj: Record<string, unknown>, field: string): string {
  const value = obj[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', `响应字段 ${field} 缺失或非字符串`);
  }
  return value;
}

function readScope(value: unknown): string {
  if (typeof value !== 'string' || !(SCOPES as readonly string[]).includes(value)) {
    throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', `响应 scope 非法: ${String(value)}`);
  }
  return value;
}

/**
 * 单资源校验：契约要求 resource.resourceType 与路径一致、scopeId 与 scope 匹配。
 * 复用本地 `validateIdentity`，保证远端与本地同一套作用域约束。
 */
function parseEntry(raw: unknown, expectedType: RemoteResourceType): MergedEntry {
  if (!isRecord(raw)) {
    throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', 'knowledge/rule 条目不是对象');
  }
  const key = readString(raw, 'key');
  if (raw.status !== 'unique' && raw.status !== 'conflict') {
    throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', `条目 ${key} status 非法`);
  }
  if (!Array.isArray(raw.layers)) {
    throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', `条目 ${key} layers 缺失`);
  }
  const layers = raw.layers.map((layer, index) => {
    if (!isRecord(layer) || !isRecord(layer.resource)) {
      throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', `条目 ${key} layers[${index}] 非法`);
    }
    const scope = readScope(layer.scope);
    const resource = parseResource(layer.resource, expectedType);
    return { scope: scope as MergedEntry['layers'][number]['scope'], resource };
  });
  if (!isRecord(raw.active)) {
    throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', `条目 ${key} active 缺失`);
  }
  const active = parseResource(raw.active, expectedType);
  if (active.key !== key) {
    throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', `条目 ${key} active.key 不一致`);
    }
  if (layers.length > 0 && !layers.some((l) => l.resource.key === active.key && l.resource.scope === active.scope)) {
    throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', `条目 ${key} active 不在 layers 内`);
  }
  return { key, status: raw.status, layers, active };
}

function parseResource(raw: Record<string, unknown>, expectedType: RemoteResourceType): MergedEntry['active'] {
  const key = readString(raw, 'key');
  const value = readString(raw, 'value');
  const scope = readScope(raw.scope);
  const resourceType = readString(raw, 'resourceType');
  if (resourceType !== expectedType) {
    throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', `resourceType ${resourceType} 与路径 ${expectedType} 不一致`);
  }
  const scopeIdRaw = raw.scopeId;
  const scopeId = scopeIdRaw === null || scopeIdRaw === undefined ? null : scopeIdRaw;
  try {
    validateIdentity({ scope, resourceType, scopeId, key });
  } catch (error) {
    throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', error instanceof Error ? error.message : String(error));
  }
  const createdAt = readString(raw, 'createdAt');
  const updatedAt = readString(raw, 'updatedAt');
  const label = raw.label;
  if (label !== undefined && typeof label !== 'string') {
    throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', `资源 ${key} label 非字符串`);
  }
  const payload = raw.payload;
  if (payload !== undefined && !isRecord(payload)) {
    throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', `资源 ${key} payload 非对象`);
  }
  return {
    key,
    value,
    scope: scope as MergedEntry['active']['scope'],
    scopeId: scopeId as string | null,
    resourceType,
    createdAt,
    updatedAt,
    ...(label !== undefined ? { label } : {}),
    ...(payload !== undefined ? { payload } : {}),
  };
}

function parseParam(raw: unknown): RemoteParamItem {
  if (!isRecord(raw)) {
    throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', 'param 条目不是对象');
  }
  const key = readString(raw, 'key');
  const value = readString(raw, 'value');
  const scope = readScope(raw.scope);
  const scopeIdRaw = raw.scopeId;
  const scopeId = scopeIdRaw === null || scopeIdRaw === undefined ? null : scopeIdRaw;
  try {
    validateIdentity({ scope, resourceType: 'param', scopeId, key });
  } catch (error) {
    throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', error instanceof Error ? error.message : String(error));
  }
  return { key, value, scope: scope as Scope, scopeId: scopeId as string | null };
}

function mapHttpError(status: number, requestId?: string): never {
  const requestSuffix = requestId ? `（requestId=${requestId}）` : '';
  if (status === 401) throw new FourLibRemoteError('FOURLIB_UNAUTHORIZED', `四库鉴权失败${requestSuffix}`, status, requestId);
  if (status === 403) throw new FourLibRemoteError('FOURLIB_FORBIDDEN', `四库拒绝访问${requestSuffix}`, status, requestId);
  if (status === 404) throw new FourLibRemoteError('FOURLIB_NOT_FOUND', `四库端点不存在${requestSuffix}`, status, requestId);
  if (status === 429) throw new FourLibRemoteError('FOURLIB_RATE_LIMITED', `四库限流${requestSuffix}`, status, requestId);
  if (status >= 500) throw new FourLibRemoteError('FOURLIB_UPSTREAM_ERROR', `四库上游 ${status}${requestSuffix}`, status, requestId);
  throw new FourLibRemoteError('FOURLIB_BAD_REQUEST', `四库请求非法 ${status}${requestSuffix}`, status, requestId);
}

function newRequestId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export class RemoteFourLibClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: RemoteFourLibOptions) {
    if (!options.endpoint) {
      throw new Error(`gateway.${options.resourceType}.enabled=true 但 endpoint 为空（fail-closed）`);
    }
    this.fetchImpl = options.fetch ?? fetch;
  }

  /** 读取一页；调用方负责按 nextPageToken 翻页 */
  async readPage(ctx: { userId?: string; assistantId?: string; projectId?: string }, pageToken?: string): Promise<RemotePage> {
    const url = new URL(this.options.endpoint);
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/${this.options.resourceType}/${this.options.resourceType === 'param' ? 'resolve' : 'entries'}`;
    if (ctx.userId) url.searchParams.set('userId', ctx.userId);
    if (ctx.assistantId) url.searchParams.set('assistantId', ctx.assistantId);
    if (ctx.projectId) url.searchParams.set('projectId', ctx.projectId);
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    url.searchParams.set('limit', String(this.options.limit));

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);
    const requestId = newRequestId();
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: this.headers(requestId),
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new FourLibRemoteError('FOURLIB_TIMEOUT', `四库 ${this.options.resourceType} 请求超时 ${this.options.timeoutMs}ms`);
      }
      throw new FourLibRemoteError('FOURLIB_UPSTREAM_ERROR', `四库 ${this.options.resourceType} 网络错误: ${stringify(error)}`);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) mapHttpError(response.status, requestId);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', `四库 ${this.options.resourceType} 响应不是 JSON`, response.status, requestId);
    }
    if (!isRecord(body)) {
      throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', `四库 ${this.options.resourceType} 响应不是对象`, response.status, requestId);
    }
    const responseRequestId = typeof body.requestId === 'string' ? body.requestId : requestId;
    if (!Array.isArray(body.items)) {
      throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', `四库 ${this.options.resourceType} items 缺失`, response.status, responseRequestId);
    }
    const nextPageToken = body.nextPageToken;
    if (nextPageToken !== null && nextPageToken !== undefined && typeof nextPageToken !== 'string') {
      throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', `四库 ${this.options.resourceType} nextPageToken 非法`, response.status, responseRequestId);
    }
    return { requestId: responseRequestId, items: body.items, nextPageToken: (nextPageToken ?? null) as string | null };
  }

  async listEntries(ctx: { userId?: string; assistantId?: string; projectId?: string }): Promise<MergedEntry[]> {
    if (this.options.resourceType === 'param') {
      throw new Error('param 端点请使用 resolveParams');
    }
    const result: MergedEntry[] = [];
    let pageToken: string | undefined;
    let pages = 0;
    do {
      const page = await this.readPage(ctx, pageToken);
      result.push(...page.items.map((item) => parseEntry(item, this.options.resourceType as 'knowledge' | 'rule')));
      if (page.nextPageToken && page.nextPageToken === pageToken) {
        throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', '四库分页游标未前进');
      }
      pageToken = page.nextPageToken ?? undefined;
      pages += 1;
      if (pages > 50) {
        throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', '四库分页超过 50 页，拒绝继续');
      }
    } while (pageToken);
    return result;
  }

  async resolveParams(ctx: { userId?: string; assistantId?: string; projectId?: string }): Promise<RemoteParamItem[]> {
    if (this.options.resourceType !== 'param') {
      throw new Error('仅 param 客户端可调用 resolveParams');
    }
    const result: RemoteParamItem[] = [];
    let pageToken: string | undefined;
    let pages = 0;
    do {
      const page = await this.readPage(ctx, pageToken);
      result.push(...page.items.map(parseParam));
      if (page.nextPageToken && page.nextPageToken === pageToken) {
        throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', '四库分页游标未前进');
      }
      pageToken = page.nextPageToken ?? undefined;
      pages += 1;
      if (pages > 50) {
        throw new FourLibRemoteError('FOURLIB_SCHEMA_INVALID', '四库分页超过 50 页，拒绝继续');
      }
    } while (pageToken);
    return result;
  }

  private headers(requestId: string): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-DSH-Client': 'platform-core',
      'X-DSH-Contract': 'fourlib-v1',
      'X-Request-Id': requestId,
    };
    if (this.options.token) headers.Authorization = `Bearer ${this.options.token}`;
    return headers;
  }
}

function stringify(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
