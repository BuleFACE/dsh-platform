-- B30-I45a/I48 · agent ↔ butler 业务键增量：agent_identity 增 agent_kind 列 + 管家部分唯一索引（幂等）。
-- 权威 DDL 同步位：packages/platform-core/src/identity/migrations/schema.ts
--   AGENT_BUTLER_KEY_DDL（本增量）。
-- 口径：agent_kind 缺省 'member'（组织内成员 agent 不唯一，可多条）；管家 agent 写 'butler'，
-- **同一组织内只许一条非 retired 管家**，并发两路 ensure 由部分唯一索引兜底（撞 23505 后重读既有行）。
-- 索引只覆盖 agent_kind='butler'：member 侧无唯一约束（B30 真机实证：org 内多名 member agent 属正常形态，
-- 早期的 (org_id, agent_kind) 组合唯一键在既有数据上直接建不起来）。retired 终态不占唯一键，便于退役后重建。

ALTER TABLE agent_identity
  ADD COLUMN IF NOT EXISTS agent_kind TEXT NOT NULL DEFAULT 'member'
  CHECK (agent_kind IN ('member','butler'));

CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_identity_org_butler
  ON agent_identity (org_id)
  WHERE agent_kind = 'butler' AND status <> 'retired';