-- B30-I19 回滚：撤下 agent_identity.preset_id 列（列不存在时空转，幂等）。
ALTER TABLE agent_identity DROP COLUMN IF EXISTS preset_id;
