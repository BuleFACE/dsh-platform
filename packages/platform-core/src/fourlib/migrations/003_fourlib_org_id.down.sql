-- B35-I08 回滚：撤下 003 给四库三表加的 org_id 列与三个索引。
--
-- 只 drop 本迁移自己加的东西：不触碰 001/002 建的表、列、约束与索引。
-- DROP COLUMN 会连带掉依赖该列的索引，这里仍先显式 DROP INDEX，便于逐条断言与重复执行；
-- 全部 IF EXISTS，表/列/索引不存在时空转，幂等可重复执行。
--
-- B36-I12：`DROP COLUMN IF EXISTS` 的 IF EXISTS 管「列不存在」，**不管「表不存在」**。
-- 001.down 先行或全量 down 跑第二遍时表已被删除，裸 ALTER TABLE 会抛 42P01（relation does not exist）。
-- 故每条 ALTER TABLE 都包进 `to_regclass(<表>) IS NOT NULL` 分支：表不在时该表整支空转。
-- 用 DO 块而非 `ALTER TABLE IF EXISTS <表> DROP COLUMN ...`，是为了让三条 DDL 正文与
-- 既有 .sql / schema.ts 内嵌常量保持逐字一致（漂移闸门逐字比对）。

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
