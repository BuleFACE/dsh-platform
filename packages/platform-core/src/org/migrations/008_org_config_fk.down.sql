-- B35-I09 回滚：只撤外键 fk_org_config_org_node，把 org_config 还原成 001 定义的独立主键表。
--
-- 边界（硬约束）：**不删 org_node 的行**。那些是本迁移从 org_config 回填出来的组织实体数据，
--   也是 I01 之后各条 issue 的正常写入位置；删掉即丢实体数据、且会让 org_membership / project
--   的 org_id 引用落空。回滚只解除约束关系，不动数据。
-- 也不动 org_config 的列与索引：本迁移没改它的表结构，撤掉外键即回到 001 原状（001 本身不改）。
--
-- 幂等：约束不存在时空转；org_config 表不存在（001 未 apply / 已被更早的 down 撤掉）时整体空转，
--   对齐 003_session_binding_principal.down.sql:3-16 的 to_regclass 守卫写法。
DO $$
BEGIN
  IF to_regclass('org_config') IS NULL THEN
    RETURN;
  END IF;
  ALTER TABLE org_config DROP CONSTRAINT IF EXISTS fk_org_config_org_node;
END $$;
