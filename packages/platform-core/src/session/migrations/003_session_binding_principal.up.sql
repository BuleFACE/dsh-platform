-- 序4 · DP-4 会话归属「主体三元组 + 执行器/工作区」增量（B29 I-01，幂等）。
-- 权威 DDL 同步位：packages/platform-core/src/session/migrations/schema.ts
--   SESSION_BINDING_PRINCIPAL_DDL（本增量）/ SESSION_BINDING_DDL（目标态，已折叠本增量）。
-- 回滚见 003_session_binding_principal.down.sql。
--
-- 口径（docs/aaas/09-01-R1 §5.6 session_binding）：
--   principal_type ∈ user|agent|service|system；principal_id 为主体标识；
--   executor_id ∈ local|pc:<device_id>|pod:<pod_uid>；home_id 为工作区卷/目录标识。
-- 历史行（只有 user_id）回填：principal_type='user'、principal_id=user_id、
--   executor_id='local'、home_id='legacy'（哨兵值，表示老行未绑定工作区）。
-- I-02 落地前旧代码仍按老列写入：四列皆 NOT NULL DEFAULT，principal_id 走默认空串时
-- 由 trg_session_binding_fill_principal 补成 user_id，老路径 INSERT 不失败也不产生半填行。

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
