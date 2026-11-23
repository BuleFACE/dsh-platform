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
