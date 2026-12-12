-- B35-I09 · org_config 降为 org_node 的 1:1 配置表（回填 + 外键，幂等）。
--
-- 背景：`001_org_config.sql` 的 org_config 与 `007_org_node.up.sql` 的 org_node 都拿 org_id 当主键，
--   同一"组织"因此有两份权威（name / parent_org_id 两处都存），属三重冗余。
-- 裁定：org_node 是组织实体主表，org_config 只承载该组织的合成器/成员/排程配置，
--   靠外键挂到 org_node 上。两边都是 `org_id TEXT PRIMARY KEY`，故关系天然是 1:1。
--
-- 顺序是硬约束：**先回填、后加外键**。真机实测 org_config 1 行（org-a）、org_node 0 行（I01 之前不建实体），
--   若直接加外键，org-a 是孤儿行、ALTER 会立刻失败。所以必须先把 org_config 的行补成 org_node 行。
--
-- 回填取值（issue #382 §8 自决边界）：display_name 取 org_config.name；status 取 'active'。
--   安全性：org_config 自带 `CHECK (name <> '')` 与 `CHECK (org_id <> '')`，回填不会撞
--   org_node 的 `CHECK (display_name <> '')` / `CHECK (org_id <> '')`；parent_org_id 刻意不搬，
--   两条迁移对 parent 的口径各自独立（007 未建自引用外键，见其文件头注）。
-- 幂等：回填走 ON CONFLICT DO NOTHING（已存在的 org_node 行不被覆盖，尤其不把
--   I01 之后写入的 status / display_name 打回原值）；外键加前先查 pg_constraint，
--   重复执行只空转。语句切分安全：DO $$ ... $$ 是单条语句（对齐 003_session_binding_principal.up.sql:28-48）。
--
-- 外键极性：org_config 是子表、org_node 是父表，默认 NO ACTION —— 故意的：不允许出现
--   "配置在、实体没了"的孤儿配置；删组织必须先删配置。子表侧 org_config.org_id 已是主键，
--   自带唯一索引，无需为外键另建索引。
--
-- 回滚见 `008_org_config_fk.down.sql`（只删外键，不删 org_node 行）。

-- 1) 回填：把 org_config 里已有的组织补成 org_node 实体行。
INSERT INTO org_node (org_id, display_name, status)
SELECT c.org_id, c.name, 'active'
  FROM org_config c
ON CONFLICT (org_id) DO NOTHING;

-- 2) 加外键：org_config.org_id → org_node(org_id)。加之前判存在，重复执行幂等。
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'fk_org_config_org_node'
       AND conrelid = 'org_config'::regclass
  ) THEN
    ALTER TABLE org_config
      ADD CONSTRAINT fk_org_config_org_node
      FOREIGN KEY (org_id) REFERENCES org_node (org_id);
  END IF;
END $$;
