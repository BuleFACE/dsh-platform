/**
 * mnemon 记忆端口：网关 MemoryPort 的正式实现。
 * 写入/召回全部委托 DshMnemonClient，端口本身不直连任何后端记忆库。
 */
import type { ScopeContext } from '../../fourlib/fourlib.types.js';
import type { MemoryPort, MemoryRecallHit, MemoryWrite } from '../ports.js';
import type { DshMnemonClient } from './mnemon-client.js';

export class MnemonMemoryPort implements MemoryPort {
  constructor(private readonly client: DshMnemonClient) {}

  async add(ctx: ScopeContext, entry: MemoryWrite): Promise<void> {
    await this.client.add(ctx, entry);
  }

  async recall(ctx: ScopeContext, query: string, limit = 10): Promise<MemoryRecallHit[]> {
    const hits = await this.client.recall(ctx, query, limit);
    return hits.map((hit) => ({ ...hit, source: 'mnemon' as const }));
  }
}
