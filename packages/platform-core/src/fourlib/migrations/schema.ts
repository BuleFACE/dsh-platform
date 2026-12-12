/**
 * fourlib_resources 建表 DDL（与同目录 001_fourlib_resources.up.sql 保持一致）。
 * 脚本内嵌一份字符串，避免编译产物丢失 .sql 资源文件；两份内容必须同步修改。
 * 回滚 DDL 对应 001_fourlib_resources.down.sql。
 */
export const FOURLIB_RESOURCES_DDL = `
CREATE TABLE IF NOT EXISTS fourlib_resources (
  id            BIGSERIAL PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('memory', 'knowledge', 'rule', 'param')),
  scope         TEXT NOT NULL CHECK (scope IN ('platform', 'assistant', 'user', 'project')),
  scope_id      TEXT,
  key           TEXT NOT NULL,
  value         TEXT NOT NULL,
  label         TEXT,
  payload       JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_fourlib_scope_id CHECK (
    (scope = 'platform' AND scope_id IS NULL)
    OR (scope <> 'platform' AND scope_id IS NOT NULL AND scope_id <> '')
  ),
  CONSTRAINT uq_fourlib_resource UNIQUE (resource_type, scope, scope_id, key)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_platform
  ON fourlib_resources (resource_type, scope, key)
  WHERE scope_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_fourlib_lookup ON fourlib_resources (resource_type, scope, scope_id);
CREATE INDEX IF NOT EXISTS idx_fourlib_key    ON fourlib_resources (key);
`;

export const FOURLIB_RESOURCES_DDL_DOWN = `
DROP INDEX IF EXISTS idx_fourlib_key;
DROP INDEX IF EXISTS idx_fourlib_lookup;
DROP INDEX IF EXISTS uq_fourlib_resource_platform;
DROP TABLE IF EXISTS fourlib_resources;
`;

/**
 * 归属表 DDL（与同目录 002_fourlib_ownership.up.sql 保持一致）。
 * 回滚 DDL 对应 002_fourlib_ownership.down.sql。
 */
export const FOURLIB_OWNERSHIP_DDL = `
CREATE TABLE IF NOT EXISTS fourlib_assistant_ownership (
  assistant_id  TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL CHECK (owner_user_id <> ''),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS fourlib_project_ownership (
  project_id    TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL CHECK (owner_user_id <> ''),
  assistant_id  TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_fourlib_project_assistant
    FOREIGN KEY (assistant_id)
    REFERENCES fourlib_assistant_ownership (assistant_id)
    ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_fourlib_project_owner ON fourlib_project_ownership (owner_user_id);
`;

export const FOURLIB_OWNERSHIP_DDL_DOWN = `
DROP INDEX IF EXISTS idx_fourlib_project_owner;
DROP TABLE IF EXISTS fourlib_project_ownership;
DROP TABLE IF EXISTS fourlib_assistant_ownership;
`;

/**
 * 四库三表补 org_id（B35-I08 / R1-01），与同目录 003_fourlib_org_id.up.sql 保持一致。
 * 回滚 DDL 对应 003_fourlib_org_id.down.sql。两份内容必须同步修改
 * （`fourlib.org-id.test.ts` 设防漂移闸门，去注释/空白后逐字比对）。
 *
 * 调用方（两处，缺一即新库/旧库有一侧拿不到列）：
 * - `fourlib/migrate.ts`：`pool.query(FOURLIB_ORG_ID_DDL)`，与 001/002 的建表 DDL 同批执行；
 * - `003_fourlib_org_id.up.sql`：psql 手跑同一份语句，供只认 .sql 的部署流程使用。
 *
 * 只加列加索引，不重写 001/002 的 DDL：既有迁移不改，新增迁移单列一份常量
 * （因此 001/002 的 CREATE TABLE 里没有 org_id，新库靠本常量在 migrate 时补齐）。
 * 不用「把 org_id 塞进 001/002 的 DDL」的写法：`fourlib.validation.test.ts` 按去注释/空白后
 * 逐字比对 FOURLIB_RESOURCES_DDL 与 001 .sql，而 001 是冻结的既有迁移，动它会直接打破那道闸门。
 *
 * org_id 可空、无 DEFAULT、不回填——历史归属未知时留空，NULL 在三值逻辑下不命中
 * `WHERE org_id = $1`，旧行对任何组织都不可见（fail-closed）。
 */
export const FOURLIB_ORG_ID_DDL = `
ALTER TABLE fourlib_resources ADD COLUMN IF NOT EXISTS org_id TEXT;
ALTER TABLE fourlib_assistant_ownership ADD COLUMN IF NOT EXISTS org_id TEXT;
ALTER TABLE fourlib_project_ownership ADD COLUMN IF NOT EXISTS org_id TEXT;

CREATE INDEX IF NOT EXISTS idx_fourlib_resources_org ON fourlib_resources (org_id, resource_type, scope, scope_id);
CREATE INDEX IF NOT EXISTS idx_fourlib_assistant_org ON fourlib_assistant_ownership (org_id);
CREATE INDEX IF NOT EXISTS idx_fourlib_project_org ON fourlib_project_ownership (org_id);
`;

