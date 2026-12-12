-- B35-I10 回滚：撤掉 004 的 org 维度唯一索引，恢复 001 的两条既有唯一键。
--
-- 与 004.up 严格互为逆操作：DROP uq_fourlib_resource_org → 加回表级 UNIQUE → 加回 platform 部分唯一索引。
-- 注意：若库中已存在「同 (resource_type, scope, scope_id, key) 分属不同组织」的行，
-- 加回旧约束会因重复键失败 —— 这正是旧约束容纳不下租户维度的表现，回滚前需先清理跨组织同键数据。
-- 全部 IF EXISTS / 存在性判断，空库或重复执行不报错。

DROP INDEX IF EXISTS uq_fourlib_resource_org;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_fourlib_resource'
      AND conrelid = to_regclass('fourlib_resources')
  ) THEN
    ALTER TABLE fourlib_resources
      ADD CONSTRAINT uq_fourlib_resource UNIQUE (resource_type, scope, scope_id, key);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_platform
  ON fourlib_resources (resource_type, scope, key)
  WHERE scope_id IS NULL;
