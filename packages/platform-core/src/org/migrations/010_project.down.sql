-- B35-I03 回滚：先撤 project_member，再撤 project —— 顺序不能反，否则 fk_project_member_project 挡着。
-- 只 drop 本迁移自己建的两张表（索引随表一起掉）；表不存在时空转，幂等可重复执行。
DROP TABLE IF EXISTS project_member;
DROP TABLE IF EXISTS project;
