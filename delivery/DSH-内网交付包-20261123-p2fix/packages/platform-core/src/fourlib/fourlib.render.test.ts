import { describe, expect, it } from 'vitest';
import { MemoryFourLibProvider } from './memory-provider.js';
import { FourLibService } from './fourlib.service.js';
import { renderTemplate } from './render.js';
import { FourLibValidationError } from './fourlib.types.js';

async function seed(service: FourLibService): Promise<void> {
  await service.upsert({ resourceType: 'param', scope: 'platform', key: 'greeting', value: '你好' });
  await service.upsert({ resourceType: 'param', scope: 'platform', key: 'platformName', value: 'DSH' });
  await service.upsert({ resourceType: 'param', scope: 'platform', key: 'env', value: '默认环境' });
  await service.upsert({ resourceType: 'param', scope: 'project', scopeId: 'p1', key: 'env', value: '测试环境' });
  await service.upsert({ resourceType: 'param', scope: 'user', scopeId: 'u1', key: 'userName', value: '阿一' });
  await service.upsert({ resourceType: 'param', scope: 'user', scopeId: 'u1', key: 'internal', value: 'u1-internal' });
}

const TEMPLATE = '{{param:greeting}}，{{param:userName}}；环境={{param:env}}；平台={{param:platformName}}；内部={{param:internal}}';

describe('fourlib 渲染用例 ⑥ token 渲染正确性', () => {
  it('不同 scope 取值正确：用户/项目/平台参数按优先级替换，不泄其他用户参数', async () => {
    const service = new FourLibService(new MemoryFourLibProvider());
    await seed(service);

    const u1 = await service.render(TEMPLATE, { userId: 'u1', projectId: 'p1' });
    expect(u1.text).toBe('你好，阿一；环境=测试环境；平台=DSH；内部=u1-internal');
    expect(u1.missing).toEqual([]);

    // u2：看不到 u1 的 userName / internal；env 回退平台默认值
    const u2 = await service.render(TEMPLATE, { userId: 'u2' });
    expect(u2.text).toBe('你好，{{param:userName}}；环境=默认环境；平台=DSH；内部={{param:internal}}');
    expect(u2.missing.sort()).toEqual(['internal', 'userName']);
    expect(u2.text).not.toContain('u1-internal');
    expect(u2.text).not.toContain('阿一');
  });

  it('onMissing=empty：未命中占位替换为空串；onMissing=throw：抛校验错误', async () => {
    const service = new FourLibService(new MemoryFourLibProvider());
    await seed(service);

    const empty = await service.render(TEMPLATE, { userId: 'u2' }, { onMissing: 'empty' });
    expect(empty.text).toBe('你好，；环境=默认环境；平台=DSH；内部=');
    expect(empty.missing.sort()).toEqual(['internal', 'userName']);

    await expect(
      service.render(TEMPLATE, { userId: 'u2' }, { onMissing: 'throw' }),
    ).rejects.toBeInstanceOf(FourLibValidationError);
  });

  it('直接渲染参数表：Record 入参，非法占位原样保留', () => {
    const result = renderTemplate(
      '标题={{param:title}} 空缺={{param:nope}} 非法={{param:}} 其他={{other:x}}',
      { title: '四库' },
    );
    expect(result.text).toBe('标题=四库 空缺={{param:nope}} 非法={{param:}} 其他={{other:x}}');
    expect(result.missing).toEqual(['nope']);
  });
});
