import { describe, expect, it } from 'vitest';
import { MemoryFourLibProvider } from './memory-provider.js';
import { FourLibService } from './fourlib.service.js';

async function seed(service: FourLibService): Promise<void> {
  // platform 缺省
  await service.upsert({ resourceType: 'param', scope: 'platform', key: 'theme', value: 'platform-default' });
  await service.upsert({ resourceType: 'param', scope: 'platform', key: 'region', value: 'cn-north' });
  await service.upsert({ resourceType: 'param', scope: 'platform', key: 'onlyPlat', value: 'fallback' });
  await service.upsert({ resourceType: 'param', scope: 'platform', key: 'note', value: 'public' });
  // project p1
  await service.upsert({ resourceType: 'param', scope: 'project', scopeId: 'p1', key: 'theme', value: 'project-light' });
  await service.upsert({ resourceType: 'param', scope: 'project', scopeId: 'p1', key: 'onlyProj', value: 'team' });
  // assistant a1
  await service.upsert({ resourceType: 'param', scope: 'assistant', scopeId: 'a1', key: 'theme', value: 'asst-blue' });
  // user u1
  await service.upsert({ resourceType: 'param', scope: 'user', scopeId: 'u1', key: 'theme', value: 'dark' });
  await service.upsert({ resourceType: 'param', scope: 'user', scopeId: 'u1', key: 'private', value: 'u1-secret' });
  await service.upsert({ resourceType: 'param', scope: 'user', scopeId: 'u1', key: 'note', value: 'u1-private' });
}

describe('fourlib 参数用例 ⑤ scope 过滤与优先级解析', () => {
  it('高优先 scope 覆盖低优先，缺省回退到下层', async () => {
    const service = new FourLibService(new MemoryFourLibProvider());
    await seed(service);

    const params = await service.resolveParams({ userId: 'u1', assistantId: 'a1', projectId: 'p1' });
    const get = (key: string) => params.get(key);

    // user 覆盖 assistant/project/platform
    expect(get('theme')).toMatchObject({ value: 'dark', scope: 'user', scopeId: 'u1' });
    // user/assistant 缺席 → project 胜出
    expect(get('onlyProj')).toMatchObject({ value: 'team', scope: 'project', scopeId: 'p1' });
    // 仅 platform 有值 → 回退平台缺省
    expect(get('onlyPlat')).toMatchObject({ value: 'fallback', scope: 'platform', scopeId: null });
    expect(get('region')).toMatchObject({ value: 'cn-north', scope: 'platform' });
    // 用户私有参数仅在自己上下文解析到
    expect(get('private')).toMatchObject({ value: 'u1-secret', scope: 'user' });
  });

  it('用户隔离：u2 看不到 u1 的私有参数，同名键回退平台缺省', async () => {
    const service = new FourLibService(new MemoryFourLibProvider());
    await seed(service);

    const u2 = await service.resolveParams({ userId: 'u2' });
    expect(u2.has('private')).toBe(false);
    expect(u2.get('note')).toMatchObject({ value: 'public', scope: 'platform' });
    expect(u2.get('theme')).toMatchObject({ value: 'platform-default', scope: 'platform' });
  });

  it('上下文为空：只解析到 platform 参数', async () => {
    const service = new FourLibService(new MemoryFourLibProvider());
    await seed(service);
    const params = await service.resolveParams({});
    expect([...params.keys()].sort()).toEqual(['note', 'onlyPlat', 'region', 'theme']);
  });
});
