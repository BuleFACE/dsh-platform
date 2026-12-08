-- 回滚 004：删 last_seq / preset_version 两列，回到 003 原状（幂等；表不存在则整体空转）。
-- 与 migrations/schema.ts 的 SESSION_REGISTRY_DDL_DOWN 同步修改。
DO $$
BEGIN
  IF to_regclass('session_binding') IS NULL THEN
    RETURN;
  END IF;
  ALTER TABLE session_binding
    DROP COLUMN IF EXISTS last_seq,
    DROP COLUMN IF EXISTS preset_version;
END $$;
