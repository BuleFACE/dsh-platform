-- 序4 · DP-4 组织成员归属（与 migrations/schema.ts 的 ORG_MEMBERSHIP_DDL 同步修改）。
-- 回滚见 002_org_membership.down.sql。
-- B35-I01b：org_id 补跨表引用 org_node(org_id)（约束 fk_org_membership_org），与 org_node 表
-- （org/migrations/007_org_node.up.sql）对齐。执行顺序依赖 deploy 侧 20-org 先于 30-session，
-- 即本迁移执行时 org_node 已建（session/migrate.ts 单独跑需先应用 org 迁移）。
-- 真机 org_membership 实测 0 行：加约束无脏数据风险，本迁移不做任何回填。
CREATE TABLE IF NOT EXISTS org_membership (
  org_id     TEXT NOT NULL CHECK (org_id <> ''),
  user_id    TEXT NOT NULL CHECK (user_id <> ''),
  role       TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_org_membership_user ON org_membership (user_id);
-- 外键幂等：PG 无 ADD CONSTRAINT IF NOT EXISTS，按 pg_constraint 存在性判重（对齐 003 的写法）。
-- 且表已存在的库（真机）上 CREATE TABLE IF NOT EXISTS 不会补约束，必须走 ALTER TABLE 显式补。
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'fk_org_membership_org'
       AND conrelid = 'org_membership'::regclass
  ) THEN
    ALTER TABLE org_membership
      ADD CONSTRAINT fk_org_membership_org
      FOREIGN KEY (org_id) REFERENCES org_node (org_id);
  END IF;
END $$;
