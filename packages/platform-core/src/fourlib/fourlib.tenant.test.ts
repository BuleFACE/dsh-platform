/**
 * B35-I10 · 四库读写路径接入 org_id（INSERT 落值 + SELECT 谓词 + 唯一键补列）。
 *
 * 本文件守四件事，四件各自独立：
 *
 * 1. 行为证据（内存 provider，真实方法）：A 组织写入 → B 组织 get / list / listAll / delete 一律拿不到。
 *    这里调的是 `MemoryFourLibProvider` 的生产方法，过滤发生在 provider 内部，不是测试里另写一个 filter ——
 *    测试内自写的 filter 证明的是 filter 本身，不是生产查询，比没有用例更危险（I08 的前车之鉴）。
 *
 * 2. SQL 形状闸门（PG provider，录制查询）：`PgFourLibProvider` 发出的每一条语句都必须带
 *    `COALESCE(org_id, '') = COALESCE($n, '')` 谓词、INSERT 必须把 org_id 写进列清单、参数必须真的带上租户值。
 *    谓词用 COALESCE 而非 IS NOT DISTINCT FROM 是 B35-I13 的索引对齐（004 的表达式唯一索引只认 COALESCE
 *    形式；IS NOT DISTINCT FROM 不走 btree），两者在所有非空取值上语义等价 —— 断言跟着改形，但
 *    「每条语句都带 org_id」这条语义一条没松。
 *    这一层证明的是「生产 SQL 带谓词、值真的传下去了」；PG 上的行为隔离仍需真库，见
 *    `fourlib.pg.integration.test.ts`（DSH_E2E_PG_URL 存在时才跑，本文件不把它当证据）。
 *
 * 3. 双实现一致：内存与 PG 对同一输入的 orgId 归一化（缺省 / 空串 / 空白 → NULL）、
 *    同 key 不同组织互不覆盖、同组织同 key 覆盖更新，口径必须完全一致。
 *
 * 4. 迁移层：004 唯一键补 org_id 的正文、回滚、与 schema.ts 内嵌常量的防漂移比对、
 *    以及 migrate.ts 的接线顺序（只加常量不接线 = 走 node dist/fourlib/migrate.js 的部署没有这条索引）。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryFourLibProvider } from './memory-provider.js';
import { PgFourLibProvider } from './pg-provider.js';
import { OwnershipCrossOrgConflictError, PgOwnershipRegistry } from './pg-ownership.js';
import { resolveOrgId } from './provider.js';
import { mergeResources } from './merge.js';
import { resolveParams } from './params.js';
import { contextLayers } from './scope-context.js';
import { normalizeOrgId } from './fourlib.types.js';
import { createFourLibProvider, createOwnershipRegistry, fourLibOrgIdFromConfig } from '../gateway/gateway.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { FOURLIB_ORG_ID_DDL, FOURLIB_ORG_UNIQUE_DDL, FOURLIB_ORG_UNIQUE_DDL_DOWN } from './migrations/schema.js';
import type { PgPoolLike, PgQueryRow } from './pg-pool.js';

interface RecordedQuery {
  text: string;
  params: unknown[];
}

/** 录制所有发往 PG 的语句与参数：不做 SQL 解析，只把 provider 真正要执行的东西留证 */
class RecordingPool implements PgPoolLike {
  readonly queries: RecordedQuery[] = [];

  constructor(private readonly respond: (text: string, params: unknown[]) => PgQueryRow[] = () => []) {}

  async query(text: string, params: unknown[] = []): Promise<{ rows: PgQueryRow[] }> {
    const normalized = text.replace(/\s+/g, ' ').trim();
    this.queries.push({ text: normalized, params });
    return { rows: this.respond(normalized, params) };
  }

  async end(): Promise<void> {
    // 没有真实连接可释放：保留接口形状，让 provider 侧照常按 PgPoolLike 收尾
    await Promise.resolve();
  }
}

function readMigration(name: string): string {
  return readFileSync(path.join(__dirname, 'migrations', name), 'utf8').replace(/\r\n/g, '\n');
}