/**
 * 003 回滚（B36-I12 加固）：`DROP COLUMN IF EXISTS` 只管「列不存在」，不管「表不存在」——
 * 001.down 先行或全量 down 跑第二遍时表已删，裸 ALTER TABLE 抛 42P01。
 * 故每条 ALTER TABLE 包进 `to_regclass(<表>) IS NOT NULL` 分支，表不在时整支空转。
 * 与 `003_fourlib_org_id.down.sql` 逐字一致（`fourlib.org-id.test.ts` 设防漂移闸门）。
 */
export const FOURLIB_ORG_ID_DDL_DOWN = `
DROP INDEX IF EXISTS idx_fourlib_resources_org;
DROP INDEX IF EXISTS idx_fourlib_assistant_org;
DROP INDEX IF EXISTS idx_fourlib_project_org;

DO $$
BEGIN
  IF to_regclass('fourlib_resources') IS NOT NULL THEN
    ALTER TABLE fourlib_resources DROP COLUMN IF EXISTS org_id;
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('fourlib_assistant_ownership') IS NOT NULL THEN
    ALTER TABLE fourlib_assistant_ownership DROP COLUMN IF EXISTS org_id;
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('fourlib_project_ownership') IS NOT NULL THEN
    ALTER TABLE fourlib_project_ownership DROP COLUMN IF EXISTS org_id;
  END IF;
END $$;
`;

/**
 * 四库唯一键补 org_id（B35-I10），与同目录 004_fourlib_org_unique.up.sql 保持一致。
 * 回滚 DDL 对应 004_fourlib_org_unique.down.sql。两份内容必须同步修改
 * （`fourlib.tenant.test.ts` 设防漂移闸门，去注释/空白后逐字比对）。
 *
 * 为什么要单独一份：001 的 `uq_fourlib_resource` / `uq_fourlib_resource_platform` 不含 org_id，
 * 读写路径一带租户谓词，跨租户写同 key 就会 UPDATE 命中 0 行后 INSERT 撞旧唯一键（23505），
 * 结果是 A 组织写过的 key，B 组织永远写不进去。唯一键必须先把 org_id 算进去，
 * 否则 I10 的谓词改动在生产上直接变成写入故障。
 *
 * 也不许把 org_id 塞进 FOURLIB_RESOURCES_DDL：那一份被 `fourlib.validation.test.ts` 与冻结的
 * 001 .sql 逐字比对，改动即打破闸门（同 I08 对 003 的处理口径：既有迁移不改，新增迁移单列常量）。
 *
 * 调用方（两处，缺一即新库/旧库有一侧没有租户维度唯一键）：
 * - `fourlib/migrate.ts`：`pool.query(FOURLIB_ORG_UNIQUE_DDL)`，顺序在 001/002/003 之后；
 * - `004_fourlib_org_unique.up.sql`：psql 手跑同一份语句。
 */
export const FOURLIB_ORG_UNIQUE_DDL = `
ALTER TABLE fourlib_resources DROP CONSTRAINT IF EXISTS uq_fourlib_resource;
DROP INDEX IF EXISTS uq_fourlib_resource_platform;

CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_org
  ON fourlib_resources (
    COALESCE(org_id, ''),
    resource_type,
    scope,
    COALESCE(scope_id, ''),
    key
  );
`;

/**
 * 004 回滚（B36-I12 加固）：与 `004_fourlib_org_unique.down.sql` 逐字一致。
 * 表级 DDL（ADD CONSTRAINT / CREATE INDEX）在表被 001.down 删掉后裸执行会 42P01，
 * 故一并收进 `to_regclass('fourlib_resources') IS NOT NULL` 分支；CREATE INDEX 用 EXECUTE
 * 才能放进 IF 分支（DDL 正文不变，漂移闸门仍能逐字比对）。
 */
export const FOURLIB_ORG_UNIQUE_DDL_DOWN = `
DROP INDEX IF EXISTS uq_fourlib_resource_org;

DO $$
BEGIN
  IF to_regclass('fourlib_resources') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'uq_fourlib_resource'
        AND conrelid = to_regclass('fourlib_resources')
    ) THEN
      ALTER TABLE fourlib_resources
        ADD CONSTRAINT uq_fourlib_resource UNIQUE (resource_type, scope, scope_id, key);
    END IF;

    EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_platform
      ON fourlib_resources (resource_type, scope, key)
      WHERE scope_id IS NULL;';
  END IF;
END $$;
`;
