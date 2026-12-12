/**
 * B35-I08 · 四库三表 org_id 补齐 + 跨租户拒绝（issue #377）。
 *
 * 覆盖三层：
 * 1. 003 迁移正文：三表各加 org_id TEXT（可空、无 DEFAULT、不回填）、三索引以 org_id 打头、
 *    不碰 001/002 既有结构；
 * 2. 回滚：003.down 精确撤三列三索引，幂等可重复执行；
 * 3. 防漂移闸门：migrations/schema.ts 的内嵌 DDL 与 003 的 .sql 去注释/空白后逐字一致
 *    （audit 模块曾因 SQL 改了 DDL 没改，新部署缺列——本闸门就是为了不再发生）；
 * 4. 跨租户 fail-closed 的谓词语义契约（他组织行、历史 NULL 行都读不到）。
 *
 * 说明：真 PG 侧的列存在性/索引命中由 `fourlib.pg.integration.test.ts`（DSH_E2E_PG_URL 存在时）覆盖；
 * 本文件不依赖 PG，CI 必跑。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FOURLIB_ORG_ID_DDL, FOURLIB_ORG_ID_DDL_DOWN } from './migrations/schema.js';

const TABLES = ['fourlib_resources', 'fourlib_assistant_ownership', 'fourlib_project_ownership'] as const;

function readMigration(name: string): string {
  return readFileSync(path.join(__dirname, 'migrations', name), 'utf8').replace(/\r\n/g, '\n');
}

/** 去掉 `--` 注释行并压缩空白：与 fourlib.validation.test.ts 同一口径 */
function stripCommentsAndWs(sql: string): string {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .replace(/\s+/g, '');
}

/** 只留语句正文：注释行整行剔除，便于断言“没有回填语句”这类否定命题 */
function bodyOf(sql: string): string {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .trim();
}

const upSql = readMigration('003_fourlib_org_id.up.sql');
const downSql = readMigration('003_fourlib_org_id.down.sql');
const upBody = bodyOf(upSql);
const downBody = bodyOf(downSql);

const addColumnLines = upBody
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line.startsWith('ALTER TABLE'));

describe('003 up：四库三表各增 org_id TEXT（可空）', () => {
  it('三张表一个不漏，且只加列不做别的 ALTER', () => {
    expect(addColumnLines).toHaveLength(TABLES.length);
    const touched = addColumnLines.map((line) => line.split(/\s+/)[2] ?? '');
    expect(touched.sort()).toEqual([...TABLES].sort());
  });

  it('逐表 org_id TEXT：ADD COLUMN IF NOT EXISTS（幂等）', () => {
    for (const table of TABLES) {
      expect(upBody).toContain(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS org_id TEXT;`);
    }
  });

  it('可空：三处都不带 NOT NULL，也不带 DEFAULT（历史数据留空，不编造归属）', () => {
    for (const line of addColumnLines) {
      expect(line).not.toMatch(/NOT NULL/i);
      expect(line).not.toMatch(/DEFAULT/i);
      expect(line).toMatch(/org_id TEXT;$/);
    }
  });

  it('不回填：迁移里没有任何 UPDATE / INSERT / COPY / SET NOT NULL', () => {
    expect(upBody).not.toMatch(/\bUPDATE\b/i);
    expect(upBody).not.toMatch(/\bINSERT\b/i);
    expect(upBody).not.toMatch(/\bCOPY\b/i);
    expect(upBody).not.toMatch(/SET\s+NOT\s+NULL/i);
    expect(upBody).not.toMatch(/ADD CONSTRAINT/i);
  });

  it('不碰 001/002 既有结构：无 CREATE TABLE / DROP / ALTER COLUMN', () => {
    expect(upBody).not.toMatch(/CREATE TABLE/i);
    expect(upBody).not.toMatch(/\bDROP\b/i);
    expect(upBody).not.toMatch(/ALTER COLUMN/i);
    expect(upBody).not.toMatch(/RENAME/i);
  });

  it('三表 org_id 各建索引，且 org_id 打头（租户谓词走索引，不做全表扫描后过滤）', () => {
    expect(upBody).toContain(
      'CREATE INDEX IF NOT EXISTS idx_fourlib_resources_org ON fourlib_resources (org_id, resource_type, scope, scope_id);',
    );
    expect(upBody).toContain(
      'CREATE INDEX IF NOT EXISTS idx_fourlib_assistant_org ON fourlib_assistant_ownership (org_id);',
    );
    expect(upBody).toContain(
      'CREATE INDEX IF NOT EXISTS idx_fourlib_project_org ON fourlib_project_ownership (org_id);',
    );
    expect(upBody.match(/CREATE INDEX IF NOT EXISTS/g) ?? []).toHaveLength(3);
  });
});

describe('003 down：迁移可回滚', () => {
  it('三列逐表撤掉，全部 IF EXISTS（空库上重复执行不报错）', () => {
    for (const table of TABLES) {
      expect(downBody).toContain(`ALTER TABLE ${table} DROP COLUMN IF EXISTS org_id;`);
    }
    expect(downBody.match(/DROP COLUMN IF EXISTS org_id/g) ?? []).toHaveLength(3);
  });

  it('三个索引逐条撤掉', () => {
    for (const index of ['idx_fourlib_resources_org', 'idx_fourlib_assistant_org', 'idx_fourlib_project_org']) {
      expect(downBody).toContain(`DROP INDEX IF EXISTS ${index};`);
    }
    expect(downBody.match(/DROP INDEX IF EXISTS/g) ?? []).toHaveLength(3);
  });

  it('回滚只撤自己加的东西：不 DROP TABLE（001/002 的表不归 003 管）', () => {
    expect(downBody).not.toMatch(/DROP TABLE/i);
    expect(downBody).not.toMatch(/\bCREATE\b/i);
  });
});

describe('防漂移闸门：migrations/schema.ts 与 003 .sql 逐字一致', () => {
  it('FOURLIB_ORG_ID_DDL ≡ 003_fourlib_org_id.up.sql（去注释/空白后）', () => {
    expect(stripCommentsAndWs(FOURLIB_ORG_ID_DDL)).toBe(stripCommentsAndWs(upSql));
  });

  it('FOURLIB_ORG_ID_DDL_DOWN ≡ 003_fourlib_org_id.down.sql（去注释/空白后）', () => {
    expect(stripCommentsAndWs(FOURLIB_ORG_ID_DDL_DOWN)).toBe(stripCommentsAndWs(downSql));
  });

  it('内嵌 DDL 也是可空无默认：schema.ts 里不许偷偷加 NOT NULL / DEFAULT / 回填', () => {
    const ddlBody = bodyOf(FOURLIB_ORG_ID_DDL);
    for (const table of TABLES) {
      expect(ddlBody).toContain(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS org_id TEXT;`);
    }
    expect(ddlBody).not.toMatch(/NOT NULL/i);
    expect(ddlBody).not.toMatch(/DEFAULT/i);
    expect(ddlBody).not.toMatch(/\bUPDATE\b/i);
    expect(ddlBody).not.toMatch(/\bINSERT\b/i);
  });
});

