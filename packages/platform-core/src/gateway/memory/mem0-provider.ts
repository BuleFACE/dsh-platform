/**
 * Mem0 后端适配器：mnemon 之下的 provider 之一。
 *
 * 注意边界：本适配器只能被 mnemon 客户端内部调用；网关端口与上层流程
 * 不得绕过 mnemon 直连 mem0。endpoint / apiKey 由 Options 注入，不在代码里硬编码。
 */
import type { ScopeContext } from '../../fourlib/fourlib.types.js';
import { jsonPost, type HttpPostOptions } from './http.js';
import type { BackendHit, MnemonBackendProvider, MnemonMemoryRecord } from './backends.js';

interface Mem0AddResponse {
  id: string;
}

interface Mem0SearchItem {
  memory: string;
  score?: number;
  memory_id?: string;
}

interface Mem0SearchResponse {
  results: Mem0SearchItem[];
}

export interface Mem0ProviderOptions extends HttpPostOptions {
  endpoint: string;
}

export class Mem0MemoryProvider implements MnemonBackendProvider {
  readonly name = 'mem0';

  constructor(private readonly options: Mem0ProviderOptions) {}

  async add(ctx: ScopeContext, record: MnemonMemoryRecord): Promise<void> {
    await jsonPost<Mem0AddResponse>(
      `${this.options.endpoint}/v3/memories`,
      {
        user_id: ctx.userId ?? null,
        agent_id: ctx.assistantId ?? null,
        project_id: ctx.projectId ?? null,
        ...record,
      },
      this.options,
    );
  }

  async search(ctx: ScopeContext, query: string, limit: number): Promise<BackendHit[]> {
    const res = await jsonPost<Mem0SearchResponse>(
      `${this.options.endpoint}/v3/search`,
      {
        query,
        user_id: ctx.userId ?? null,
        agent_id: ctx.assistantId ?? null,
        project_id: ctx.projectId ?? null,
        limit,
      },
      this.options,
    );
    return res.results.map((item, index) => ({
      key: item.memory_id ?? `mem0-${index}`,
      value: item.memory,
      scope: 'user' as const,
      scopeId: ctx.userId ?? null,
      score: item.score,
    }));
  }
}
