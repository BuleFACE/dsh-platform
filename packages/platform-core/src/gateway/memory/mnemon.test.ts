import { describe, expect, it } from 'vitest';
import type { ScopeContext } from '../../fourlib/fourlib.types.js';
import type { BackendHit, MnemonBackendProvider, MnemonMemoryRecord } from './backends.js';
import {
  DshMnemonClient,
  type MnemonAddPayload,
  type MnemonRecallPayload,
  type MnemonTransport,
} from './mnemon-client.js';
import { MnemonMemoryPort } from './mnemon-memory-port.js';
import { Mem0MemoryProvider } from './mem0-provider.js';

const CTX: ScopeContext = { userId: 'u1', assistantId: 'a1', projectId: 'p1' };

class StubMnemonTransport implements MnemonTransport {
  adds: MnemonAddPayload[] = [];
  recalls: MnemonRecallPayload[] = [];

  async add(payload: MnemonAddPayload): Promise<void> {
    this.adds.push(payload);
  }

  async recall(payload: MnemonRecallPayload): Promise<{ hits: BackendHit[] }> {
    this.recalls.push(payload);
    return {
      hits: [
        { key: 'm-1', value: '经 mnemon 召回', scope: 'user' as const, scopeId: 'u1', score: 0.9 },
      ],
    };
  }
}

class StubBackend implements MnemonBackendProvider {
  readonly name = 'stub-backend';
  adds: Array<{ ctx: ScopeContext; record: MnemonMemoryRecord }> = [];

  async add(ctx: ScopeContext, record: MnemonMemoryRecord): Promise<void> {
    this.adds.push({ ctx, record });
  }

  async search(): Promise<[]> {
    return [];
  }
}

describe('记忆通路：mnemon 必经，mem0 仅为后端 provider', () => {
  it('写入经 mnemon memory.add；后端复制发生在 mnemon 内部，端口不直连后端', async () => {
    const transport = new StubMnemonTransport();
    const backend = new StubBackend();
    const client = new DshMnemonClient(transport, [backend]);
    const port = new MnemonMemoryPort(client);

    await port.add(CTX, { key: 'm-1', value: '一条记忆' });

    // mnemon 通路被调用
    expect(transport.adds).toHaveLength(1);
    expect(transport.adds[0]?.scope).toEqual(CTX);
    expect(transport.adds[0]?.record).toMatchObject({ key: 'm-1', value: '一条记忆' });
    // 后端由 mnemon 客户端内部复制
    expect(backend.adds).toHaveLength(1);
    expect(backend.adds[0]?.ctx).toEqual(CTX);
    // 端口本身不持有后端引用
    expect(Object.keys(port)).not.toContain('backends');
  });

  it('召回经 mnemon 召回接口，命中标记 source=mnemon', async () => {
    const transport = new StubMnemonTransport();
    const client = new DshMnemonClient(transport);
    const port = new MnemonMemoryPort(client);

    const hits = await port.recall(CTX, '记忆', 5);
    expect(transport.recalls).toHaveLength(1);
    expect(transport.recalls[0]?.query).toBe('记忆');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ key: 'm-1', value: '经 mnemon 召回', source: 'mnemon' });
  });

  it('Mem0 适配器：经注入的 stub fetch 调 /v3/memories 与 /v3/search，不连外网', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const stubFetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
      return {
        ok: true,
        status: 200,
        json: async () =>
          url.includes('/search')
            ? { results: [{ memory: 'mem0 命中', memory_id: 'mem0-1', score: 0.7 }] }
            : { id: 'x-1' },
      } as Response;
    }) as unknown as typeof fetch;

    const mem0 = new Mem0MemoryProvider({ endpoint: 'http://mem0.local', fetch: stubFetch });
    await mem0.add(CTX, { key: 'm-9', value: 'mem0 记忆' });
    const hits = await mem0.search(CTX, '记忆', 3);

    expect(calls[0]?.url).toBe('http://mem0.local/v3/memories');
    expect(calls[0]?.body).toMatchObject({ user_id: 'u1', agent_id: 'a1', project_id: 'p1', key: 'm-9' });
    expect(calls[1]?.url).toBe('http://mem0.local/v3/search');
    expect(hits).toMatchObject([{ key: 'mem0-1', value: 'mem0 命中', score: 0.7 }]);
  });
});
