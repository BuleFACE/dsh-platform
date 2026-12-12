-- B35-I05 回滚：撤下 audit_events.org_id 及其索引。
-- 幂等：列/索引不存在时空转。
-- 注意：回滚会丢弃已写入的组织维度（含 002 之后写入的行），历史行本来就是 NULL，不受影响。

DROP INDEX IF EXISTS idx_audit_events_org_id;

ALTER TABLE audit_events DROP COLUMN IF EXISTS org_id;
