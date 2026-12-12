/**
 * B35-I10 · 四库读写路径接入 org_id（INSERT 落值 + SELECT 谓词 + 唯一键补列）。
 *
 * 本文件守四件事，四件各自独立：
 *
 * 1. 行为证据（内存 provider，真实方法）：A 组织写入 → B 组织 get / list / listAll / delete 一律拿不到。
 *    这里调的是 `MemoryFourLibProvider` 的生产方法，过滤发生在 provider 内部，不是测试里另写一个 filter ——
 *    测试内自写的 filter 证明的是 filter 本身，不是生产查询，比没有用例更危险（I08 的前车之鉴）。
 *
 * 2. SQL 形状闸门（PG provider，录制查询）：`PgFourLibProvider` / `PgOwnershipRegistry` 发出的每一条语句
 *    都必须带租户谓词、INSERT 必须把 org_id 写进列清单、参数必须真的带上租户值。
 *    租户谓词只有两种形态：非空 `org_id = $n`（吃 004 的 org 前缀索引）、NULL `org_id IS NULL`
 *    （吃 004 的 legacy 部分索引）。这一层证明的是「生产 SQL 带谓词、值真的传下去了」；
 *    PG 上的行为隔离仍需真库，见 `fourlib.pg.integration.test.ts`（DSH_E2E_PG_URL 存在时才跑，本文件不把它当证据）。
 *
 * 3. 双实现一致：内存与 PG 对同一输入的 orgId 归一化（缺省 / 空串 / 空白 → NULL）、
 *    同 key 不同组织互不覆盖、同组织同 key 覆盖更新，口径必须完全一致。
 *
 * 4. 迁移层：004 唯一键补 org_id 的正文与回滚（四条部分唯一索引 + 正确区分「表级约束」与「独立索引」），
 *    以及 migrate.ts 的接线顺序（只加常量不接线 = 走 node dist/fourlib/migrate.js 的部署没有这些索引）。
 *    防漂移闸门（schema.ts 常量 ≡ .sql）挂在 `fourlib.org-id.test.ts`，与 003 的那条放一起。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryFourLibProvider } from './memory-provider.js';
import { PgFourLibProvider } from './pg-provider.js';
import { PgOwnershipRegistry } from './pg-ownership.js';
import { resolveOrgId } from './provider.js';
import { contextLayers } from './scope-context.js';
import { normalizeOrgId } from './fourlib.types.js';
import { FOURLIB_ORG_ID_DDL } from './migrations/schema.js';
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

function bodyOf(sql: string): string {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .trim();
}

/** 按分号切语句（迁移里的语句都以 `;` 结尾，够断言粒度） */
function statementsOf(sql: string): string[] {
  return bodyOf(sql)
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s !== '');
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

