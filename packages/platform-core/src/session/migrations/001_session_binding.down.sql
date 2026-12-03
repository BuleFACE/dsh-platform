-- 序4 · session_binding 回滚（对应 001_session_binding.up.sql，含折叠的 003 增量）。逆序：先索引后表，最后函数。
DROP INDEX IF EXISTS idx_session_binding_state;
DROP INDEX IF EXISTS idx_session_binding_org_user;
DROP INDEX IF EXISTS idx_session_binding_principal;
DROP TABLE IF EXISTS session_binding;
DROP FUNCTION IF EXISTS session_binding_fill_principal();
