-- B35-I08 · 四库三表补 org_id（R1-01：所有资源带 org_id，跨租户默认拒绝）。
--
-- 范围：fourlib_resources / fourlib_assistant_ownership / fourlib_project_ownership 各加一列 org_id TEXT。
-- 只加列加索引，不动 001/002 既有表结构、约束与索引（既有迁移不改，只新增 003）。
--
-- 可空、无 DEFAULT、不回填：
-- - 历史行的组织归属未知，编造归属比留空更危险，故一律留 NULL；
-- - NULL 恰好就是 fail-closed 的来源：租户谓词 `WHERE org_id = $1` 在 SQL 三值逻辑下
--   对 NULL 恒为 UNKNOWN（不命中），因此旧行不会被任何组织“顺带”读到，
--   也不会被默认放进第一个/任意一个组织。
--
-- 幂等：ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS，空库与既有库重复执行都安全。

ALTER TABLE fourlib_resources ADD COLUMN IF NOT EXISTS org_id TEXT;
ALTER TABLE fourlib_assistant_ownership ADD COLUMN IF NOT EXISTS org_id TEXT;
ALTER TABLE fourlib_project_ownership ADD COLUMN IF NOT EXISTS org_id TEXT;

-- 租户读谓词恒以 org_id 打头，故索引也以 org_id 打头；资源表再带上既有定位三元组，
-- 使「某组织内某作用域」的一次取数仍是一次索引扫描。
CREATE INDEX IF NOT EXISTS idx_fourlib_resources_org ON fourlib_resources (org_id, resource_type, scope, scope_id);
CREATE INDEX IF NOT EXISTS idx_fourlib_assistant_org ON fourlib_assistant_ownership (org_id);
CREATE INDEX IF NOT EXISTS idx_fourlib_project_org ON fourlib_project_ownership (org_id);
