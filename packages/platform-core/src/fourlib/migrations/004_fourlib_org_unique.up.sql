-- B35-I10 · 四库唯一键补 org_id（跨租户同 key 不再互撞 23505，同租户内仍唯一）。
--
-- 为什么必须改：001 的唯一性不含 org_id
--   CONSTRAINT uq_fourlib_resource UNIQUE (resource_type, scope, scope_id, key)
--   CREATE UNIQUE INDEX uq_fourlib_resource_platform (resource_type, scope, key) WHERE scope_id IS NULL
-- 一旦读写路径带上租户谓词，跨租户写同一个 key 就会走成：
--   UPDATE 命中 0 行 → INSERT 撞 001 的旧唯一键 → 23505 → A 组织写过之后 B 组织永远写不进去。
-- 所以「把 org_id 加进谓词」这件事的配套迁移只有一条：唯一键先把 org_id 算进去。
--
-- 口径：org_id 非空的新行走 (org_id, ...) 唯一索引；org_id IS NULL 的历史/未绑定行
-- 单独留部分唯一索引，完整保留 001 的唯一性语义。**不**把 org_id 直接塞进表级 UNIQUE：
-- PostgreSQL 唯一索引里 NULL 互不相等，NULL 行会因此全部失去唯一约束保护
-- （同一身份可以插无数条 NULL 行），与内存 provider 的单槽位语义分叉。
-- 也**不**用 COALESCE(org_id, '') 表达式索引：表达式索引必须匹配表达式才命中，
-- 而读写谓词写的是 `org_id = $1` / `org_id IS NULL`，那样两条主查询都吃不到索引。
--
-- 为什么是四条而不是三条：唯一性要同时覆盖两个正交的「NULL 维度」——
--   a) org_id 是否为空（历史/未绑定 vs 正常租户）；
--   b) scope_id 是否为空（platform 层恒为 NULL，其余作用域恒非空，见 001 的 chk_fourlib_scope_id）。
-- 任一维度里的 NULL 都不会与自身互斥，所以每个组合都要一条部分唯一索引；
-- 只覆盖 a) 的 legacy 索引对 platform 行（scope_id NULL）依然不生效 —— 这正是 001 当初
-- 单独建 uq_fourlib_resource_platform 的原因。四条组合后逐字还原 001 的保证：
--   非空 org × 非 platform → uq_fourlib_resource_org_scoped
--   非空 org × platform   → uq_fourlib_resource_org_platform
--   NULL org × 非 platform → uq_fourlib_resource_legacy_scoped
--   NULL org × platform   → uq_fourlib_resource_legacy_platform
--
-- 不重写 001 的 .sql（既有迁移冻结），本迁移只做增量 DDL；幂等，可重复执行。

ALTER TABLE fourlib_resources DROP CONSTRAINT IF EXISTS uq_fourlib_resource;
DROP INDEX IF EXISTS uq_fourlib_resource_platform;

CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_org_scoped
  ON fourlib_resources (org_id, resource_type, scope, scope_id, key)
  WHERE org_id IS NOT NULL AND scope_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_org_platform
  ON fourlib_resources (org_id, resource_type, scope, key)
  WHERE org_id IS NOT NULL AND scope_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_legacy_scoped
  ON fourlib_resources (resource_type, scope, scope_id, key)
  WHERE org_id IS NULL AND scope_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_legacy_platform
  ON fourlib_resources (resource_type, scope, key)
  WHERE org_id IS NULL AND scope_id IS NULL;