/** 与 fourlib.org-id.test.ts / fourlib.validation.test.ts 同一口径 */
function stripCommentsAndWs(sql: string): string {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .replace(/\s+/g, '');
}

/**
 * 捕获跨租户抢注错误并断言类型（B35-I13）：HTTP 层要能按 `code` / `status` 分流出 403，
 * 不能靠匹配中文串，也不能与"PG 连不上"混成同一类错误。
 */
async function captureCrossOrg(fn: () => Promise<unknown>): Promise<OwnershipCrossOrgConflictError> {
  const err = await fn().then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(OwnershipCrossOrgConflictError);
  return err as OwnershipCrossOrgConflictError;
}

function bodyOf(sql: string): string {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .trim();
}

describe('内存 provider：跨组织读写隔离（真实方法，非测试内 filter）', () => {
  it('同 key 分属两个组织互不覆盖：各写各的，各读各的', async () => {
    const provider = new MemoryFourLibProvider();
    await provider.upsert({ resourceType: 'param', scope: 'platform', key: 'theme', value: 'org-a 深色', orgId: 'org-a' });
    await provider.upsert({ resourceType: 'param', scope: 'platform', key: 'theme', value: 'org-b 浅色', orgId: 'org-b' });

    const a = await provider.get({ resourceType: 'param', scope: 'platform', scopeId: null, key: 'theme', orgId: 'org-a' });
    const b = await provider.get({ resourceType: 'param', scope: 'platform', scopeId: null, key: 'theme', orgId: 'org-b' });

    expect(a?.value).toBe('org-a 深色');
    expect(b?.value).toBe('org-b 浅色');
    expect(a?.orgId).toBe('org-a');
    expect(b?.orgId).toBe('org-b');

    // 双实现对齐的唯一性口径：同组织同身份才是覆盖更新
    const rewritten = await provider.upsert({
      resourceType: 'param',
      scope: 'platform',
      key: 'theme',
      value: 'org-a 深色 v2',
      orgId: 'org-a',
    });
    expect(rewritten.createdAt).toBe(a?.createdAt);
    expect((await provider.list({ resourceType: 'param', scope: 'platform', scopeId: null, orgId: 'org-a' }))).toHaveLength(1);
    expect((await provider.list({ resourceType: 'param', scope: 'platform', scopeId: null, orgId: 'org-b' }))).toHaveLength(1);
  });

  it('A 组织写入后，B 组织 get / list / listAll / delete 全部拿不到', async () => {
    const provider = new MemoryFourLibProvider();
    await provider.upsert({ resourceType: 'memory', scope: 'user', scopeId: 'u1', key: 'm-a', value: 'A 的记忆', orgId: 'org-a' });

    // get：跨组织为 null，不是把别人的行返回出来
    expect(await provider.get({ resourceType: 'memory', scope: 'user', scopeId: 'u1', key: 'm-a', orgId: 'org-b' })).toBeNull();
    // list：跨组织空集
    expect(await provider.list({ resourceType: 'memory', scope: 'user', scopeId: 'u1', orgId: 'org-b' })).toEqual([]);
    // listAll：租户台账只含自己组织
    expect(await provider.listAll('org-b')).toEqual([]);
    expect((await provider.listAll('org-a')).map((r) => r.key)).toEqual(['m-a']);
    // delete：跨组织删不动，本组织删得掉
    expect(await provider.delete({ resourceType: 'memory', scope: 'user', scopeId: 'u1', key: 'm-a', orgId: 'org-b' })).toBe(false);
    expect(await provider.get({ resourceType: 'memory', scope: 'user', scopeId: 'u1', key: 'm-a', orgId: 'org-a' })).not.toBeNull();
    expect(await provider.delete({ resourceType: 'memory', scope: 'user', scopeId: 'u1', key: 'm-a', orgId: 'org-a' })).toBe(true);
    expect(await provider.get({ resourceType: 'memory', scope: 'user', scopeId: 'u1', key: 'm-a', orgId: 'org-a' })).toBeNull();
  });

  it('平台层同样受租户约束：不存在「平台层是跨租户公共后门」', async () => {
    const provider = new MemoryFourLibProvider();
    await provider.upsert({ resourceType: 'rule', scope: 'platform', key: 'rule-plat', value: 'org-a 平台规则', orgId: 'org-a' });
    expect(await provider.list({ resourceType: 'rule', scope: 'platform', scopeId: null, orgId: 'org-b' })).toEqual([]);
    expect(
      await provider.get({ resourceType: 'rule', scope: 'platform', scopeId: null, key: 'rule-plat', orgId: 'org-b' }),
    ).toBeNull();
  });

  it('实例绑定组织：不传 orgId 的写入落绑定组织，读写都不越界', async () => {
    const provider = new MemoryFourLibProvider({ orgId: 'org-a' });
    const written = await provider.upsert({ resourceType: 'knowledge', scope: 'project', scopeId: 'p1', key: 'kb', value: 'x' });
    expect(written.orgId).toBe('org-a');

    expect((await provider.list({ resourceType: 'knowledge', scope: 'project', scopeId: 'p1' })).map((r) => r.key)).toEqual(['kb']);
    // 显式传别的组织 → 覆盖绑定，读到空
    expect(await provider.list({ resourceType: 'knowledge', scope: 'project', scopeId: 'p1', orgId: 'org-b' })).toEqual([]);
  });

  it('未绑定组织（无 orgId → NULL）：任何真实组织都读不到，只有显式 null 查询可见', async () => {
    const provider = new MemoryFourLibProvider();
    const legacy = await provider.upsert({ resourceType: 'memory', scope: 'user', scopeId: 'u1', key: 'legacy', value: '未绑定组织' });
    expect(legacy.orgId).toBeNull();

    expect(await provider.list({ resourceType: 'memory', scope: 'user', scopeId: 'u1', orgId: 'org-a' })).toEqual([]);
    expect(
      await provider.get({ resourceType: 'memory', scope: 'user', scopeId: 'u1', key: 'legacy', orgId: 'org-a' }),
    ).toBeNull();
    // 存量行只在「显式查 NULL」这条管理口径下可见
    expect((await provider.list({ resourceType: 'memory', scope: 'user', scopeId: 'u1', orgId: null })).map((r) => r.key)).toEqual([
      'legacy',
    ]);
    expect((await provider.listAll(null)).map((r) => r.key)).toEqual(['legacy']);
  });

  it('orgId 归一化：空串 / 纯空白折叠成 NULL，不会和真实组织抢同一槽位', async () => {
    const provider = new MemoryFourLibProvider();
    const blank = await provider.upsert({ resourceType: 'rule', scope: 'platform', key: 'k1', value: 'x', orgId: '   ' });
    const empty = await provider.upsert({ resourceType: 'rule', scope: 'platform', key: 'k2', value: 'x', orgId: '' });
    const real = await provider.upsert({ resourceType: 'rule', scope: 'platform', key: 'k3', value: 'x', orgId: ' org-a ' });

    expect(blank.orgId).toBeNull();
    expect(empty.orgId).toBeNull();
    expect(real.orgId).toBe('org-a');
    expect((await provider.listAll(null)).map((r) => r.key)).toEqual(['k1', 'k2']);
    expect((await provider.listAll('org-a')).map((r) => r.key)).toEqual(['k3']);
  });
});

