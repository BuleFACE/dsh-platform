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
}

export class HttpMnemonTransport implements MnemonTransport {
  constructor(private readonly options: HttpMnemonOptions) {}

  async add(payload: MnemonAddPayload): Promise<void> {
    await jsonPost(`${this.options.endpoint}/memory.add`, payload as unknown as Record<string, unknown>, {
      fetch: this.options.fetch,
      timeoutMs: this.options.timeoutMs,
    });
  }

  async recall(payload: MnemonRecallPayload): Promise<MnemonRecallResponse> {
    return jsonPost<MnemonRecallResponse>(
      `${this.options.endpoint}/memory.recall`,
      payload as unknown as Record<string, unknown>,
      { fetch: this.options.fetch, timeoutMs: this.options.timeoutMs },
    );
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
