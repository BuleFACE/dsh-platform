-- B35-I01 回滚：撤下 org_node（索引随表一起掉；表不存在时空转，幂等可重复执行）。
-- 只 drop 本迁移自己建的表：不触碰 org_config / org_membership / project 等既有或他条 issue 的表。
DROP TABLE IF EXISTS org_node;
