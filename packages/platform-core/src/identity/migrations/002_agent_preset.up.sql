-- B30-I19 · agent ↔ preset 最小绑定增量：agent_identity 增可空 preset_id 列（幂等）。
-- 权威 DDL 同步位：packages/platform-core/src/identity/migrations/schema.ts
--   AGENT_PRESET_BINDING_DDL（本增量）；目标态 AGENT_IDENTITY_DDL 已折叠本增量。
-- 回滚见 002_agent_preset.down.sql。
-- 口径：1 agent : 0..1 preset；不建外键（沿用 identity/org 既有惯例，存在性由仓储 / 控制器校验）；
-- 组织 / 权限 / 多预设绑定语义归 B31，本条不做权限模型。

ALTER TABLE agent_identity
  ADD COLUMN IF NOT EXISTS preset_id TEXT;