describe('PG provider：每条语句都带租户谓词（录制真实发出的 SQL 与参数）', () => {
  it('upsert：UPDATE 以 org_id = $1 打头，未命中时 INSERT 把 org_id 写进列清单', async () => {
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
    expect(update?.text).toContain('WHERE org_id = $1');
    expect(update?.params[0]).toBe('org-a');
    expect(insert?.text).toContain('INSERT INTO fourlib_resources (org_id, resource_type, scope, scope_id, key, value, label, payload)');
    expect(insert?.params[0]).toBe('org-a');
    // 返回值也带上租户维度，调用方不需要二次查询
    expect(record.orgId).toBe('org-a');
    expect(record.key).toBe('m1');
  });

  it('list / get / delete / listAll：租户谓词打头，参数带租户值（非空组织走 org_id = $1）', async () => {
    const pool = new RecordingPool(() => []);
    const provider = new PgFourLibProvider(pool);

    await provider.list({ resourceType: 'knowledge', scope: 'project', scopeId: 'p1', orgId: 'org-b' });
    await provider.get({ resourceType: 'knowledge', scope: 'project', scopeId: 'p1', key: 'kb', orgId: 'org-b' });
    await provider.delete({ resourceType: 'knowledge', scope: 'project', scopeId: 'p1', key: 'kb', orgId: 'org-b' });
    await provider.listAll('org-b');

    expect(pool.queries).toHaveLength(4);
    for (const query of pool.queries) {
      expect(query.text).toContain('org_id = $1');
      expect(query.params[0]).toBe('org-b');
    }
    // listAll 也必须落租户谓词：管理端台账不许跨组织全表捞
    expect(pool.queries[3]?.text).toContain('WHERE org_id = $1');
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

  it('未绑定组织：谓词是 org_id IS NULL，INSERT 落字面 NULL（不是空串，也不占参数位）', async () => {
    const pool = new RecordingPool((text) =>
      text.startsWith('INSERT') ? [{ created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' }] : [],
    );
    const provider = new PgFourLibProvider(pool);
    const record = await provider.upsert({ resourceType: 'rule', scope: 'platform', key: 'k', value: 'v' });

    expect(record.orgId).toBeNull();
    expect(pool.queries[0]?.text).toContain('WHERE org_id IS NULL');
    // NULL 分支不占参数位：INSERT 只剩 7 个参数，org_id 是字面 NULL
    expect(pool.queries[1]?.text).toContain('VALUES (NULL, $1, $2, $3, $4, $5, $6, $7::jsonb)');
    expect(pool.queries[1]?.params).toHaveLength(7);
  });

  it('任何一条语句都不许漏租户谓词：全量语句逐条断言（漏一条即跨租户越权读写）', async () => {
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
      // 明确不许回退到吃不到索引的 IS NOT DISTINCT FROM 写法
      expect(query.text).not.toContain('org_id IS NOT DISTINCT FROM');
      if (query.text.startsWith('INSERT')) {
        // INSERT 的租户维度落在列清单（org_id 是第 1 列），不是 WHERE 谓词
        expect(query.text).toContain('(org_id, resource_type, scope, scope_id, key, value, label, payload)');
        expect(query.params[0]).toBe('org-a');
      } else {
        // 读/改/删只允许两种形态：吃索引的等值谓词，或 legacy 部分索引的 IS NULL
        expect(query.text).toMatch(/org_id = \$1|org_id IS NULL/);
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
    expect(assistant?.text).toContain('WHERE fourlib_assistant_ownership.org_id IS NOT DISTINCT FROM EXCLUDED.org_id');
    expect(assistant?.params[0]).toBe('org-a');
    expect(project?.text).toContain('INSERT INTO fourlib_project_ownership (org_id, project_id, owner_user_id, assistant_id)');
    expect(project?.text).toContain('WHERE fourlib_project_ownership.org_id IS NOT DISTINCT FROM EXCLUDED.org_id');
    expect(project?.params[0]).toBe('org-a');
  });

  it('跨组织抢注同一个 assistant_id 被拒（不再静默覆盖原组织归属行）', async () => {
    // 冲突且 org 不同 → ON CONFLICT ... WHERE 不成立 → RETURNING 无行
    const pool = new RecordingPool(() => []);
    const registry = new PgOwnershipRegistry(pool, { orgId: 'org-b' });
    await expect(registry.registerAssistant('u2', 'a1')).rejects.toThrow(/已被其它组织登记/);
    await expect(registry.registerProject('u2', 'p1')).rejects.toThrow(/已被其它组织登记/);
  });

  it('findAssistant / findProject / list* 选择器带租户谓词', async () => {
    const pool = new RecordingPool(() => []);
    const registry = new PgOwnershipRegistry(pool, { orgId: 'org-a' });

    await registry.findAssistant('a1');
    await registry.findProject('p1');
    await registry.listAssistants();
    await registry.listProjects();

    for (const query of pool.queries) {
      expect(query.text).toContain('org_id = $1');
      expect(query.params[0]).toBe('org-a');
    }
  });

  it('未绑定组织：归属查询用 org_id IS NULL，主体 ID 顶到 $1', async () => {
    const pool = new RecordingPool(() => []);
    const registry = new PgOwnershipRegistry(pool);

    await registry.findAssistant('a1');
    expect(pool.queries[0]?.text).toContain('WHERE org_id IS NULL AND assistant_id = $1');
    expect(pool.queries[0]?.params).toEqual(['a1']);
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
    expect(pool.queries[0]?.text).toContain('WHERE org_id IS NULL');
  });
});

describe('004 迁移：唯一键补 org_id（方案 A：org 前缀索引 + legacy NULL 部分索引）', () => {
  const upSql = readMigration('004_fourlib_org_unique.up.sql');
  const downSql = readMigration('004_fourlib_org_unique.down.sql');
  const upStatements = statementsOf(upSql);
  const downBody = bodyOf(downSql);

  it('撤掉 001 的两条不含 org_id 的旧唯一键：约束用 DROP CONSTRAINT、独立索引用 DROP INDEX', () => {
    expect(upStatements).toContain('ALTER TABLE fourlib_resources DROP CONSTRAINT IF EXISTS uq_fourlib_resource');
    expect(upStatements).toContain('DROP INDEX IF EXISTS uq_fourlib_resource_platform');
    // 不能把两种对象弄反（对约束用 DROP INDEX / 对索引 DROP CONSTRAINT 都会静默失败或留残骸）
    expect(upStatements.some((s) => /DROP INDEX IF EXISTS uq_fourlib_resource$/.test(s))).toBe(false);
    expect(upStatements.some((s) => /DROP CONSTRAINT IF EXISTS uq_fourlib_resource_platform/.test(s))).toBe(false);
  });

  it('四条部分唯一索引覆盖「org_id 空/非空 × scope_id 空/非空」全组合', () => {
    expect(upStatements).toHaveLength(6);
    expect(upStatements).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_org_scoped ON fourlib_resources (org_id, resource_type, scope, scope_id, key) WHERE org_id IS NOT NULL AND scope_id IS NOT NULL',
    );
    expect(upStatements).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_org_platform ON fourlib_resources (org_id, resource_type, scope, key) WHERE org_id IS NOT NULL AND scope_id IS NULL',
    );
    expect(upStatements).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_legacy_scoped ON fourlib_resources (resource_type, scope, scope_id, key) WHERE org_id IS NULL AND scope_id IS NOT NULL',
    );
    expect(upStatements).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_legacy_platform ON fourlib_resources (resource_type, scope, key) WHERE org_id IS NULL AND scope_id IS NULL',
    );
  });

  it('org_id IS NULL 的历史行仍有唯一约束保护（legacy 索引带 org_id IS NULL 谓词，且不带 org_id 列）', () => {
    const legacy = upStatements.filter((s) => s.includes('_legacy_'));
    expect(legacy).toHaveLength(2);
    for (const stmt of legacy) {
      expect(stmt).toContain('WHERE org_id IS NULL');
      expect(stmt).not.toContain('(org_id,');
    }
  });

  it('不用 COALESCE 表达式索引（读写谓词是 org_id = $1 / IS NULL，表达式索引命中不了）', () => {
    expect(bodyOf(upSql)).not.toContain('COALESCE');
  });

  it('不破坏既有迁移：只有 ALTER TABLE / DROP INDEX / CREATE UNIQUE INDEX 三类语句', () => {
    for (const stmt of upStatements) {
      expect(stmt).toMatch(
        /^(ALTER TABLE fourlib_resources DROP CONSTRAINT IF EXISTS|DROP INDEX IF EXISTS|CREATE UNIQUE INDEX IF NOT EXISTS)/,
      );
    }
    const upBody = bodyOf(upSql);
    expect(upBody).not.toMatch(/DROP TABLE/i);
    expect(upBody).not.toMatch(/CREATE TABLE/i);
    expect(upBody).not.toMatch(/ALTER COLUMN/i);
    expect(upBody).not.toMatch(/\bUPDATE\b/i);
    expect(upBody).not.toMatch(/\bINSERT\b/i);
    expect(upBody).not.toMatch(/RENAME/i);
  });

  it('回滚：先删四条新索引，再重建 001 的约束与独立索引（顺序不能反）', () => {
    const order = [
      'DROP INDEX IF EXISTS uq_fourlib_resource_org_scoped',
      'DROP INDEX IF EXISTS uq_fourlib_resource_org_platform',
      'DROP INDEX IF EXISTS uq_fourlib_resource_legacy_scoped',
      'DROP INDEX IF EXISTS uq_fourlib_resource_legacy_platform',
      'ALTER TABLE fourlib_resources DROP CONSTRAINT IF EXISTS uq_fourlib_resource',
      'ADD CONSTRAINT uq_fourlib_resource UNIQUE (resource_type, scope, scope_id, key)',
      'CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_platform',
    ];
    let cursor = -1;
    for (const needle of order) {
      const at = downBody.indexOf(needle);
      expect(at).toBeGreaterThan(cursor);
      cursor = at;
    }
    // 约束与索引的对象类型不许弄反
    expect(downBody).not.toMatch(/DROP INDEX IF EXISTS uq_fourlib_resource\n/);
    expect(downBody).not.toMatch(/DROP CONSTRAINT IF EXISTS uq_fourlib_resource_platform/);
    expect(downBody).not.toContain('DROP TABLE');
  });

  it('004 与 003 互不重叠：004 不动 org_id 列，003 不建任何 UNIQUE', () => {
    expect(FOURLIB_ORG_ID_DDL).not.toMatch(/UNIQUE/i);
    const upBody = bodyOf(upSql);
    expect(upBody).not.toMatch(/ADD COLUMN/i);
    expect(upBody).not.toMatch(/DROP COLUMN/i);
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
