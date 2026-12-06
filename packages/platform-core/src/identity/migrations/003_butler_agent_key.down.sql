-- B30-I45a/I48 回滚：撤下管家业务键索引与列（不存在时空转，幂等）。
DROP INDEX IF EXISTS uq_agent_identity_org_butler;
ALTER TABLE agent_identity DROP COLUMN IF EXISTS agent_kind;