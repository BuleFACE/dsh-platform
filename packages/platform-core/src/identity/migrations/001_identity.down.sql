-- B29-I09 回滚：按 up 的逆序删三表，表不存在时空转（幂等）。
DROP TABLE IF EXISTS revocation_epoch;
DROP TABLE IF EXISTS agent_credential;
DROP TABLE IF EXISTS agent_identity;
