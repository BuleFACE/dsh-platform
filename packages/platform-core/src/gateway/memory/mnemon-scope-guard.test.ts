import { describe, expect, it } from 'vitest';
import type { ScopeContext } from '../../fourlib/fourlib.types.js';
import type { BackendHit } from './backends.js';
import { DshMnemonClient, type MnemonTransport } from './mnemon-client.js';
import { MnemonMemoryPort, isHitInScope } from './mnemon-memory-port.js';
import type { GatewayAuditRecord } from '../audit-sink.js';

class StubTransport implements MnemonTransport {
  hits: BackendHit[] = [];

  async add(): Promise<void> {}

  async recall(): Promise<{ hits: BackendHit[] }> {
    return { hits: this.hits };
  }
}

class RecordingSink {
  records: GatewayAuditRecord[] = [];
  async record(record: GatewayAuditRecord): Promise<void> {
    this.records.push(record);
  }
}

function portWith(hits: BackendHit[]) {
  const transport = new StubTransport();
  transport.hits = hits;
  const sink = new RecordingSink();
  const port = new MnemonMemoryPort(new DshMnemonClient(transport), sink);
  return { port, sink };
}

describe('BLK-5：召回命中在端口层按 ctx 白名单复核，越界丢弃并审计', () => {
  it('u1 私有记忆在 u2 ctx 下必须为空，且审计一条 rejected 记录', async () => {
    const { port, sink } = portWith([
      { key: 'm-leak', value: 'u1 私有记忆', scope: 'user', scopeId: 'u1', score: 0.9 },
    ]);

    const hits = await port.recall({ userId: 'u2' }, '记忆', 10);

    expect(hits).toEqual([]);
    expect(sink.records).toHaveLength(1);
    expect(sink.records[0]?.action).toBe('fourlib.memory.recall.rejected');
    expect(sink.records[0]?.scope).toBe('user');
    expect(sink.records[0]?.resourceId).toBe('u1');
    expect(sink.records[0]?.payload).toMatchObject({ key: 'm-leak', hitScopeId: 'u1' });
  });

  it('同主体命中正常透出；assistant/project 层越界同样丢弃', async () => {
    const ctx: ScopeContext = { userId: 'u1', assistantId: 'a1', projectId: 'p1' };
    const { port, sink } = portWith([
      { key: 'm-user', value: '用户记忆', scope: 'user', scopeId: 'u1' },
      { key: 'm-asst', value: '助手记忆', scope: 'assistant', scopeId: 'a1' },
      { key: 'm-proj', value: '项目记忆', scope: 'project', scopeId: 'p1' },
      { key: 'm-other-user', value: '他人用户记忆', scope: 'user', scopeId: 'u2' },
      { key: 'm-other-asst', value: '他人助手记忆', scope: 'assistant', scopeId: 'a2' },
      { key: 'm-other-proj', value: '他人项目记忆', scope: 'project', scopeId: 'p2' },
    ]);

    const hits = await port.recall(ctx, '', 10);

    expect(hits.map((h) => h.key)).toEqual(['m-user', 'm-asst', 'm-proj']);
    expect(sink.records).toHaveLength(3);
  });

  it('platform 层 scopeId 必须为 null；后端错标 scopeId 的平台命中丢弃', async () => {
    expect(isHitInScope({ scope: 'platform', scopeId: null }, {})).toBe(true);
    expect(isHitInScope({ scope: 'platform', scopeId: 'x' }, {})).toBe(false);
    const { port, sink } = portWith([
      { key: 'm-plat', value: '平台公共', scope: 'platform', scopeId: null },
      { key: 'm-plat-leak', value: '错标平台', scope: 'platform', scopeId: 'u1' },
    ]);
    const hits = await port.recall({}, '', 10);
    expect(hits.map((h) => h.key)).toEqual(['m-plat']);
    expect(sink.records).toHaveLength(1);
  });

  it('后端返回未知 scope 标签：不可信输入，一律拒绝', async () => {
    expect(
      isHitInScope({ scope: 'ghost' as never, scopeId: 'u1' }, { userId: 'u1' }),
    ).toBe(false);
  });
});
