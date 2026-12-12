-- B35-I10 回滚：干净回到 001 的原始状态。
--
-- 001 里那两个唯一性对象是**两种不同对象**，必须分别处理：
--   CONSTRAINT uq_fourlib_resource UNIQUE (...)            → 表级约束，用 ALTER TABLE ... DROP CONSTRAINT
--   CREATE UNIQUE INDEX uq_fourlib_resource_platform ...   → 独立索引，用 DROP INDEX
-- 对独立索引用 DROP CONSTRAINT、或对约束用 DROP INDEX，都会报「对象不存在」或留下残骸。
--
-- 顺序：先删 004 新建的四条依赖 org_id 的索引，再重建 001 的两个原始对象
-- （反了会因新索引仍在、或列上已有等价唯一性而失败）。
-- 全程 IF EXISTS / IF NOT EXISTS，重复执行安全；约束先 DROP IF EXISTS 再 ADD，因此也是幂等的。
--
-- 注意：若库里已存在「同 (resource_type, scope, scope_id, key) 分属不同组织」的行，
-- 重建旧约束会因重复键失败 —— 这正是旧约束容纳不下租户维度的表现，回滚前需先清理跨组织同键数据。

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
