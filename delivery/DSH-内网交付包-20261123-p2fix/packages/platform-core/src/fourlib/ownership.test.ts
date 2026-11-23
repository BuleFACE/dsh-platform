import { describe, expect, it } from 'vitest';
import { MemoryFourLibProvider } from './memory-provider.js';
import { FourLibService } from './fourlib.service.js';
import {
  FourLibOwnershipError,
  MemoryOwnershipRegistry,
  assertContextOwnership,
  assertWriteOwnership,
} from './ownership.js';

async function seededRegistry(): Promise<MemoryOwnershipRegistry> {
  const registry = new MemoryOwnershipRegistry();
  await registry.registerAssistant('u1', 'a1');
  await registry.registerProject('u1', 'p1', 'a1');
  return registry;
}

describe('归属模型（BLK-4 / IMP-6）：组装侧与写入侧断言', () => {
  it('assistant ∈ user：u2 携带他人 a1 被拒；u1 自身放行', async () => {
    const registry = await seededRegistry();
    await expect(assertContextOwnership({ userId: 'u1', assistantId: 'a1' }, registry)).resolves.toBeUndefined();
    await expect(assertContextOwnership({ userId: 'u2', assistantId: 'a1' }, registry)).rejects.toBeInstanceOf(
      FourLibOwnershipError,
    );
    try {
      await assertContextOwnership({ userId: 'u2', assistantId: 'a1' }, registry);
      throw new Error('应当抛出归属错误');
    } catch (error) {
      expect((error as FourLibOwnershipError).code).toBe('FOURLIB_NOT_OWNED');
    }
  });

  it('project ∈ user/assistant：u2 携带 p1 被拒；u1 与同属助手 a1 放行', async () => {
    const registry = await seededRegistry();
    await expect(assertContextOwnership({ userId: 'u1', projectId: 'p1' }, registry)).resolves.toBeUndefined();
    await expect(
      assertContextOwnership({ userId: 'u1', assistantId: 'a1', projectId: 'p1' }, registry),
    ).resolves.toBeUndefined();
    await expect(assertContextOwnership({ userId: 'u2', projectId: 'p1' }, registry)).rejects.toBeInstanceOf(
      FourLibOwnershipError,
    );
    await expect(
      assertContextOwnership({ userId: 'u2', assistantId: 'a2', projectId: 'p1' }, registry),
    ).rejects.toBeInstanceOf(FourLibOwnershipError);
  });

  it('未登记主体视为本地/mock 未纳管对象，组装侧放行', async () => {
    const registry = new MemoryOwnershipRegistry();
    await expect(assertContextOwnership({ userId: 'u9', assistantId: 'ghost' }, registry)).resolves.toBeUndefined();
  });

  it('写入侧：user/assistant/project 层目标主体与 ctx 不一致即拒', async () => {
    const registry = await seededRegistry();
    await expect(
      assertWriteOwnership({ userId: 'u2' }, { resourceType: 'memory', scope: 'user', scopeId: 'u1', key: 'k', value: 'v' }, registry),
    ).rejects.toBeInstanceOf(FourLibOwnershipError);
    await expect(
      assertWriteOwnership({ userId: 'u2', assistantId: 'a1' }, { resourceType: 'rule', scope: 'assistant', scopeId: 'a1', key: 'k', value: 'v' }, registry),
    ).rejects.toBeInstanceOf(FourLibOwnershipError);
    await expect(
      assertWriteOwnership({ userId: 'u1', projectId: 'p1' }, { resourceType: 'knowledge', scope: 'project', scopeId: 'p1', key: 'k', value: 'v' }, registry),
    ).resolves.toBeUndefined();
  });

  it('服务层注入归属注册表后：u2+p1/a1 组装被拒，u1 可见自己的层', async () => {
    const registry = await seededRegistry();
    const service = new FourLibService(new MemoryFourLibProvider(), { ownership: registry });
    await service.upsert({ resourceType: 'knowledge', scope: 'project', scopeId: 'p1', key: 'kb-p1', value: 'p1 项目知识' });
    await service.upsert({ resourceType: 'rule', scope: 'assistant', scopeId: 'a1', key: 'rule-a1', value: 'a1 私有规则' });

    await expect(service.merge('knowledge', { userId: 'u2', projectId: 'p1' })).rejects.toBeInstanceOf(
      FourLibOwnershipError,
    );
    await expect(service.merge('rule', { userId: 'u2', assistantId: 'a1' })).rejects.toBeInstanceOf(
      FourLibOwnershipError,
    );

    const u1View = await service.merge('knowledge', { userId: 'u1', assistantId: 'a1', projectId: 'p1' });
    expect(u1View.entries.map((e) => e.key)).toContain('kb-p1');
  });
});
