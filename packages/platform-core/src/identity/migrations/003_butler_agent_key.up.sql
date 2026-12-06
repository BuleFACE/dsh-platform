-- B30-I45a · agent ↔ butler 业务键增量：agent_identity 增 agent_kind 列 + 管家部分唯一索引（幂等）。
-- 权威 DDL 同步位：packages/platform-core/src/identity/migrations/schema.ts
--   AGENT_BUTLER_KEY_DDL（本增量）。
-- 口径：agent_kind 缺省 'member'；管家 agent 写 'butler'；同一组织内一种 kind 只许一条非 retired agent，
-- 并发两路 ensure 由部分唯一索引兜底（撞 23505 后重读既有行）。retired 终态不占唯一键，便于退役后重建。

ALTER TABLE agent_identity
  ADD COLUMN IF NOT EXISTS agent_kind TEXT NOT NULL DEFAULT 'member'
  CHECK (agent_kind IN ('member','butler'));

CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_identity_org_kind
  ON agent_identity (org_id, agent_kind)
  WHERE status <> 'retired';
