/**
 * 四库真 PG 集成测试（IMP-5 / IMP-6 / BLK-4）。
 *
 * 运行前提：环境变量 `DSH_E2E_PG_URL` 指向一个可写的 PostgreSQL 库（临时容器即可）；
 * 缺失时整组 describe.skip，并在日志打印明确跳过原因，不把内存 provider 当作隔离结论证据。
 *
 * 覆盖：
 * - provider list/get/upsert/delete 全部走带 resource_type+scope+scope_id 谓词的参数化 SQL；
 * - 归属表（assistant ∈ user、project ∈ user/assistant）+ 外键约束；
 * - 组装侧归属断言：u2 携带他人 p1/a1 被拒（FOURLIB_NOT_OWNED），u1 可见自己的层；
 * - 唯一键冲突覆盖更新保留 createdAt。
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createFourLibPgPool, type PgPoolLike } from './pg-pool.js';
import { PgFourLibProvider } from './pg-provider.js';
import { PgOwnershipRegistry } from './pg-ownership.js';
import { FourLibService } from './fourlib.service.js';
import { FourLibOwnershipError } from './ownership.js';
import { FOURLIB_OWNERSHIP_DDL, FOURLIB_RESOURCES_DDL } from './migrations/schema.js';

const pgUrl = process.env.DSH_E2E_PG_URL;

if (!pgUrl) {
  console.warn(
    '[skip] fourlib PG 集成测试：未设置 DSH_E2E_PG_URL；本用例需要真实 PostgreSQL，' +
      '缺失时跳过，内存 provider 单测不作为数据层隔离结论证据。',
  );
}

describe.skipIf(!pgUrl)('fourlib 真 PG provider + 归属表', () => {
  let pool: PgPoolLike;
  let provider: PgFourLibProvider;
  let registry: PgOwnershipRegistry;
  let service: FourLibService;

  beforeAll(async () => {
    pool = createFourLibPgPool(pgUrl as string, 5);
    await pool.query(FOURLIB_RESOURCES_DDL);
    await pool.query(FOURLIB_OWNERSHIP_DDL);
    await pool.query(
      'TRUNCATE fourlib_resources, fourlib_project_ownership, fourlib_assistant_ownership RESTART IDENTITY',
    );
    provider = new PgFourLibProvider(pool);
    registry = new PgOwnershipRegistry(pool);
    service = new FourLibService(provider, { ownership: registry });

    // 归属种子：u1 拥有助手 a1 与项目 p1（p1 挂在 a1 下）
    await registry.registerAssistant('u1', 'a1');
    await registry.registerProject('u1', 'p1', 'a1');
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('list/get 谓词带 resource_type+scope+scope_id：跨用户/跨项目读不到', async () => {
    await provider.upsert({ resourceType: 'knowledge', scope: 'user', scopeId: 'u1', key: 'kb-u1', value: 'u1 知识' });
    await provider.upsert({ resourceType: 'knowledge', scope: 'user', scopeId: 'u2', key: 'kb-u2', value: 'u2 知识' });
    await provider.upsert({ resourceType: 'knowledge', scope: 'project', scopeId: 'p1', key: 'kb-p1', value: 'p1 项目知识' });

    const u1Rows = await provider.list({ resourceType: 'knowledge', scope: 'user', scopeId: 'u1' });
    expect(u1Rows.map((r) => r.key)).toEqual(['kb-u1']);

    const u2Rows = await provider.list({ resourceType: 'knowledge', scope: 'user', scopeId: 'u2' });
    expect(u2Rows.map((r) => r.key)).toEqual(['kb-u2']);

    const direct = await provider.get({ resourceType: 'knowledge', scope: 'user', scopeId: 'u1', key: 'kb-u1' });
    expect(direct?.value).toBe('u1 知识');
    const cross = await provider.get({ resourceType: 'knowledge', scope: 'user', scopeId: 'u2', key: 'kb-u1' });
    expect(cross).toBeNull();
  });

  it('BLK-4：u2 携带 p1/a1 组装被拒（FOURLIB_NOT_OWNED），u1 可见自己的层', async () => {
    await provider.upsert({ resourceType: 'rule', scope: 'assistant', scopeId: 'a1', key: 'rule-a1', value: 'a1 私有规则' });

    await expect(service.merge('knowledge', { userId: 'u2', projectId: 'p1' })).rejects.toBeInstanceOf(
      FourLibOwnershipError,
    );
    await expect(service.merge('rule', { userId: 'u2', assistantId: 'a1' })).rejects.toBeInstanceOf(
      FourLibOwnershipError,
    );

    const u1View = await service.merge('knowledge', { userId: 'u1', assistantId: 'a1', projectId: 'p1' });
    expect(u1View.entries.map((e) => e.key)).toContain('kb-p1');
    const u1Rules = await service.merge('rule', { userId: 'u1', assistantId: 'a1', projectId: 'p1' });
    expect(u1Rules.entries.map((e) => e.key)).toContain('rule-a1');
  });

  it('BLK-4 strict：携带未登记 a9/p9 一律拒绝，不能以“未登记”绕过隔离', async () => {
    await expect(service.merge('knowledge', { userId: 'u1', projectId: 'p9' })).rejects.toBeInstanceOf(
      FourLibOwnershipError,
    );
    await expect(service.merge('rule', { userId: 'u1', assistantId: 'a9' })).rejects.toBeInstanceOf(
      FourLibOwnershipError,
    );
    // 写入侧同样 strict：目标作用域未登记不落库
    await expect(
      service.upsertFor(
        { userId: 'u1', projectId: 'p9' },
        { resourceType: 'knowledge', scope: 'project', scopeId: 'p9', key: 'kb-p9', value: '不应落库' },
      ),
    ).rejects.toBeInstanceOf(FourLibOwnershipError);
    const rows = await provider.list({ resourceType: 'knowledge', scope: 'project', scopeId: 'p9' });
    expect(rows).toEqual([]);
  });

  it('唯一键：同身份重复 upsert 覆盖更新，保留 createdAt', async () => {
    await provider.upsert({ resourceType: 'param', scope: 'platform', key: 'theme', value: '第一版' });
    const first = await provider.get({ resourceType: 'param', scope: 'platform', scopeId: null, key: 'theme' });
    await provider.upsert({ resourceType: 'param', scope: 'platform', key: 'theme', value: '第二版' });
    const second = await provider.get({ resourceType: 'param', scope: 'platform', scopeId: null, key: 'theme' });
    expect(second?.value).toBe('第二版');
    expect(second?.createdAt).toBe(first?.createdAt);
  });

  it('归属外键：project 挂未登记 assistant 被 SQL 外键拒绝', async () => {
    await expect(registry.registerProject('u1', 'p-fk', 'ghost-assistant')).rejects.toThrow();
  });

  it('delete 按完整身份谓词删除，删后 get 为 null', async () => {
    await provider.upsert({ resourceType: 'memory', scope: 'user', scopeId: 'u1', key: 'm-del', value: '待删' });
    const removed = await provider.delete({ resourceType: 'memory', scope: 'user', scopeId: 'u1', key: 'm-del' });
    expect(removed).toBe(true);
    expect(
      await provider.get({ resourceType: 'memory', scope: 'user', scopeId: 'u1', key: 'm-del' }),
    ).toBeNull();
  });
});