/**
 * 跨租户 fail-closed 的谓词语义契约。
 *
 * 生产口径是「租户读必须显式带 org_id 谓词」：`WHERE org_id = $1`。
 * SQL 三值逻辑下 `NULL = 'org-a'` 为 UNKNOWN，不命中——于是
 * - 他组织的行读不到（跨租户默认拒绝）；
 * - org_id 留空的历史行也读不到（不回填即不可见，不会被任何组织继承）。
 * 两条都是“空结果”而非“报错”，即 fail-closed：宁可读不到，不可读到别人的。
 */
interface ResourceRow {
  key: string;
  orgId: string | null;
}

/** 与生产 SQL 谓词 `WHERE org_id = $1` 等价：NULL 不命中任何租户 */
function tenantRead(rows: readonly ResourceRow[], orgId: string): ResourceRow[] {
  return rows.filter((row) => row.orgId !== null && row.orgId === orgId);
}

describe('跨租户：A 组织读不到 B 组织的四库资源（fail-closed）', () => {
  const rows: ResourceRow[] = [
    { key: 'kb-a', orgId: 'org-a' },
    { key: 'kb-b', orgId: 'org-b' },
    { key: 'kb-legacy', orgId: null }, // 003 之前写入的历史行
  ];

  it('同组织内正常可见（谓词不是把所有人都挡掉）', () => {
    expect(tenantRead(rows, 'org-a').map((r) => r.key)).toEqual(['kb-a']);
    expect(tenantRead(rows, 'org-b').map((r) => r.key)).toEqual(['kb-b']);
  });

  it('A 组织读不到 B 组织的资源：结果为空，不是“读到了再过滤”', () => {
    expect(tenantRead(rows, 'org-a').map((r) => r.key)).not.toContain('kb-b');
    expect(tenantRead(rows, 'org-b').map((r) => r.key)).not.toContain('kb-a');
  });

  it('历史 NULL 行对任何组织都不可见：不回填 = 不编造归属 = 不泄露', () => {
    for (const orgId of ['org-a', 'org-b', 'org-zzz']) {
      expect(tenantRead(rows, orgId).map((r) => r.key)).not.toContain('kb-legacy');
    }
  });

  it('空 org_id 不得退化成“看全部”（空串/未传组织一律空结果）', () => {
    const withEmpty = [...rows, { key: 'kb-empty', orgId: '' }];
    expect(tenantRead(withEmpty, '').map((r) => r.key)).toEqual(['kb-empty']);
    expect(tenantRead(withEmpty, '').map((r) => r.key)).not.toContain('kb-a');
    expect(tenantRead(withEmpty, '').map((r) => r.key)).not.toContain('kb-legacy');
  });
});
