-- B35-I10 · 四库唯一键补 org_id（跨租户同 key 不再互撞 23505，同租户内仍唯一）。
--
-- 为什么必须改：001 的唯一性不含 org_id
--   CONSTRAINT uq_fourlib_resource UNIQUE (resource_type, scope, scope_id, key)
--   CREATE UNIQUE INDEX uq_fourlib_resource_platform (resource_type, scope, key) WHERE scope_id IS NULL
-- 一旦读写路径带上 `WHERE org_id = ...` 谓词，跨租户写同一个 key 就会走成：
--   UPDATE 命中 0 行 → INSERT 撞 001 的旧唯一键 → 23505 → A 组织写过之后 B 组织永远写不进去。
-- 所以「把 org_id 加进谓词」这件事的配套迁移只有一条：唯一键先把 org_id 算进去。
--
-- 做法：撤掉 001 的两个唯一键，换成一条覆盖 org_id 的唯一索引。
-- 用表达式索引而非表级 UNIQUE 约束的原因（两处 NULL 都得互斥）：
--   1. platform 层 scope_id 恒为 NULL，而 UNIQUE 约束里 NULL 互不相等，本来就要靠部分索引兜；
--   2. org_id 按 003 的口径可空且不回填，UNIQUE (org_id, ...) 对 NULL 行同样互不相等 ——
--      未绑定组织的存量行会退化成「同身份可重复插入」，与内存 provider 的单槽位语义分叉。
--   COALESCE(org_id, '') / COALESCE(scope_id, '') 把 NULL 归一成同一个取值后，一条索引同时管住
--   平台层、未绑定组织行与正常租户行；org_id 的空串已在 fourlib.types.normalizeOrgId 折叠成 NULL，
--   不会出现 '' 与 NULL 抢同一槽位的假冲突。
--
-- 不重写 001 的 .sql（既有迁移冻结），本迁移只做增量 DDL；幂等，可重复执行。

ALTER TABLE fourlib_resources DROP CONSTRAINT IF EXISTS uq_fourlib_resource;
DROP INDEX IF EXISTS uq_fourlib_resource_platform;

CREATE UNIQUE INDEX IF NOT EXISTS uq_fourlib_resource_org
  ON fourlib_resources (
    COALESCE(org_id, ''),
    resource_type,
    scope,
    COALESCE(scope_id, ''),
    key
  );
