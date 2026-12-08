-- B32-I10a 回滚：撤下 agent_identity.retired_at 列（列不存在时空转，幂等）。
ALTER TABLE agent_identity DROP COLUMN IF EXISTS retired_at;
