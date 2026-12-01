-- 序4 · DP-4 会话归属真相源（与 migrations/schema.ts 的 SESSION_BINDING_DDL 同步修改）。
-- 回滚见 001_session_binding.down.sql。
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
