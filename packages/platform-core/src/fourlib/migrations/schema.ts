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

export const FOURLIB_ORG_ID_DDL_DOWN = `
DROP INDEX IF EXISTS idx_fourlib_resources_org;
DROP INDEX IF EXISTS idx_fourlib_assistant_org;
DROP INDEX IF EXISTS idx_fourlib_project_org;

ALTER TABLE fourlib_resources DROP COLUMN IF EXISTS org_id;
ALTER TABLE fourlib_assistant_ownership DROP COLUMN IF EXISTS org_id;
ALTER TABLE fourlib_project_ownership DROP COLUMN IF EXISTS org_id;
`;

/**
 * 四库唯一键补 org_id（B35-I10），与同目录 004_fourlib_org_unique.up.sql 保持一致。
 * 回滚 DDL 对应 004_fourlib_org_unique.down.sql。两份内容必须同步修改
 * （`fourlib.org-id.test.ts` 设防漂移闸门，去注释/空白后逐字比对）。
 *
 * 为什么要单独一份：001 的 `uq_fourlib_resource` / `uq_fourlib_resource_platform` 不含 org_id，
 * 读写路径一带租户谓词，跨租户写同 key 就会 UPDATE 命中 0 行后 INSERT 撞旧唯一键（23505），
 * 结果是 A 组织写过的 key，B 组织永远写不进去。唯一键必须先把 org_id 算进去，
 * 否则 I10 的谓词改动在生产上直接变成写入故障。
 *
 * 为什么不把 org_id 直接塞进表级 UNIQUE：唯一索引里 NULL 互不相等，NULL 行会失去唯一约束保护。
 * 因此按「org_id 空/非空 × scope_id 空/非空」四组合各建一条部分唯一索引（详见 .sql 注释）：
 * 非空 org 走 (org_id, ...) 前缀，NULL org 走 legacy 部分索引，两条主查询各自吃得到索引。
 * 不用 COALESCE 表达式索引：读写谓词是 `org_id = $1` / `org_id IS NULL`，表达式索引命中不了。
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

CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_org_scoped
  ON fourlib_resources (org_id, resource_type, scope, scope_id, key)
  WHERE org_id IS NOT NULL AND scope_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_org_platform
  ON fourlib_resources (org_id, resource_type, scope, key)
  WHERE org_id IS NOT NULL AND scope_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_legacy_scoped
  ON fourlib_resources (resource_type, scope, scope_id, key)
  WHERE org_id IS NULL AND scope_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_legacy_platform
  ON fourlib_resources (resource_type, scope, key)
  WHERE org_id IS NULL AND scope_id IS NULL;
`;

export const FOURLIB_ORG_UNIQUE_DDL_DOWN = `
DROP INDEX IF EXISTS uq_fourlib_resource_org_scoped;
DROP INDEX IF EXISTS uq_fourlib_resource_org_platform;
DROP INDEX IF EXISTS uq_fourlib_resource_legacy_scoped;
DROP INDEX IF EXISTS uq_fourlib_resource_legacy_platform;

ALTER TABLE fourlib_resources DROP CONSTRAINT IF EXISTS uq_fourlib_resource;
ALTER TABLE fourlib_resources
  ADD CONSTRAINT uq_fourlib_resource UNIQUE (resource_type, scope, scope_id, key);

CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_platform
  ON fourlib_resources (resource_type, scope, key)
  WHERE scope_id IS NULL;
`;
