-- B35-I01 · org_node 组织实体表（R1-01 租户/组织模型）：跨租户默认拒绝的锚点是这里的 org_id。
-- 表结构范式对齐 identity/migrations/001_identity.up.sql:5-20：PK + CHECK 非空 + created_at；
-- 沿用 session/org 既有惯例不建外键，跨表完整性（org_membership.org_id / project.org_id 的引用）
-- 由 I01b / I03 的迁移与仓储各自保证，本迁移只管 org_node 自身。
-- 代码侧常量 ORG_NODE_DDL（../org-node.repository.ts）与本文件逐字一致，测试设防漂移闸门。
-- 幂等：全部 IF NOT EXISTS，空库与既有库上重复执行都安全；本迁移不做任何回填（真机 org_membership 实测 0 行）。
CREATE TABLE IF NOT EXISTS org_node (
  org_id        TEXT PRIMARY KEY CHECK (org_id <> ''),
  display_name  TEXT NOT NULL CHECK (display_name <> ''),
  parent_org_id TEXT,
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','suspended','archived')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT chk_org_node_parent_not_self
    CHECK (parent_org_id IS NULL OR parent_org_id <> org_id)
);
CREATE INDEX IF NOT EXISTS idx_org_node_parent ON org_node (parent_org_id);
CREATE INDEX IF NOT EXISTS idx_org_node_status ON org_node (status, created_at);
