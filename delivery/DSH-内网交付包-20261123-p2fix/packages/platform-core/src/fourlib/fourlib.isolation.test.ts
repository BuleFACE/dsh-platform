import { describe, expect, it } from 'vitest';
import { MemoryFourLibProvider } from './memory-provider.js';
import { FourLibService } from './fourlib.service.js';

async function keysOf(service: FourLibService, type: 'memory' | 'knowledge', context: {
  userId?: string;
  assistantId?: string;
  projectId?: string;
}): Promise<string[]> {
  const merged = await service.merge(type, context);
  return merged.entries.map((e) => e.key);
}

describe('fourlib 隔离用例 ①②③', () => {
  it('① 双用户记忆隔离：用户 A 看不到用户 B 的记忆', async () => {
    const service = new FourLibService(new MemoryFourLibProvider());
    await service.upsert({ resourceType: 'memory', scope: 'user', scopeId: 'user-a', key: 'm-a', value: 'A 的记忆' });
    await service.upsert({ resourceType: 'memory', scope: 'user', scopeId: 'user-b', key: 'm-b', value: 'B 的记忆' });
    await service.upsert({ resourceType: 'memory', scope: 'platform', key: 'm-plat', value: '平台公共记忆' });

    const aKeys = await keysOf(service, 'memory', { userId: 'user-a' });
    const bKeys = await keysOf(service, 'memory', { userId: 'user-b' });

    expect(aKeys).toContain('m-a');
    expect(aKeys).not.toContain('m-b');
    expect(aKeys).toContain('m-plat');
    expect(bKeys).toContain('m-b');
    expect(bKeys).not.toContain('m-a');
  });

  it('② 双用户知识隔离：用户 A 看不到用户 B 的知识条目', async () => {
    const service = new FourLibService(new MemoryFourLibProvider());
    await service.upsert({ resourceType: 'knowledge', scope: 'user', scopeId: 'user-a', key: 'kb-a', value: 'A 的知识库' });
    await service.upsert({ resourceType: 'knowledge', scope: 'user', scopeId: 'user-b', key: 'kb-b', value: 'B 的知识库' });

    const aResult = await service.merge('knowledge', { userId: 'user-a' });
    const bResult = await service.merge('knowledge', { userId: 'user-b' });

    expect(aResult.entries.map((e) => e.key)).toEqual(['kb-a']);
    expect(bResult.entries.map((e) => e.key)).toEqual(['kb-b']);
    const aEntry = aResult.entries[0];
    expect(aEntry?.active.value).toBe('A 的知识库');
  });

  it('③ 跨助手项目共享：同 project 不同 assistant 可见项目资源，非该项目不可见', async () => {
    const service = new FourLibService(new MemoryFourLibProvider());
    // 项目 p1 的共享知识
    await service.upsert({ resourceType: 'knowledge', scope: 'project', scopeId: 'p1', key: 'kb-p1', value: 'p1 项目知识库' });
    // 助手私有知识
    await service.upsert({ resourceType: 'knowledge', scope: 'assistant', scopeId: 'a1', key: 'kb-a1', value: 'a1 私有知识' });
    await service.upsert({ resourceType: 'knowledge', scope: 'assistant', scopeId: 'a2', key: 'kb-a2', value: 'a2 私有知识' });
    // 另一项目 p2 的知识
    await service.upsert({ resourceType: 'knowledge', scope: 'project', scopeId: 'p2', key: 'kb-p2', value: 'p2 项目知识库' });

    const a1Keys = await keysOf(service, 'knowledge', { assistantId: 'a1', projectId: 'p1' });
    const a2Keys = await keysOf(service, 'knowledge', { assistantId: 'a2', projectId: 'p1' });
    const a3Keys = await keysOf(service, 'knowledge', { assistantId: 'a3', projectId: 'p2' });

    // 同项目：两个助手都能看到 p1 项目资源；各自私有知识互不可见
    expect(a1Keys).toContain('kb-p1');
    expect(a2Keys).toContain('kb-p1');
    expect(a1Keys).toContain('kb-a1');
    expect(a1Keys).not.toContain('kb-a2');
    expect(a2Keys).toContain('kb-a2');
    expect(a2Keys).not.toContain('kb-a1');
    // 非该项目：看不到 p1 的项目资源
    expect(a3Keys).not.toContain('kb-p1');
    expect(a3Keys).toContain('kb-p2');
  });
});
