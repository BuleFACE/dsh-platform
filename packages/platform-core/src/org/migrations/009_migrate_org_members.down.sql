-- B35-I02 · 回滚 `009_migrate_org_members.up.sql`。
--
-- **不 DROP TABLE**：`org_membership` 的权威 DDL 在 `session/migrations/002_org_membership.up.sql`
-- （I01b），本迁移只是往里灌了存量数据。DROP 会把 I01b 的表、索引、外键一起带走，等于越界改别人的
-- 表结构（本条白名单不含 session/migrations）。
--
-- 只删「迁移产物」：即 `org_config.members` 里**当前仍存在、且角色完全相同**的 (org_id, user_id)。
-- 口径选择理由：
--  - 不加标记列（`status`/`migrated_at` 一律不许加，评审 P3-2 明确否决软删/状态列）→ 只能按内容反推；
--  - 按 (org, uid, role) 三元组反推，能保住「迁移后 API 新邀请 / 改过角色」的行不动；
--  - 残留风险（记账）：若某行是迁移搬进来的、之后又被 API 删掉再以同角色加回来，本回滚会把它一并删掉——
--    同值数据在无标记列的前提下不可区分。真需要精确回滚就整库按备份恢复。
--
-- 幂等：重复执行只会把已经删掉的行再匹配 0 次（`DELETE … WHERE EXISTS`，无副作用）。
-- 执行顺序：`org_membership` 不在（空库/30-session 未跑）时直接跳过，不报错。

DO $$
DECLARE
  removed integer;
BEGIN
  IF to_regclass('org_membership') IS NULL THEN
    RAISE NOTICE 'B35-I02 009 down：org_membership 不存在，无需回滚';
    RETURN;
  END IF;

  DELETE FROM org_membership om
   WHERE EXISTS (
           SELECT 1
             FROM org_config c
             CROSS JOIN LATERAL jsonb_array_elements(
                    CASE WHEN jsonb_typeof(c.members) = 'array' THEN c.members ELSE '[]'::jsonb END
                  ) AS m(value)
            WHERE c.org_id = om.org_id
              AND jsonb_typeof(m.value) = 'object'
              AND btrim(COALESCE(m.value ->> 'uid', '')) = om.user_id
              AND CASE lower(btrim(COALESCE(m.value ->> 'role', '')))
                    WHEN 'owner' THEN 'owner'
                    WHEN 'admin' THEN 'admin'
                    ELSE 'member'
                  END = om.role
         );

  GET DIAGNOSTICS removed = ROW_COUNT;
  RAISE NOTICE 'B35-I02 009 down：已删除 % 行迁移产物（org_membership 表本身保留，归 I01b）', removed;
END $$;
