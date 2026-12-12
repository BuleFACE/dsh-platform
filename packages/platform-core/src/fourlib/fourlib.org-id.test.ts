/**
 * B35-I08 · 四库三表 org_id 补齐（issue #377 收窄后只管迁移层）。
 *
 * 覆盖四层：
 * 1. 003 迁移正文：三表各加 org_id TEXT（可空、无 DEFAULT、不回填）、三索引以 org_id 打头、
 *    不碰 001/002 既有结构；
 * 2. 回滚：003.down 精确撤三列三索引，幂等可重复执行；
 * 3. 防漂移闸门：migrations/schema.ts 的内嵌 DDL 与 003 的 .sql 去注释/空白后逐字一致
 *    （audit 模块曾因 SQL 改了 DDL 没改，新部署缺列——本闸门就是为了不再发生）；
 * 4. 接线闸门：`fourlib/migrate.ts` 必须真的 query 到 FOURLIB_ORG_ID_DDL，且顺序在 001/002 之后
 *    （只加常量不接线 = 走 `node dist/fourlib/migrate.js` 的部署没有 org_id 列）。
 *
 * 明确不含（归 B35-I10，`depends_on: I08`）：新写入必带 org_id、跨租户读 fail-closed 的运行时验证。
 * 那需要 `pg-provider.ts` / `pg-ownership.ts` 的 INSERT 列与 SELECT 谓词带 org_id。本文件不写
 * "用测试内的 filter 模拟租户隔离"的用例——那种用例证明的是 filter 本身，不是生产查询，
 * 比没有用例更容易让人误读成隔离已成立。
 *
 * 说明：真 PG 侧的列存在性/索引命中由 `fourlib.pg.integration.test.ts`（DSH_E2E_PG_URL 存在时）覆盖；
 * 本文件不依赖 PG，CI 必跑。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FOURLIB_ORG_ID_DDL, FOURLIB_ORG_ID_DDL_DOWN, FOURLIB_ORG_UNIQUE_DDL, FOURLIB_ORG_UNIQUE_DDL_DOWN } from './migrations/schema.js';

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
 * 接线闸门：常量写了但没有任何调用方，等于迁移没交付。
 *
 * 这里读 `migrate.ts` 源码做静态断言（不是模拟运行），守的是"接线这件事本身"：
 * - 必须从 migrations/schema.js 导入 FOURLIB_ORG_ID_DDL；
 * - 必须真的 `await pool.query(FOURLIB_ORG_ID_DDL)`；
 * - 执行顺序必须在 001/002 之后（先建表再加列；反了会在空库上 ADD COLUMN 到不存在的表）。
 *
 * 真的连 PG 跑一遍不在本条范围：本机与 CI 均无 PG，见文件头说明。
 */
describe('接线闸门：fourlib/migrate.ts 必须真的执行 003 的 DDL', () => {
  const migrateSource = readFileSync(path.join(__dirname, 'migrate.ts'), 'utf8');

  it('从 migrations/schema.js 导入 FOURLIB_ORG_ID_DDL', () => {
    expect(migrateSource).toMatch(
      /import\s*\{[\s\S]*?FOURLIB_ORG_ID_DDL[\s\S]*?\}\s*from\s*'\.\/migrations\/schema\.js'/,
    );
  });

  it('真的调用了 pool.query(FOURLIB_ORG_ID_DDL)，不是只 import', () => {
    expect(migrateSource).toMatch(/await\s+pool\.query\(FOURLIB_ORG_ID_DDL\)/);
    // import 一次 + query 一次：至少出现 2 次（注释里多提几次不算问题）
    expect((migrateSource.match(/FOURLIB_ORG_ID_DDL\b/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('顺序：001 resources → 002 ownership → 003 org_id', () => {
    const atResources = migrateSource.indexOf('pool.query(FOURLIB_RESOURCES_DDL)');
    const atOwnership = migrateSource.indexOf('pool.query(FOURLIB_OWNERSHIP_DDL)');
    const atOrgId = migrateSource.indexOf('pool.query(FOURLIB_ORG_ID_DDL)');
    expect(atResources).toBeGreaterThan(-1);
    expect(atOwnership).toBeGreaterThan(atResources);
    expect(atOrgId).toBeGreaterThan(atOwnership);
  });

  it('001/002/003 三份 DDL 都在 migrate 里被 query（没有哪一份只剩 .sql 文件形态）', () => {
    expect(migrateSource).toContain('pool.query(FOURLIB_RESOURCES_DDL)');
    expect(migrateSource).toContain('pool.query(FOURLIB_OWNERSHIP_DDL)');
    expect(migrateSource).toContain('pool.query(FOURLIB_ORG_ID_DDL)');
  });
});

/**
 * B35-I10 · 004（唯一键补 org_id）的防漂移闸门。
 *
 * 为什么挂在这个文件：I08 已经把「schema.ts 内嵌常量 ≡ 迁移 .sql」做成 003 的闸门，004 是同一类工件
 * （新增迁移 + 单列常量 + migrate.ts 接线），漂移检查放在一处，避免两条迁移各漏一次。
 * 004 的四条部分唯一索引按「org_id 空/非空 × scope_id 空/非空」分治，语义在 004 的 .sql 注释里。
 */
describe('防漂移闸门（B35-I10）：migrations/schema.ts 与 004 .sql 逐字一致', () => {
  const up004 = readMigration('004_fourlib_org_unique.up.sql');
  const down004 = readMigration('004_fourlib_org_unique.down.sql');

  it('FOURLIB_ORG_UNIQUE_DDL ≡ 004_fourlib_org_unique.up.sql（去注释/空白后）', () => {
    expect(stripCommentsAndWs(FOURLIB_ORG_UNIQUE_DDL)).toBe(stripCommentsAndWs(up004));
  });

  it('FOURLIB_ORG_UNIQUE_DDL_DOWN ≡ 004_fourlib_org_unique.down.sql（去注释/空白后）', () => {
    expect(stripCommentsAndWs(FOURLIB_ORG_UNIQUE_DDL_DOWN)).toBe(stripCommentsAndWs(down004));
  });

  it('004 只碰唯一键：不含 ADD/DROP COLUMN，也不回填数据、不动 001/002 的表', () => {
    const body = bodyOf(FOURLIB_ORG_UNIQUE_DDL);
    expect(body).not.toMatch(/ADD COLUMN/i);
    expect(body).not.toMatch(/DROP COLUMN/i);
    expect(body).not.toMatch(/\bUPDATE\b/i);
    expect(body).not.toMatch(/\bINSERT\b/i);
    expect(body).not.toMatch(/CREATE TABLE/i);
    expect(body).not.toMatch(/DROP TABLE/i);
  });
});
