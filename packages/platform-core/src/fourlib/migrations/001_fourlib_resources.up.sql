-- Phase 2 段 1（M2.1）：fourlib 四库（memory / knowledge / rule / param）统一作用域存储
-- 连接串由上层配置注入，本文件不写死；幂等，可重复执行（IF NOT EXISTS）。
--
-- 统一表 fourlib_resources：四类资源共用一张表，resource_type 区分类别，
-- scope + scope_id 定位作用域；唯一约束保证同一作用域内同 key 只存一条。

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

-- platform 层 scope_id 恒为 NULL：PostgreSQL 唯一索引中 NULL 视为互异，
-- 需用部分唯一索引保证平台层同 key 只存一条。
CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_platform
  ON fourlib_resources (resource_type, scope, key)
  WHERE scope_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_fourlib_lookup ON fourlib_resources (resource_type, scope, scope_id);
CREATE INDEX IF NOT EXISTS idx_fourlib_key    ON fourlib_resources (key);
