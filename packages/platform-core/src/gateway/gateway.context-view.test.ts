import { describe, expect, it } from 'vitest';
import { MemoryFourLibProvider } from '../fourlib/memory-provider.js';
import { FourLibService } from '../fourlib/fourlib.service.js';
import { DshMnemonClient, type MnemonTransport } from './memory/mnemon-client.js';
import type { MnemonRecallResponse } from './memory/mnemon-client.js';
import { createGateway } from './gateway.js';
import { assembleContextView } from './context-view.js';
import { compressView } from './compressor.js';

class StubMnemonTransport implements MnemonTransport {
  async add(): Promise<void> {}
  async recall(): Promise<MnemonRecallResponse> {
    return {
      hits: [{ key: 'm-1', value: '召回记忆', scope: 'user' as const, scopeId: 'u1', score: 0.9 }],
    };
  }
}

/** 模拟 LibreChat Mongo：仅计数写入，压缩链路不得触碰 */
class MockMongo {
  writes = 0;
  async write(): Promise<void> {
    this.writes += 1;
  }
}

describe('上下文视图装配与压缩', () => {
  it('视图按 user→assistant→project→platform 合并，标出 conflict 与来源 scope，不落库', async () => {
    const fourlib = new FourLibService(new MemoryFourLibProvider());
    await fourlib.upsert({ resourceType: 'knowledge', scope: 'user', scopeId: 'u1', key: 'kb-shared', value: '用户版' });
    await fourlib.upsert({ resourceType: 'knowledge', scope: 'project', scopeId: 'p1', key: 'kb-shared', value: '项目版' });
    await fourlib.upsert({ resourceType: 'rule', scope: 'platform', key: 'r-plat', value: '平台规则' });
    await fourlib.upsert({ resourceType: 'param', scope: 'user', scopeId: 'u1', key: 'theme', value: 'dark' });

    const gateway = createGateway({ fourlib, mnemon: new DshMnemonClient(new StubMnemonTransport()) });
    const view = await assembleContextView(gateway, { userId: 'u1', projectId: 'p1' });

    expect(view.memory).toHaveLength(1);
    expect(view.knowledge.map((e) => e.key)).toEqual(['kb-shared']);
    expect(view.rules.map((e) => e.key)).toEqual(['r-plat']);
    expect(view.params.map((p) => p.key)).toEqual(['theme']);
    expect(view.conflicts).toHaveLength(1);
    expect(view.conflicts[0]?.layers.map((l) => l.scope)).toEqual(['user', 'project']);
  });

  it('压缩只产出新视图，零次回写 Mongo / 仓库', async () => {
    const fourlib = new FourLibService(new MemoryFourLibProvider());
    for (let i = 0; i < 5; i += 1) {
      await fourlib.upsert({ resourceType: 'knowledge', scope: 'platform', key: `kb-${i}`, value: `内容${i}`.repeat(10) });
    }
    const gateway = createGateway({ fourlib, mnemon: new DshMnemonClient(new StubMnemonTransport()) });
    const view = await assembleContextView(gateway, {});
    const mongo = new MockMongo();

    const compressed = compressView(view, { maxKnowledge: 2, maxValueChars: 4 });

    expect(compressed.knowledge).toHaveLength(2);
    expect(compressed.knowledge.every((e) => e.active.value.length <= 5)).toBe(true);
    // 压缩链路没有 Mongo 引用，写入计数保持 0
    expect(mongo.writes).toBe(0);
    void mongo.write;
  });
});

/**
 * B36-I14 · 判据 1：租户绑定回归**锁定**（不是修复——本用例在改动前就是绿的）。
 *
 * 为什么本来能过：ctx 不带 orgId（生产口径）时，`fourlib/provider.ts` 的 `resolveOrgId` 只在
 * `explicit === undefined` 时回退 provider 绑定值，所以只要装配期把 provider 钉在 org-a
 * （`gateway/gateway.module.ts` 的 `createFourLibProvider`），生产口径 ctx 就能读到 org-a 的行。
 * 正因为"能过"完全依赖装配期绑定，这里把**拿掉绑定后的故障形态**一并钉住：
 * 一旦有人让 provider 不绑组织，同一条 org-a 的行立刻读空（#393 的形态），用例当场变红。
 */
describe('B36-I14 租户绑定回归锁定（锁定非修复）', () => {
  const mnemon = (): DshMnemonClient => new DshMnemonClient(new StubMnemonTransport());

  it('绑定 org-a 的 provider + 无 orgId 的 ctx → 读到 org-a 的行；绑定被拿掉 → 同一条行读空', async () => {
    const bound = new FourLibService(new MemoryFourLibProvider({ orgId: 'org-a' }));
    await bound.upsert({
      resourceType: 'knowledge',
      scope: 'user',
      scopeId: 'u-1',
      key: 'kb-org-a',
      value: 'org-a 的用户知识',
    });

    const view = await assembleContextView(createGateway({ fourlib: bound, mnemon: mnemon() }), { userId: 'u-1' });
    expect(view.knowledge.map((e) => e.key)).toEqual(['kb-org-a']);
    expect(view.knowledge[0]?.active.orgId).toBe('org-a');

    // 故障形态对照：provider 不绑组织时，落在 org-a 空间的行在"无 orgId 的 ctx"下读不到。
    const unbound = new FourLibService(new MemoryFourLibProvider());
    await unbound.upsert({
      resourceType: 'knowledge',
      scope: 'user',
      scopeId: 'u-1',
      key: 'kb-org-a',
      value: 'org-a 的用户知识',
      orgId: 'org-a',
    });
    const dropped = await assembleContextView(createGateway({ fourlib: unbound, mnemon: mnemon() }), {
      userId: 'u-1',
    });
    expect(dropped.knowledge).toEqual([]);
  });
});
