-- B35-I08 回滚：撤下 003 给四库三表加的 org_id 列与三个索引。
--
-- 只 drop 本迁移自己加的东西：不触碰 001/002 建的表、列、约束与索引。
-- DROP COLUMN 会连带掉依赖该列的索引，这里仍先显式 DROP INDEX，便于逐条断言与重复执行；
-- 全部 IF EXISTS，表/列/索引不存在时空转，幂等可重复执行。

DROP INDEX IF EXISTS idx_fourlib_resources_org;
DROP INDEX IF EXISTS idx_fourlib_assistant_org;
DROP INDEX IF EXISTS idx_fourlib_project_org;

ALTER TABLE fourlib_resources DROP COLUMN IF EXISTS org_id;
ALTER TABLE fourlib_assistant_ownership DROP COLUMN IF EXISTS org_id;
ALTER TABLE fourlib_project_ownership DROP COLUMN IF EXISTS org_id;
