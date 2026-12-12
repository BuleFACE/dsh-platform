-- B35-I10 回滚：撤掉 004 的 org 维度唯一索引，恢复 001 的两条既有唯一键。
--
-- 与 004.up 严格互为逆操作：DROP uq_fourlib_resource_org → 加回表级 UNIQUE → 加回 platform 部分唯一索引。
-- 注意：若库中已存在「同 (resource_type, scope, scope_id, key) 分属不同组织」的行，
-- 加回旧约束会因重复键失败 —— 这正是旧约束容纳不下租户维度的表现，回滚前需先清理跨组织同键数据。
-- 全部 IF EXISTS / 存在性判断，空库或重复执行不报错。
--
-- B36-I12 修正「空库/重复执行不报错」这句此前不成立的部分：
-- 裸的 ALTER TABLE / CREATE INDEX 是**表级** DDL，`IF EXISTS` 只在语句自己那一级生效——
-- `DROP INDEX IF EXISTS` 管「索引不存在」，`DROP COLUMN IF EXISTS` 管「列不存在」，
-- 但都不管「表不存在」。001.down 先行或全量 down 跑第二遍时 fourlib_resources 已被删除，
-- 于是 ADD CONSTRAINT 与 CREATE UNIQUE INDEX 都会抛 42P01（relation does not exist）。
-- 因此把两条表级 DDL 一并收进 `to_regclass('fourlib_resources') IS NOT NULL` 分支：
-- 表不在时整块空转（此时约束已随表消失、索引已被 001.down 一并删掉，本迁移无可补做之物）。
-- CREATE INDEX 不能直接写在 IF 分支之外的可选路径里，故用 EXECUTE 执行同一句文本，
-- DDL 正文与 004.up / schema.ts 内嵌常量保持一致，漂移闸门照旧逐字比对。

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