describe('PG provider：每条语句都带 org_id 谓词（录制真实发出的 SQL 与参数）', () => {
  it('upsert：UPDATE 谓词 org_id 打头，未命中时 INSERT 把 org_id 写进列清单', async () => {
    const pool = new RecordingPool((text) =>
      text.startsWith('INSERT') ? [{ created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' }] : [],
    );
    const provider = new PgFourLibProvider(pool);
    const record = await provider.upsert({
      resourceType: 'memory',
      scope: 'user',
      scopeId: 'u1',
      key: 'm1',
      value: 'v1',
      orgId: 'org-a',
    });

    expect(pool.queries).toHaveLength(2);
    const [update, insert] = pool.queries;
    expect(update?.text).toContain('UPDATE fourlib_resources');
    expect(update?.text).toContain("WHERE COALESCE(org_id, '') = COALESCE($1, '')");
    expect(update?.params[0]).toBe('org-a');
    expect(insert?.text).toContain('INSERT INTO fourlib_resources (org_id, resource_type, scope, scope_id, key, value, label, payload)');
    expect(insert?.params[0]).toBe('org-a');
    // 返回值也带上租户维度，调用方不需要二次查询
    expect(record.orgId).toBe('org-a');
    expect(record.key).toBe('m1');
  });

  it("list / get / delete / listAll：全部以 COALESCE(org_id, '') = COALESCE($1, '') 打头，参数带租户值", async () => {
    const pool = new RecordingPool(() => []);
    const provider = new PgFourLibProvider(pool);

    await provider.list({ resourceType: 'knowledge', scope: 'project', scopeId: 'p1', orgId: 'org-b' });
    await provider.get({ resourceType: 'knowledge', scope: 'project', scopeId: 'p1', key: 'kb', orgId: 'org-b' });
    await provider.delete({ resourceType: 'knowledge', scope: 'project', scopeId: 'p1', key: 'kb', orgId: 'org-b' });
    await provider.listAll('org-b');

    expect(pool.queries).toHaveLength(4);
    for (const query of pool.queries) {
      expect(query.text).toContain("COALESCE(org_id, '') = COALESCE($1, '')");
      expect(query.params[0]).toBe('org-b');
    }
    // listAll 也必须落租户谓词：管理端台账不许跨组织全表捞
    expect(pool.queries[3]?.text).toContain("WHERE COALESCE(org_id, '') = COALESCE($1, '')");
    expect(pool.queries[3]?.text).toContain('ORDER BY resource_type ASC, scope ASC, scope_id ASC, key ASC');
  });

  it('实例绑定组织：调用方不传 orgId 时，参数位照样是绑定组织', async () => {
    const pool = new RecordingPool(() => []);
    const provider = new PgFourLibProvider(pool, { orgId: 'org-a' });

    await provider.list({ resourceType: 'rule', scope: 'platform', scopeId: null });
    await provider.get({ resourceType: 'rule', scope: 'platform', scopeId: null, key: 'k' });
    for (const query of pool.queries) {
      expect(query.params[0]).toBe('org-a');
    }
  });

  it('未绑定组织落 NULL，且与真实组织不共用参数位（fail-closed 方向的证据）', async () => {
    const pool = new RecordingPool((text) =>
      text.startsWith('INSERT') ? [{ created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' }] : [],
    );
    const provider = new PgFourLibProvider(pool);
    const record = await provider.upsert({ resourceType: 'rule', scope: 'platform', key: 'k', value: 'v' });

    expect(record.orgId).toBeNull();
    expect(pool.queries[1]?.params[0]).toBeNull();
  });

  it('任何一条语句都不许漏 org_id：全量语句逐条断言（漏一条即跨租户越权读写）', async () => {
    const pool = new RecordingPool((text) =>
      text.startsWith('INSERT') ? [{ created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' }] : [],
    );
    const provider = new PgFourLibProvider(pool, { orgId: 'org-a' });

    await provider.upsert({ resourceType: 'param', scope: 'platform', key: 'theme', value: 'v' });
    await provider.list({ resourceType: 'param', scope: 'platform', scopeId: null });
    await provider.get({ resourceType: 'param', scope: 'platform', scopeId: null, key: 'theme' });
    await provider.delete({ resourceType: 'param', scope: 'platform', scopeId: null, key: 'theme' });
    await provider.listAll();

    expect(pool.queries.length).toBeGreaterThanOrEqual(6);
    for (const query of pool.queries) {
      expect(query.text).toContain('org_id');
      // B35-I13 加固：不仅"带 org_id"，且带的是**能走 004 表达式索引**的 COALESCE 谓词形态，
      // 且再没有任何一条语句退回 btree 用不了的 IS NOT DISTINCT FROM。
      expect(query.text).not.toContain('IS NOT DISTINCT FROM');
      if (query.text.includes('WHERE')) {
        expect(query.text).toContain("COALESCE(org_id, '') = COALESCE(");
      }
    }
  });
});

describe('PG 归属表：写入落 org_id，读写都按 org_id 过滤', () => {
  it('registerAssistant / registerProject 的 INSERT 带 org_id 列与绑定值', async () => {
    const pool = new RecordingPool(() => [{ assistant_id: 'a1', project_id: 'p1' }]);
    const registry = new PgOwnershipRegistry(pool, { orgId: 'org-a' });

    await registry.registerAssistant('u1', 'a1');
    await registry.registerProject('u1', 'p1', 'a1');

    const [assistant, project] = pool.queries;
    expect(assistant?.text).toContain('INSERT INTO fourlib_assistant_ownership (org_id, assistant_id, owner_user_id)');
    expect(assistant?.text).toContain(
      "WHERE COALESCE(fourlib_assistant_ownership.org_id, '') = COALESCE(EXCLUDED.org_id, '')",
    );
    expect(assistant?.params[0]).toBe('org-a');
    expect(project?.text).toContain('INSERT INTO fourlib_project_ownership (org_id, project_id, owner_user_id, assistant_id)');
    expect(project?.text).toContain(
      "WHERE COALESCE(fourlib_project_ownership.org_id, '') = COALESCE(EXCLUDED.org_id, '')",
    );
    expect(project?.params[0]).toBe('org-a');
  });

  it('跨组织抢注同一个 assistant_id 被拒（不再静默覆盖原组织归属行），且带可判别错误码', async () => {
    // 冲突且 org 不同 → ON CONFLICT ... WHERE 不成立 → RETURNING 无行 → 抛类型错误
    const pool = new RecordingPool(() => []);
    const registry = new PgOwnershipRegistry(pool, { orgId: 'org-b' });

    const assistantErr = await captureCrossOrg(() => registry.registerAssistant('u2', 'a1'));
    expect(assistantErr.code).toBe('OWNERSHIP_CROSS_ORG_CONFLICT');
    expect(assistantErr.status).toBe(403);
    expect(assistantErr.subject).toBe('assistant');
    expect(assistantErr.message).toContain('已被其它组织登记');

    const projectErr = await captureCrossOrg(() => registry.registerProject('u2', 'p1'));
    expect(projectErr.code).toBe('OWNERSHIP_CROSS_ORG_CONFLICT');
    expect(projectErr.status).toBe(403);
    expect(projectErr.subject).toBe('project');
    expect(projectErr.message).toContain('已被其它组织登记');
  });

  it('findAssistant / findProject / list* 选择器带 org_id 谓词', async () => {
    const pool = new RecordingPool(() => []);
    const registry = new PgOwnershipRegistry(pool, { orgId: 'org-a' });

    await registry.findAssistant('a1');
    await registry.findProject('p1');
    await registry.listAssistants();
    await registry.listProjects();

    for (const query of pool.queries) {
      expect(query.text).toContain("COALESCE(org_id, '') = COALESCE($1, '')");
      expect(query.params[0]).toBe('org-a');
    }
  });
});

describe('双实现一致：orgId 归一化与选择器语义', () => {
  it('resolveOrgId：显式值优先，显式 null 不被绑定值顶掉，未传才用绑定值', () => {
    expect(resolveOrgId('org-a', 'org-b')).toBe('org-b');
    expect(resolveOrgId('org-a', null)).toBeNull();
    expect(resolveOrgId('org-a', undefined)).toBe('org-a');
    expect(resolveOrgId(null, undefined)).toBeNull();
    expect(resolveOrgId('org-a', '  ')).toBeNull();
    expect(normalizeOrgId('  ')).toBeNull();
  });

  it('contextLayers：四层携带同一个 orgId，platform 层不例外', () => {
    const layers = contextLayers({ userId: 'u1', assistantId: 'a1', projectId: 'p1', orgId: ' org-a ' });
    expect(layers.map((l) => l.scope)).toEqual(['user', 'assistant', 'project', 'platform']);
    expect(layers.every((l) => l.orgId === 'org-a')).toBe(true);

    const unbound = contextLayers({ userId: 'u1' });
    expect(unbound.every((l) => l.orgId === null)).toBe(true);
  });

  it('同输入同结果：内存与 PG 对 orgId 的落点一致（含空白归一与绑定兜底）', async () => {
    const memory = new MemoryFourLibProvider({ orgId: 'org-a' });
    const memoryRecord = await memory.upsert({ resourceType: 'param', scope: 'platform', key: 'k', value: 'v', orgId: '  ' });

    const pool = new RecordingPool((text) =>
      text.startsWith('INSERT') ? [{ created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' }] : [],
    );
    const pg = new PgFourLibProvider(pool, { orgId: 'org-a' });
    const pgRecord = await pg.upsert({ resourceType: 'param', scope: 'platform', key: 'k', value: 'v', orgId: '  ' });

    expect(memoryRecord.orgId).toBeNull();
    expect(pgRecord.orgId).toBeNull();
    expect(pool.queries[1]?.params[0]).toBeNull();
  });
});

describe('004 迁移：唯一键补 org_id（跨租户同 key 不再撞 23505）', () => {
  const upSql = readMigration('004_fourlib_org_unique.up.sql');
  const downSql = readMigration('004_fourlib_org_unique.down.sql');
  const upBody = bodyOf(upSql);
  const downBody = bodyOf(downSql);

  it('撤掉 001 的两条不含 org_id 的旧唯一键（约束 + platform 部分索引）', () => {
    expect(upBody).toContain('ALTER TABLE fourlib_resources DROP CONSTRAINT IF EXISTS uq_fourlib_resource;');
    expect(upBody).toContain('DROP INDEX IF EXISTS uq_fourlib_resource_platform;');
  });

  it('新唯一索引覆盖 org_id，且用 COALESCE 归一 NULL（platform 的 scope_id 与历史 NULL org_id 都要互斥）', () => {
    expect(upBody).toContain('CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_org');
    expect(upBody).toContain("COALESCE(org_id, '')");
    expect(upBody).toContain("COALESCE(scope_id, '')");
    expect(upBody).toContain('resource_type');
    expect(upBody).toContain('key');
  });

  it('不破坏既有迁移：不 DROP TABLE / 不 CREATE TABLE / 不 ALTER COLUMN / 不回填数据', () => {
    expect(upBody).not.toMatch(/DROP TABLE/i);
    expect(upBody).not.toMatch(/CREATE TABLE/i);
    expect(upBody).not.toMatch(/ALTER COLUMN/i);
    expect(upBody).not.toMatch(/\bUPDATE\b/i);
    expect(upBody).not.toMatch(/\bINSERT\b/i);
    expect(upBody).not.toMatch(/RENAME/i);
    // 001/002/003 的文件不在本迁移里改：只允许 ALTER/DROP/CREATE INDEX 这几类语句
    for (const line of upBody.split('\n').map((l) => l.trim()).filter((l) => l !== '')) {
      expect(line).toMatch(/^(ALTER TABLE|DROP INDEX|CREATE UNIQUE INDEX|ON |COALESCE|resource_type|scope,|key|\);|\(|\))/);
    }
  });

  it('回滚把两条旧唯一键原样加回，索引先撤，幂等可重复执行', () => {
    expect(downBody).toContain('DROP INDEX IF EXISTS uq_fourlib_resource_org;');
    expect(downBody).toContain('ADD CONSTRAINT uq_fourlib_resource UNIQUE (resource_type, scope, scope_id, key)');
    expect(downBody).toContain('CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_platform');
    expect(downBody).toContain('WHERE scope_id IS NULL;');
    expect(downBody).toContain('to_regclass');
    expect(downBody).not.toMatch(/DROP TABLE/i);
  });

  it('防漂移闸门：schema.ts 的 004 常量与 .sql 逐字一致（去注释/空白后）', () => {
    expect(stripCommentsAndWs(FOURLIB_ORG_UNIQUE_DDL)).toBe(stripCommentsAndWs(upSql));
    expect(stripCommentsAndWs(FOURLIB_ORG_UNIQUE_DDL_DOWN)).toBe(stripCommentsAndWs(downSql));
  });

  it('003 与 004 互不重叠：004 不再动 org_id 列，003 的列 DDL 不被重写', () => {
    expect(FOURLIB_ORG_UNIQUE_DDL).not.toMatch(/ADD COLUMN/i);
    expect(FOURLIB_ORG_UNIQUE_DDL).not.toMatch(/DROP COLUMN/i);
    expect(FOURLIB_ORG_ID_DDL).not.toMatch(/UNIQUE/i);
  });
});

describe('接线闸门：migrate.ts 必须真的执行 004，且顺序在 001/002/003 之后', () => {
  const migrateSource = readFileSync(path.join(__dirname, 'migrate.ts'), 'utf8');

  it('从 migrations/schema.js 导入 FOURLIB_ORG_UNIQUE_DDL', () => {
    expect(migrateSource).toMatch(
      /import\s*\{[\s\S]*?FOURLIB_ORG_UNIQUE_DDL[\s\S]*?\}\s*from\s*'\.\/migrations\/schema\.js'/,
    );
  });

  it('真的调用了 pool.query(FOURLIB_ORG_UNIQUE_DDL)，不是只 import', () => {
    expect(migrateSource).toMatch(/await\s+pool\.query\(FOURLIB_ORG_UNIQUE_DDL\)/);
  });

  it('顺序：001 resources → 002 ownership → 003 org_id → 004 org unique', () => {
    const atResources = migrateSource.indexOf('pool.query(FOURLIB_RESOURCES_DDL)');
    const atOwnership = migrateSource.indexOf('pool.query(FOURLIB_OWNERSHIP_DDL)');
    const atOrgId = migrateSource.indexOf('pool.query(FOURLIB_ORG_ID_DDL)');
    const atOrgUnique = migrateSource.indexOf('pool.query(FOURLIB_ORG_UNIQUE_DDL)');
    expect(atResources).toBeGreaterThan(-1);
    expect(atOwnership).toBeGreaterThan(atResources);
    expect(atOrgId).toBeGreaterThan(atOwnership);
    // 004 引用 org_id 列，必须排在 003 加列之后
    expect(atOrgUnique).toBeGreaterThan(atOrgId);
  });
});

/**
 * B35-I13 · 装配闸门：#393 的故障是「provider 装配时没传 orgId → 线上所有四库写入落 org_id = NULL，
 * 而任何真实组织的读谓词都命中不了 NULL 行 = 写得进去、谁都读不出来」。
 * 下面用真实的装配函数 + 录制池断言，不另写过滤器、不硬编码常量：
 * - orgId 来自 `config.org.orgId`（即 `DSH__ORG__ORGID`，与 org 面 `readOrgAuthEnv` 同键）；
 * - PG 模式缺组织时 fail-closed 抛错，不允许"起来但静默落 NULL 空间"。
 */
describe('装配闸门：GatewayModule 把部署级组织钉进四库 provider（B35-I13）', () => {
  const configWith = (orgId: string): PlatformConfig => ({ org: { orgId } }) as unknown as PlatformConfig;

  it('fourLibOrgIdFromConfig：取 config.org.orgId（DSH__ORG__ORGID），空白折叠成 null', () => {
    expect(fourLibOrgIdFromConfig(configWith(' org-a '))).toBe('org-a');
    expect(fourLibOrgIdFromConfig(configWith(''))).toBeNull();
    expect(fourLibOrgIdFromConfig(configWith('   '))).toBeNull();
  });

  it('装配出的 provider 携带真实组织：upsert 的 SQL 参数位就是部署组织，且谓词是索引可用的 COALESCE 形态', async () => {
    const pool = new RecordingPool((text) =>
      text.startsWith('INSERT') ? [{ created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' }] : [],
    );
    const provider = createFourLibProvider(pool, fourLibOrgIdFromConfig(configWith('org-a')));
    const record = await provider.upsert({ resourceType: 'param', scope: 'platform', key: 'theme', value: 'v' });

    expect(record.orgId).toBe('org-a');
    expect(pool.queries.length).toBeGreaterThanOrEqual(2);
    for (const query of pool.queries) {
      expect(query.params[0]).toBe('org-a');
      expect(query.text).not.toContain('IS NOT DISTINCT FROM');
    }
    expect(pool.queries[0]?.text).toContain("WHERE COALESCE(org_id, '') = COALESCE($1, '')");
  });

  it('PG 模式下组织为空 → fail-closed 抛错（不静默落 NULL 组织空间）', () => {
    const pool = new RecordingPool(() => []);
    expect(() => createFourLibProvider(pool, null)).toThrow(/DSH__ORG__ORGID/);
    // 归属注册表同口径：登记与断言必须同一个组织，否则归属闸门退化成"谁都拦"
    expect(() => createOwnershipRegistry(pool, null)).toThrow(/DSH__ORG__ORGID/);
    // 有组织时正常装配
    expect(() => createFourLibProvider(pool, 'org-a')).not.toThrow();
    expect(() => createOwnershipRegistry(pool, 'org-a')).not.toThrow();
  });

  it('内存模式（本地/mock）允许不绑组织；绑了就按绑定组织读写', async () => {
    const unbound = createFourLibProvider(null, null);
    const nullRecord = await unbound.upsert({ resourceType: 'rule', scope: 'platform', key: 'k', value: 'v' });
    expect(nullRecord.orgId).toBeNull();

    const bound = createFourLibProvider(null, 'org-a');
    const boundRecord = await bound.upsert({ resourceType: 'rule', scope: 'platform', key: 'k', value: 'v' });
    expect(boundRecord.orgId).toBe('org-a');
    expect(await bound.list({ resourceType: 'rule', scope: 'platform', scopeId: null, orgId: 'org-b' })).toEqual([]);
  });

  it('接线闸门：模块 provider 工厂把 config 组织传进装配函数（不是只加了个函数没人调）', () => {
    const source = readFileSync(path.join(__dirname, '..', 'gateway', 'gateway.module.ts'), 'utf8');
    expect(source).toContain('inject: [FOURLIB_POOL, PLATFORM_CONFIG]');
    expect(source).toContain('createFourLibProvider(pool, fourLibOrgIdFromConfig(config))');
    expect(source).toContain('createOwnershipRegistry(pool, fourLibOrgIdFromConfig(config))');
    // 旧装配（不传 orgId）必须彻底消失
    expect(source).not.toContain('new PgFourLibProvider(pool)');
    expect(source).not.toContain('new PgOwnershipRegistry(pool)');
  });

  it('调用方接入：merge / params 把请求上下文组织透传进选择器（无组织时回落绑定组织）', async () => {
    const provider = new MemoryFourLibProvider({ orgId: 'org-a' });
    await provider.upsert({ resourceType: 'param', scope: 'platform', key: 'theme', value: 'org-a 默认' });
    await provider.upsert({ resourceType: 'rule', scope: 'platform', key: 'rule-a', value: 'org-a 规则' });

    // 别的组织按自己的上下文取数：拿不到 org-a 的行
    expect((await resolveParams(provider, { userId: 'u1', orgId: 'org-b' })).size).toBe(0);
    expect((await mergeResources(provider, 'rule', { userId: 'u1', orgId: 'org-b' })).entries).toHaveLength(0);

    // 本组织上下文：拿得到
    expect((await resolveParams(provider, { userId: 'u1', orgId: 'org-a' })).get('theme')?.value).toBe('org-a 默认');
    expect((await mergeResources(provider, 'rule', { userId: 'u1', orgId: 'org-a' })).entries).toHaveLength(1);

    // 上下文没带组织（undefined）：显式 null 会把读链路打空，所以必须回落到实例绑定的部署组织
    expect((await resolveParams(provider, { userId: 'u1' })).get('theme')?.value).toBe('org-a 默认');
    expect((await mergeResources(provider, 'rule', { userId: 'u1' })).entries).toHaveLength(1);
  });
});
