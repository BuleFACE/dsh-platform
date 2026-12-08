-- B32-I10a · 软删除时间戳增量：agent_identity 增可空 retired_at 列（幂等）。
-- 权威 DDL 同步位：packages/platform-core/src/identity/migrations/schema.ts
--   AGENT_RETIREMENT_DDL（本增量）。回滚见 004_agent_retired_at.down.sql。
-- 口径：进入 retired 时由仓储写 now()；非 retired 行 retired_at 保持 NULL。

ALTER TABLE agent_identity
  ADD COLUMN IF NOT EXISTS retired_at TIMESTAMPTZ;
