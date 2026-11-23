import { describe, expect, it } from 'vitest';
import { MemoryFourLibProvider } from './memory-provider.js';
import { FourLibService } from './fourlib.service.js';

const CONTEXT = { userId: 'u1', assistantId: 'a1', projectId: 'p1' };

describe('fourlib 合并用例 ④ 规则合并顺序', () => {
  it('user→assistant→project→platform：同层去重，跨层冲突保留双方并标记来源 scope', async () => {
    const service = new FourLibService(new MemoryFourLibProvider());
    // 各层独有规则
    await service.upsert({ resourceType: 'rule', scope: 'user', scopeId: 'u1', key: 'rule-personal', value: '用户规则' });
    await service.upsert({ resourceType: 'rule', scope: 'assistant', scopeId: 'a1', key: 'rule-asst', value: '助手规则' });
    await service.upsert({ resourceType: 'rule', scope: 'project', scopeId: 'p1', key: 'rule-proj', value: '项目规则' });
    await service.upsert({ resourceType: 'rule', scope: 'platform', key: 'rule-plat', value: '平台规则' });
    // 跨层同名不同值 → 冲突
    await service.upsert({ resourceType: 'rule', scope: 'user', scopeId: 'u1', key: 'shared', value: '用户版' });
    await service.upsert({ resourceType: 'rule', scope: 'assistant', scopeId: 'a1', key: 'shared', value: '助手版' });
    await service.upsert({ resourceType: 'rule', scope: 'project', scopeId: 'p1', key: 'shared', value: '项目版' });
    await service.upsert({ resourceType: 'rule', scope: 'platform', key: 'shared', value: '平台版' });
    // 跨层同名同值 → 不记冲突
    await service.upsert({ resourceType: 'rule', scope: 'user', scopeId: 'u1', key: 'same', value: '一致' });
    await service.upsert({ resourceType: 'rule', scope: 'platform', key: 'same', value: '一致' });

    const merged = await service.merge('rule', CONTEXT);
    const byKey = new Map(merged.entries.map((e) => [e.key, e]));

    // 四层独有规则均可见
    expect(byKey.get('rule-personal')?.active.scope).toBe('user');
    expect(byKey.get('rule-asst')?.active.scope).toBe('assistant');
    expect(byKey.get('rule-proj')?.active.scope).toBe('project');
    expect(byKey.get('rule-plat')?.active.scope).toBe('platform');

    // 冲突条目：四层全部保留，顺序 user→assistant→project→platform，active 取最高优先 user
    const shared = byKey.get('shared');
    expect(shared?.status).toBe('conflict');
    expect(shared?.layers.map((l) => l.scope)).toEqual(['user', 'assistant', 'project', 'platform']);
    expect(shared?.layers.map((l) => l.resource.value)).toEqual(['用户版', '助手版', '项目版', '平台版']);
    expect(shared?.active.value).toBe('用户版');
    expect(merged.conflicts).toHaveLength(1);
    expect(merged.conflicts[0]?.key).toBe('shared');

    // 同值跨层：unique，不进 conflicts
    const same = byKey.get('same');
    expect(same?.status).toBe('unique');
    expect(same?.layers.map((l) => l.scope)).toEqual(['user', 'platform']);
  });

  it('同层去重：同一作用域同 key 重复写入只保留一条（覆盖更新）', async () => {
    const service = new FourLibService(new MemoryFourLibProvider());
    await service.upsert({ resourceType: 'rule', scope: 'user', scopeId: 'u1', key: 'dup', value: '第一版' });
    await service.upsert({ resourceType: 'rule', scope: 'user', scopeId: 'u1', key: 'dup', value: '第二版' });

    const merged = await service.merge('rule', { userId: 'u1' });
    expect(merged.entries).toHaveLength(1);
    expect(merged.entries[0]?.active.value).toBe('第二版');
  });

  it('上下文缺失的层跳过：只有 platform 规则可见', async () => {
    const service = new FourLibService(new MemoryFourLibProvider());
    await service.upsert({ resourceType: 'rule', scope: 'user', scopeId: 'u1', key: 'r-user', value: '用户规则' });
    await service.upsert({ resourceType: 'rule', scope: 'platform', key: 'r-plat', value: '平台规则' });

    const merged = await service.merge('rule', {});
    expect(merged.entries.map((e) => e.key)).toEqual(['r-plat']);
  });
});
