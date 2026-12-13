/**
 * B36-I06 · 四库真库用例：org_id 隔离 + CHECK 约束 + 004 表达式唯一索引 + 迁移 up/down 幂等。
 *
 * 为什么要单独一份：B35-I08/I10 的隔离与唯一性证据只是 SQL 文本断言（读 .sql 字符串比对待字符串），
 * 从未在 PostgreSQL 上执行过。文本断言证明不了 003 的列真的加上、004 的表达式索引真的建出来、
 * CHECK 真的会拒写；本文件把这四条判据搬到真库执行，结论以 SQLSTATE 与 constraint 名为准。
 *
 * 运行前提：环境变量 `DSH_E2E_PG_URL` 指向一个可写的 PostgreSQL 库（CI 的 integration job 由
 * postgres:16 service 提供）。缺失时整份文件 describe.skip——本地默认单测门不红，
 * 但也绝不把「跳过」当隔离结论的证据（日志会打印跳过原因）。
 *
 * 迁移状态：beforeAll 按 001→002→003→004 顺序重放四份 up DDL（与 `fourlib/migrate.ts` 同一批常量，
 * 全部 IF NOT EXISTS / IF EXISTS，既有库上重放安全），因此本文件不依赖调用方先跑 migrate；
 * 判据 4 会在同一个库里跑两轮 up→down→up，收尾把库留在「四份 up 已应用」的状态，供同库其它用例继续用。
 *
 * 与 `fourlib.pg.integration.test.ts` 的分工：那一份验 provider/service 的读写语义与归属断言；
 * 这一份只验「库自己」的约束与迁移，不碰 service 层，也不改任何生产代码。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createFourLibPgPool, type PgPoolLike } from './pg-pool.js';
import { PgFourLibProvider } from './pg-provider.js';
import {
  FOURLIB_ORG_ID_DDL,
  FOURLIB_ORG_ID_DDL_DOWN,
  FOURLIB_ORG_UNIQUE_DDL,
  FOURLIB_ORG_UNIQUE_DDL_DOWN,
  FOURLIB_OWNERSHIP_DDL,
  FOURLIB_OWNERSHIP_DDL_DOWN,
  FOURLIB_RESOURCES_DDL,
  FOURLIB_RESOURCES_DDL_DOWN,
} from './migrations/schema.js';

const pgUrl = process.env.DSH_E2E_PG_URL;

if (!pgUrl) {
  console.warn(
    '[skip] fourlib 真库约束用例：未设置 DSH_E2E_PG_URL；本用例需要真实 PostgreSQL，' +
      '缺失时跳过，SQL 文本断言不作为 org_id 隔离 / 唯一键 / 迁移幂等的结论证据。',
  );
}

/** 001→004，顺序不可换：004 依赖 003 加的 org_id 列，003 依赖 001/002 建的表。 */
const UP_DDLS = [FOURLIB_RESOURCES_DDL, FOURLIB_OWNERSHIP_DDL, FOURLIB_ORG_ID_DDL, FOURLIB_ORG_UNIQUE_DDL];

/** 004→001，与 UP_DDLS 严格逆序：先撤唯一索引与列，再撤归属表，最后撤资源表。 */
const DOWN_DDLS = [
  FOURLIB_ORG_UNIQUE_DDL_DOWN,
  FOURLIB_ORG_ID_DDL_DOWN,
  FOURLIB_OWNERSHIP_DDL_DOWN,
  FOURLIB_RESOURCES_DDL_DOWN,
];

const TABLES = ['fourlib_resources', 'fourlib_assistant_ownership', 'fourlib_project_ownership'] as const;

/** 004 建的表达式唯一索引名（判据 3 要断言冲突来自它，而不是别的唯一键）。 */
const ORG_UNIQUE_INDEX = 'uq_fourlib_resource_org';

