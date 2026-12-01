-- 序4 · org_membership 回滚（对应 002_org_membership.up.sql）。逆序：先索引后表。
DROP INDEX IF EXISTS idx_org_membership_user;
DROP TABLE IF EXISTS org_membership;
