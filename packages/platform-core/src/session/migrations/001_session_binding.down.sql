-- 序4 · session_binding 回滚（对应 001_session_binding.up.sql）。逆序：先索引后表。
DROP INDEX IF EXISTS idx_session_binding_state;
DROP INDEX IF EXISTS idx_session_binding_org_user;
DROP TABLE IF EXISTS session_binding;