async function applyMigrationsUp(pool: PgPoolLike): Promise<void> {
  for (const ddl of UP_DDLS) await pool.query(ddl);
}

async function applyMigrationsDown(pool: PgPoolLike): Promise<void> {
  for (const ddl of DOWN_DDLS) await pool.query(ddl);
}

/** to_regclass：表/索引不存在返回 null，存在返回其 regclass 文本；本身在两种状态下都可执行。 */
async function regclassOf(pool: PgPoolLike, name: string): Promise<string | null> {
  const result = await pool.query('SELECT to_regclass($1::text) AS name', [name]);
  const value = result.rows[0]?.name;
  return value === null || value === undefined ? null : String(value);
}

async function columnCount(pool: PgPoolLike, table: string, column: string): Promise<number> {
  const result = await pool.query(
    `SELECT count(*)::int AS n
       FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
    [table, column],
  );
  const n = result.rows[0]?.n;
  return typeof n === 'number' ? n : Number(n ?? 0);
}

async function countRows(pool: PgPoolLike, sql: string, params: unknown[]): Promise<number> {
  const result = await pool.query(sql, params);
  const n = result.rows[0]?.n;
  return typeof n === 'number' ? n : Number(n ?? 0);
}

interface PgErrorLike {
  code?: string;
  constraint?: string;
  message?: string;
}

/** `pg` 抛出的 DatabaseError 带 SQLSTATE（code）与出错的 constraint 名，二者是判据 2/3 的断言对象。 */
function pgError(error: unknown): PgErrorLike {
  if (typeof error === 'object' && error !== null) return error as PgErrorLike;
  return {};
}

/** 先 applyMigrationsUp（幂等）再 TRUNCATE：判据 4 的 down 会重建表，故数据只在本文件内自管理。 */
describe.skipIf(!pgUrl)('fourlib 真库约束（org_id 隔离 / CHECK / 004 唯一索引 / 迁移幂等）', () => {
  let pool: PgPoolLike;
  let orgA: PgFourLibProvider;
  let orgB: PgFourLibProvider;

  beforeAll(async () => {
    pool = createFourLibPgPool(pgUrl as string, 5);
    await applyMigrationsUp(pool);
    await pool.query(
      'TRUNCATE fourlib_resources, fourlib_project_ownership, fourlib_assistant_ownership RESTART IDENTITY',
    );
    orgA = new PgFourLibProvider(pool, { orgId: 'org-a' });
    orgB = new PgFourLibProvider(pool, { orgId: 'org-b' });
  });

  afterAll(async () => {
    // 收尾把库留在四份 up 已应用的状态（判据 4 的最后一轮已经如此，这里再兜一次，幂等）。
    if (pool) {
      await applyMigrationsUp(pool);
      await pool.end();
    }
  });

  it('判据 1 · org-a 写 1 条 → org-b 同 key 查询返回 0 条', async () => {
    const identity = { resourceType: 'knowledge', scope: 'user', scopeId: 'u-shared', key: 'kb-tenant' } as const;

    const written = await orgA.upsert({ ...identity, value: 'org-a 的私有知识' });
    expect(written.orgId).toBe('org-a');

    // 写侧：org-a 自己读得到（证明这一条真的落库，不是两边都读空的假隔离）。
    const ownRow = await orgA.get(identity);
    expect(ownRow?.value).toBe('org-a 的私有知识');
    expect(ownRow?.orgId).toBe('org-a');

    // 读侧：org-b 以同一身份（同 resource_type/scope/scope_id/key）查询，get 与 list 都必须为空。
    expect(await orgB.get(identity)).toBeNull();
    expect(await orgB.list({ resourceType: 'knowledge', scope: 'user', scopeId: 'u-shared' })).toEqual([]);

    // 直查 SQL 复核（不经过 provider 的谓词，避免「读路径自己过滤」造成的假证据）：
    // 该 key 全表恰好 1 行，且 org_id 只可能是 org-a。
    expect(
      await countRows(pool, 'SELECT count(*)::int AS n FROM fourlib_resources WHERE key = $1', ['kb-tenant']),
    ).toBe(1);
    expect(
      await countRows(pool, 'SELECT count(*)::int AS n FROM fourlib_resources WHERE org_id = $1 AND key = $2', [
        'org-b',
        'kb-tenant',
      ]),
    ).toBe(0);
  });

  it('判据 2 · scope=platform 且 scope_id 非 NULL → 被 chk_fourlib_scope_id 拒绝', async () => {
    // 走裸 SQL：provider 的 validateIdentity 会在内存侧先拒，那样只能证明内存校验，
    // 证明不了 001 的 CHECK 真的在库里摆着。这里绕开内存校验，直接打到表上。
    let caught: unknown;
    try {
      await pool.query(
        `INSERT INTO fourlib_resources (org_id, resource_type, scope, scope_id, key, value)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        ['org-a', 'param', 'platform', 'u-must-be-null', 'bad-platform-scope', '不应落库'],
      );
    } catch (error) {
      caught = error;
    }

    expect(pgError(caught).code).toBe('23514');
    expect(pgError(caught).constraint).toBe('chk_fourlib_scope_id');
    expect(
      await countRows(pool, 'SELECT count(*)::int AS n FROM fourlib_resources WHERE key = $1', [
        'bad-platform-scope',
      ]),
    ).toBe(0);

    // 同一 CHECK 的另一半：非 platform 层缺 scope_id 也必须被拒（否则隔离可被空 scope_id 绕过）。
    let caughtNonPlatform: unknown;
    try {
      await pool.query(
        `INSERT INTO fourlib_resources (org_id, resource_type, scope, scope_id, key, value)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        ['org-a', 'param', 'user', null, 'missing-scope-id', '不应落库'],
      );
    } catch (error) {
      caughtNonPlatform = error;
    }
    expect(pgError(caughtNonPlatform).code).toBe('23514');
    expect(pgError(caughtNonPlatform).constraint).toBe('chk_fourlib_scope_id');
  });

  it('判据 3 · 同 (org_id,resource_type,scope,COALESCE(scope_id,\'\'),key) 二次插入被 uq_fourlib_resource_org 拦住', async () => {
    const insertRule = (orgId: string, scopeId: string | null, key: string): Promise<unknown> =>
      pool.query(
        `INSERT INTO fourlib_resources (org_id, resource_type, scope, scope_id, key, value)
         VALUES ($1, 'rule', 'user', $2, $3, 'v1')`,
        [orgId, scopeId, key],
      );

    await insertRule('org-dup', 'u-dup', 'rule-dup');

    // 五元组完全相同 → 23505，且冲突必须来自 004 的表达式索引（不是 001 的旧唯一键，
    // 001 的两条在 004 up 里已被撤掉）。
    let caught: unknown;
    try {
      await insertRule('org-dup', 'u-dup', 'rule-dup');
    } catch (error) {
      caught = error;
    }
    expect(pgError(caught).code).toBe('23505');
    expect(pgError(caught).constraint).toBe(ORG_UNIQUE_INDEX);

    // 004 存在的目的：同 key 换一个组织必须能写进去（否则 org-a 写过的 key，org-b 永远写不进）。
    await insertRule('org-dup2', 'u-dup', 'rule-dup');
    expect(
      await countRows(pool, 'SELECT count(*)::int AS n FROM fourlib_resources WHERE key = $1', ['rule-dup']),
    ).toBe(2);

    // 表达式索引用 COALESCE(scope_id,'') 归一 NULL：platform 层（scope_id 恒 NULL）的重复写入同样被它拦住，
    // 证明 platform 层不因 NULL 互不相等而漏出第二条。
    await pool.query(
      `INSERT INTO fourlib_resources (org_id, resource_type, scope, scope_id, key, value)
       VALUES ($1, 'param', 'platform', NULL, $2, 'p1')`,
      ['org-dup', 'param-dup'],
    );
    let caughtPlatform: unknown;
    try {
      await pool.query(
        `INSERT INTO fourlib_resources (org_id, resource_type, scope, scope_id, key, value)
         VALUES ($1, 'param', 'platform', NULL, $2, 'p2')`,
        ['org-dup', 'param-dup'],
      );
    } catch (error) {
      caughtPlatform = error;
    }
    expect(pgError(caughtPlatform).code).toBe('23505');
    expect(pgError(caughtPlatform).constraint).toBe(ORG_UNIQUE_INDEX);
  });

  it('判据 4 · 001~004 up→down→up 两轮幂等，to_regclass 全程有效', async () => {
    // 004 down 要加回 001 的表级 UNIQUE（不含 org_id），跨组织同键行会让它失败 ——
    // 这正是 004 注释里写的「旧约束容纳不下租户维度」，所以演练前先清空数据。
    await pool.query('TRUNCATE fourlib_resources, fourlib_project_ownership, fourlib_assistant_ownership');

    const expectUp = async (stage: string): Promise<void> => {
      for (const table of TABLES) {
        expect(await regclassOf(pool, table), `${stage}: ${table} 应存在`).toBe(table);
        expect(await columnCount(pool, table, 'org_id'), `${stage}: ${table}.org_id 应存在`).toBe(1);
      }
      expect(await regclassOf(pool, ORG_UNIQUE_INDEX), `${stage}: ${ORG_UNIQUE_INDEX} 应存在`).toBe(
        ORG_UNIQUE_INDEX,
      );
      // 001 的两条旧唯一键在 004 up 后必须已撤掉，否则唯一性是两张口径并存（真库里会漏一种冲突）。
      expect(await regclassOf(pool, 'uq_fourlib_resource_platform'), `${stage}: 001 的 platform 唯一索引应已撤`).toBeNull();
    };

    const expectDown = async (stage: string): Promise<void> => {
      for (const table of TABLES) {
        expect(await regclassOf(pool, table), `${stage}: ${table} 应不存在`).toBeNull();
      }
      expect(await regclassOf(pool, ORG_UNIQUE_INDEX), `${stage}: ${ORG_UNIQUE_INDEX} 应不存在`).toBeNull();
    };

    for (let round = 1; round <= 2; round += 1) {
      await applyMigrationsUp(pool);
      await expectUp(`第 ${round} 轮 up`);

      // 同一轮内重复 up：全部 IF NOT EXISTS / IF EXISTS，必须空转且状态不变（幂等）。
      await applyMigrationsUp(pool);
      await expectUp(`第 ${round} 轮 重复 up`);

      await applyMigrationsDown(pool);
      await expectDown(`第 ${round} 轮 down`);

      await applyMigrationsUp(pool);
      await expectUp(`第 ${round} 轮 down 后 up`);
    }

    // 收尾：库停在完整迁移态，且约束真的还能拦一次（证明 up 回来的不是空壳）。
    let caught: unknown;
    try {
      await pool.query(
        `INSERT INTO fourlib_resources (org_id, resource_type, scope, scope_id, key, value)
         VALUES ($1, 'rule', 'user', $2, $3, 'v1')`,
        ['org-final', 'u-final', 'rule-final'],
      );
      await pool.query(
        `INSERT INTO fourlib_resources (org_id, resource_type, scope, scope_id, key, value)
         VALUES ($1, 'rule', 'user', $2, $3, 'v2')`,
        ['org-final', 'u-final', 'rule-final'],
      );
    } catch (error) {
      caught = error;
    }
    expect(pgError(caught).code).toBe('23505');
    expect(pgError(caught).constraint).toBe(ORG_UNIQUE_INDEX);
  });
});

/**
 * B36-I12 · down 幂等：空库（无表）/ 表已被 001.down 删掉 / 重复执行三种状态下都不报错。
 *
 * 缺陷现场（B36-I06 用真库跑出来的）：`001.down` 先删表后再跑 `004.down`，
 * `ALTER TABLE ... ADD CONSTRAINT` 与 `CREATE UNIQUE INDEX ... ON fourlib_resources` 都抛
 * `42P01 relation does not exist`；`003.down` 的 `ALTER TABLE ... DROP COLUMN IF EXISTS` 同理 ——
 * `IF EXISTS` 只覆盖「列/索引不存在」，不覆盖「表不存在」。
 *
 * 本组直接执行 `migrations/*.sql` 本体（psql 部署路径真正跑的文件，也是本 issue 的交付物）。
 * `schema.ts` 内嵌常量另有漂移闸门（`fourlib.tenant.test.ts` / `fourlib.org-id.test.ts`）
 * 保证与这些 .sql 去注释/空白后逐字一致，故这里不重复断言常量。
 * 既有 4 例维持原样：本组只追加，不改动它们的断言与顺序。
 */
describe.skipIf(!pgUrl)('fourlib 迁移 down 幂等（空库 / 表已删 / 重复执行）', () => {
  let pool: PgPoolLike;

  /** 正序 up：001 建表 → 002 归属表 → 003 org_id → 004 唯一键。 */
  const UP_FILES = [
    '001_fourlib_resources.up.sql',
    '002_fourlib_ownership.up.sql',
    '003_fourlib_org_id.up.sql',
    '004_fourlib_org_unique.up.sql',
  ] as const;

  /** 逆序 down 是正确回滚顺序；「001 先行」那条更严苛的顺序单独有用例。 */
  const DOWN_FILES = [
    '004_fourlib_org_unique.down.sql',
    '003_fourlib_org_id.down.sql',
    '002_fourlib_ownership.down.sql',
    '001_fourlib_resources.down.sql',
  ] as const;

  /** down 之后应当一并消失的索引（001/002/003/004 各自建的）。 */
  const MIGRATION_RELATIONS = [
    ORG_UNIQUE_INDEX,
    'uq_fourlib_resource_platform',
    'idx_fourlib_lookup',
    'idx_fourlib_key',
    'idx_fourlib_project_owner',
    'idx_fourlib_resources_org',
    'idx_fourlib_assistant_org',
    'idx_fourlib_project_org',
  ] as const;

  const readMigration = (name: string): string =>
    readFileSync(path.join(__dirname, 'migrations', name), 'utf8').replace(/\r\n/g, '\n');

  const runFiles = async (files: readonly string[]): Promise<void> => {
    for (const name of files) await pool.query(readMigration(name));
  };

  /** 「全量 down 之后什么都不剩」：表与各迁移建的索引都必须为 NULL。 */
  const expectAllGone = async (stage: string): Promise<void> => {
    for (const table of TABLES) {
      expect(await regclassOf(pool, table), `${stage}: ${table} 应不存在`).toBeNull();
    }
    for (const relation of MIGRATION_RELATIONS) {
      expect(await regclassOf(pool, relation), `${stage}: ${relation} 应不存在`).toBeNull();
    }
  };

  /** 判据 3 的「结束态与开始态一致」：把同一组 relname 的 to_regclass 结果整体快照比对。 */
  const snapshot = async (): Promise<string[]> => {
    const rows: string[] = [];
    for (const table of TABLES) rows.push(String(await regclassOf(pool, table)));
    for (const relation of MIGRATION_RELATIONS) rows.push(String(await regclassOf(pool, relation)));
    return rows;
  };

  beforeAll(async () => {
    pool = createFourLibPgPool(pgUrl as string, 5);
    // 本组自管起点：先全量 down 落到「无表」基线（表可能已被上一组用例收尾成 up 态）。
    // 这一步本身也要求 004.down 在有表时照旧把旧唯一键加回来，故顺带覆盖「正常回滚」路径。
    await runFiles(DOWN_FILES);
  });

  afterAll(async () => {
    if (pool) {
      // 与既有 4 例同一收尾口径：回到 001~004 全 up，供同库其它用例继续用。
      await applyMigrationsUp(pool);
      await pool.end();
    }
  });

  it('判据 1 · 空库（无表）执行 004.down → 不报错，fourlib_resources 仍为 NULL', async () => {
    await expectAllGone('空库基线');

    // 缺陷现场：表不存在时 ADD CONSTRAINT / CREATE UNIQUE INDEX 都曾抛 42P01。此处必须 resolve。
    await expect(runFiles(['004_fourlib_org_unique.down.sql'])).resolves.toBeUndefined();

    // 空转不得「凭空建东西」：表仍 NULL，索引也不得被 CREATE INDEX 造出来。
    expect(await regclassOf(pool, 'fourlib_resources')).toBeNull();
    expect(await regclassOf(pool, ORG_UNIQUE_INDEX)).toBeNull();
    expect(await regclassOf(pool, 'uq_fourlib_resource_platform')).toBeNull();

    // 同一份 down 在空库上重复执行也必须成功（幂等）。
    await expect(runFiles(['004_fourlib_org_unique.down.sql'])).resolves.toBeUndefined();
    expect(await regclassOf(pool, 'fourlib_resources')).toBeNull();
  });

  it('判据 2 · 001~004 全量 down 连跑两次 → 两次均成功，表全程不存在', async () => {
    await runFiles(UP_FILES);
    for (const table of TABLES) {
      expect(await regclassOf(pool, table), `up 后 ${table} 应存在`).toBe(table);
    }

    await expect(runFiles(DOWN_FILES)).resolves.toBeUndefined();
    await expectAllGone('第 1 次全量 down');

    // 第 2 次跑在「表已被删掉」的库上：004.down / 003.down 的表级 DDL 必须静默空转。
    await expect(runFiles(DOWN_FILES)).resolves.toBeUndefined();
    await expectAllGone('第 2 次全量 down');
  });

  it('判据 2 附 · 表已删后按 001→004 顺序再跑 down（原始 42P01 场景）→ 不报错', async () => {
    // 「先删表、后跑 003/004」正是 B36-I06 撞到 42P01 的调用顺序：001.down 之后表已不存在，
    // 003.down 的 DROP COLUMN 与 004.down 的 ADD CONSTRAINT / CREATE INDEX 都打在空气上。
    await runFiles(UP_FILES);
    await runFiles([
      '001_fourlib_resources.down.sql',
      '002_fourlib_ownership.down.sql',
      '003_fourlib_org_id.down.sql',
      '004_fourlib_org_unique.down.sql',
    ]);
    await expectAllGone('001 先行的全量 down');
  });

  it('判据 3 · up→down→up→down 两轮成功，结束态与开始一致', async () => {
    await runFiles(DOWN_FILES);
    const before = await snapshot();

    for (let round = 1; round <= 2; round += 1) {
      await runFiles(UP_FILES);
      for (const table of TABLES) {
        expect(await regclassOf(pool, table), `第 ${round} 轮 up: ${table} 应存在`).toBe(table);
        expect(await columnCount(pool, table, 'org_id'), `第 ${round} 轮 up: ${table}.org_id 应存在`).toBe(1);
      }
      expect(await regclassOf(pool, ORG_UNIQUE_INDEX), `第 ${round} 轮 up: ${ORG_UNIQUE_INDEX} 应存在`).toBe(
        ORG_UNIQUE_INDEX,
      );

      await runFiles(DOWN_FILES);
      await expectAllGone(`第 ${round} 轮 down`);
    }

    // 结束态与开始态逐项一致（全为 null），不是「表还在但列/索引丢了」的半截态。
    expect(await snapshot()).toEqual(before);
  });
});
