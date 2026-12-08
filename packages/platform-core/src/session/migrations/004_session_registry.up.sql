-- B32-I15 会话登记台账增量：末序号 last_seq + 预设版本 preset_version（幂等，只做增量）。
-- 权威 DDL 同步位：packages/platform-core/src/session/migrations/schema.ts
--   SESSION_REGISTRY_DDL（本增量）/ SESSION_BINDING_DDL（目标态，已折叠本增量）。
-- 回滚见 004_session_registry.down.sql。
--
-- 口径：
--   - state 列 001 已存在（五值 CHECK），本条不重建、不改它的 CHECK；
--   - 只做 ADD COLUMN IF NOT EXISTS，不动既有列、不 drop/rename 任何既有列；
--   - last_seq 为会话内存储位置序号（从 0 起，未登记事件为 0）；
--   - preset_version 为绑定预设的版本快照，未绑定预设为 NULL。
ALTER TABLE session_binding
  ADD COLUMN IF NOT EXISTS last_seq        BIGINT      NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  ADD COLUMN IF NOT EXISTS preset_version INTEGER;
