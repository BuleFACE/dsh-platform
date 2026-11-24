/**
 * dsh-mnemon 客户端：记忆写入/召回的唯一正式通路。
 *
 * - transport 可注入：HTTP 实现走 `memory.add` / 召回接口；单测传 stub，不连外网。
 * - 后端 provider（mem0 等）由 mnemon 客户端内部复制/检索，网关端口不直接持有后端。
 */
import type { ScopeContext } from '../../fourlib/fourlib.types.js';
import { jsonPost } from './http.js';
import type { BackendHit, MnemonBackendProvider, MnemonMemoryRecord } from './backends.js';

export interface MnemonAddPayload {
  scope: ScopeContext;
  record: MnemonMemoryRecord;
}

export interface MnemonRecallPayload {
  scope: ScopeContext;
  query: string;
  limit: number;
}

export interface MnemonRecallResponse {
  hits: BackendHit[];
}

export interface MnemonTransport {
  add(payload: MnemonAddPayload): Promise<void>;
  recall(payload: MnemonRecallPayload): Promise<MnemonRecallResponse>;
}

export interface HttpMnemonOptions {
  endpoint: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** 四库契约 v1 的 Bearer token；留空不发送 Authorization */
  token?: string;
}

interface FourLibMemoryItem {
  key: string;
  value: string;
  scope: import('../../fourlib/fourlib.types.js').Scope;
  scopeId: string | null;
  score?: number;
  source?: string;
}

/** 按 docs/fourlib-endpoint-contract.md v1 拼装记忆请求体（不发送 mnemon 私有字段）。 */
function memoryScopeBody(scope: ScopeContext): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (scope.userId) body.userId = scope.userId;
  if (scope.assistantId) body.assistantId = scope.assistantId;
  if (scope.projectId) body.projectId = scope.projectId;
  return body;
}

export class HttpMnemonTransport implements MnemonTransport {
  constructor(private readonly options: HttpMnemonOptions) {}

  async add(payload: MnemonAddPayload): Promise<void> {
    await jsonPost(
      `${this.options.endpoint}/v1/memory/add`,
      { ...memoryScopeBody(payload.scope), entry: payload.record },
      {
        fetch: this.options.fetch,
        timeoutMs: this.options.timeoutMs,
        apiKey: this.options.token,
      },
    );
  }

  async recall(payload: MnemonRecallPayload): Promise<MnemonRecallResponse> {
    const res = await jsonPost<{ items?: FourLibMemoryItem[] }>(
      `${this.options.endpoint}/v1/memory/recall`,
      { ...memoryScopeBody(payload.scope), query: payload.query, limit: payload.limit },
      { fetch: this.options.fetch, timeoutMs: this.options.timeoutMs, apiKey: this.options.token },
    );
    const items = res.items ?? [];
    return {
      hits: items.map((item) => ({
        key: item.key,
        value: item.value,
        scope: item.scope,
        scopeId: item.scopeId,
        score: item.score,
      })),
    };
  }
}

export class DshMnemonClient {
  constructor(
    private readonly transport: MnemonTransport,
    private readonly backends: MnemonBackendProvider[] = [],
  ) {}

  /** 经 mnemon memory.add 写入；后端复制在 mnemon 内部完成 */
  async add(ctx: ScopeContext, record: MnemonMemoryRecord): Promise<void> {
    await this.transport.add({ scope: ctx, record });
    for (const backend of this.backends) {
      await backend.add(ctx, record);
    }
  }

  /** 经 mnemon 召回接口检索，并聚合各后端 provider（mem0 等）的 search 结果；命中作用域由端口层复核 */
  async recall(ctx: ScopeContext, query: string, limit: number): Promise<BackendHit[]> {
    const res = await this.transport.recall({ scope: ctx, query, limit });
    const hits = [...res.hits];
    for (const backend of this.backends) {
      hits.push(...(await backend.search(ctx, query, limit)));
    }
    return hits;
  }
}
