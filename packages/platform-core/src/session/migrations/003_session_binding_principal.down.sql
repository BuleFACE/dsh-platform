-- 回滚 003：卸触发器/函数，删索引与四列，回到 001+002 的原状（幂等；表不存在则整体空转）。
-- 与 migrations/schema.ts 的 SESSION_BINDING_PRINCIPAL_DDL_DOWN 同步修改。
DO $$
BEGIN
  IF to_regclass('session_binding') IS NULL THEN
    RETURN;
  END IF;
  DROP TRIGGER IF EXISTS trg_session_binding_fill_principal ON session_binding;
  ALTER TABLE session_binding DROP CONSTRAINT IF EXISTS chk_session_binding_principal_type;
  ALTER TABLE session_binding DROP CONSTRAINT IF EXISTS chk_session_binding_principal_id_nonempty;
  ALTER TABLE session_binding
    DROP COLUMN IF EXISTS principal_type,
    DROP COLUMN IF EXISTS principal_id,
    DROP COLUMN IF EXISTS executor_id,
    DROP COLUMN IF EXISTS home_id;
END $$;
DROP INDEX IF EXISTS idx_session_binding_principal;
DROP FUNCTION IF EXISTS session_binding_fill_principal();
