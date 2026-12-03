-- 序4 · DP-4 会话归属真相源（与 migrations/schema.ts 的 SESSION_BINDING_DDL 同步修改）。
-- 回滚见 001_session_binding.down.sql。
-- 本文件是「目标态」：003 的主体三元组增量已折叠进下方 ALTER 段（幂等），
-- 使既有 `session/migrate.ts` 的幂等建表路径无需改动即可把老库升到当前形状；
-- 版本化增量与回滚仍以 003_session_binding_principal.{up,down}.sql 为准。
CREATE TABLE IF NOT EXISTS session_binding (
  session_id     TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL CHECK (org_id <> ''),
  user_id        TEXT NOT NULL CHECK (user_id <> ''),
  state          TEXT NOT NULL DEFAULT 'creating'
                 CHECK (state IN ('creating','active','suspended','terminated','expired')),
  source_version BIGINT NOT NULL DEFAULT 1 CHECK (source_version >= 1),
  projected_at   TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_session_id_single_token CHECK (session_id !~ '[[:space:].*>]')
);
CREATE INDEX IF NOT EXISTS idx_session_binding_org_user ON session_binding (org_id, user_id);
CREATE INDEX IF NOT EXISTS idx_session_binding_state    ON session_binding (state);

-- 003 增量折叠：与 003_session_binding_principal.up.sql 逐字一致（幂等，重复执行无副作用）。
ALTER TABLE session_binding
  ADD COLUMN IF NOT EXISTS principal_type TEXT NOT NULL DEFAULT 'user',
  ADD COLUMN IF NOT EXISTS principal_id   TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS executor_id    TEXT NOT NULL DEFAULT 'local',
  ADD COLUMN IF NOT EXISTS home_id        TEXT NOT NULL DEFAULT 'legacy';

-- 只补尚未写入主体的行：重复执行不会覆盖 I-02 之后写入的 agent/service 主体。
UPDATE session_binding
   SET principal_id = user_id
 WHERE principal_id = '';

CREATE INDEX IF NOT EXISTS idx_session_binding_principal
  ON session_binding (principal_type, principal_id, executor_id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'chk_session_binding_principal_type'
       AND conrelid = 'session_binding'::regclass
  ) THEN
    ALTER TABLE session_binding
      ADD CONSTRAINT chk_session_binding_principal_type
      CHECK (principal_type IN ('user','agent','service','system'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'chk_session_binding_principal_id_nonempty'
       AND conrelid = 'session_binding'::regclass
  ) THEN
    ALTER TABLE session_binding
      ADD CONSTRAINT chk_session_binding_principal_id_nonempty
      CHECK (principal_id <> '');
  END IF;
END $$;

CREATE OR REPLACE FUNCTION session_binding_fill_principal() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.principal_type IS NULL OR NEW.principal_type = '' THEN
    NEW.principal_type := 'user';
  END IF;
  -- 只对 user 主体做「主体标识跟 user_id 走」的兜底；agent/service/system 缺 principal_id
  -- 一律交给 chk_session_binding_principal_id_nonempty 报错，不静默猜值。
  IF (NEW.principal_id IS NULL OR NEW.principal_id = '') AND NEW.principal_type = 'user' THEN
    NEW.principal_id := NEW.user_id;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_session_binding_fill_principal ON session_binding;
CREATE TRIGGER trg_session_binding_fill_principal
  BEFORE INSERT OR UPDATE ON session_binding
  FOR EACH ROW EXECUTE FUNCTION session_binding_fill_principal();
