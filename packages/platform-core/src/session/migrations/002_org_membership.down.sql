-- 序4 · org_membership 回滚（对应 002_org_membership.up.sql）。逆序：先索引后表。
-- 与 migrations/schema.ts 的 ORG_MEMBERSHIP_DDL_DOWN 同步修改。
-- B35-I01b：外键随表一起掉；显式 DROP CONSTRAINT 保留「只回滚外键」的路径，表不存在时空转。
DROP INDEX IF EXISTS idx_org_membership_user;
DO $$
BEGIN
  IF to_regclass('org_membership') IS NULL THEN
    RETURN;
  END IF;
  ALTER TABLE org_membership DROP CONSTRAINT IF EXISTS fk_org_membership_org;
END $$;
DROP TABLE IF EXISTS org_membership;
