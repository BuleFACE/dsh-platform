import { describe, expect, it } from 'vitest';
import { MemoryFourLibProvider } from '../fourlib/memory-provider.js';
import { FourLibService } from '../fourlib/fourlib.service.js';
import { FourLibKnowledgePort, FourLibParamPort, FourLibRulePort } from './fourlib-ports.js';

function seedFourlib(): FourLibService {
  const service = new FourLibService(new MemoryFourLibProvider());
  void service.upsert({ resourceType: 'knowledge', scope: 'user', scopeId: 'u1', key: 'kb-a', value: 'A 知识' });
  void service.upsert({ resourceType: 'knowledge', scope: 'project', scopeId: 'p1', key: 'kb-p', value: '项目知识' });
  void service.upsert({ resourceType: 'rule', scope: 'assistant', scopeId: 'a1', key: 'r-asst', value: '助手规则' });
  void service.upsert({ resourceType: 'rule', scope: 'platform', key: 'r-plat', value: '平台规则' });
  void service.upsert({ resourceType: 'param', scope: 'user', scopeId: 'u1', key: 'theme', value: 'dark' });
  void service.upsert({ resourceType: 'param', scope: 'platform', key: 'region', value: 'cn-north' });
  return service;
}

describe('网关端口契约与 scope 透传', () => {
  it('knowledge / rule / param 端口只接收 ScopeContext，来源 scope 透传到条目', async () => {
    const fourlib = seedFourlib();
    const knowledge = new FourLibKnowledgePort(fourlib);
    const rule = new FourLibRulePort(fourlib);
    const param = new FourLibParamPort(fourlib);

    const ctx = { userId: 'u1', assistantId: 'a1', projectId: 'p1' };
    const kb = await knowledge.list(ctx);
    const rules = await rule.list(ctx);
    const params = await param.resolve(ctx);

    expect(kb.map((e) => e.key).sort()).toEqual(['kb-a', 'kb-p']);
    expect(kb.find((e) => e.key === 'kb-p')?.active.scope).toBe('project');
    expect(rules.map((e) => e.key).sort()).toEqual(['r-asst', 'r-plat']);
    expect(params.get('theme')?.scope).toBe('user');
    expect(params.get('region')?.scope).toBe('platform');
  });

  it('scope 隔离：u2 上下文看不到 u1 的知识与参数', async () => {
    const fourlib = seedFourlib();
    const knowledge = new FourLibKnowledgePort(fourlib);
    const param = new FourLibParamPort(fourlib);

    const kb = await knowledge.list({ userId: 'u2' });
    const params = await param.resolve({ userId: 'u2' });
    expect(kb.map((e) => e.key)).toEqual([]);
    expect(params.has('theme')).toBe(false);
    expect(params.get('region')?.value).toBe('cn-north');
  });
});
