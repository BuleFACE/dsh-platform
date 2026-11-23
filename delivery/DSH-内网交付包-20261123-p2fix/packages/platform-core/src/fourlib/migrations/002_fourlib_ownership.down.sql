-- 回滚 002_fourlib_ownership.up.sql：先删 project 表（外键引用 assistant 表），再删 assistant 表。
-- 注意：回滚会清空全部归属关系，仅在迁移演练/环境重建时执行。

DROP INDEX IF EXISTS idx_fourlib_project_owner;
DROP TABLE IF EXISTS fourlib_project_ownership;
DROP TABLE IF EXISTS fourlib_assistant_ownership;
