-- 回滚 001_fourlib_resources.up.sql：先删索引，再删表（约束随表一并移除）。
-- 注意：回滚会清空 fourlib_resources 全部数据，仅在迁移演练/环境重建时执行。

DROP INDEX IF EXISTS idx_fourlib_key;
DROP INDEX IF EXISTS idx_fourlib_lookup;
DROP INDEX IF EXISTS uq_fourlib_resource_platform;
DROP TABLE IF EXISTS fourlib_resources;
