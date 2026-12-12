-- B35-I03 · project / project_member（R1-03 项目与成员：项目级 RBAC 的授权真相源）。
-- 范式对齐 org/migrations/007_org_node.up.sql + session/migrations/002_org_membership.up.sql：
-- TEXT 主键 + CHECK 非空 + created_at；外键走 pg_constraint 判重的 ALTER（PG 没有 ADD CONSTRAINT IF NOT EXISTS）。
-- 执行顺序依赖 org_node 已建（deploy 侧 org 先于 session；同目录内 007 先于本条）。
-- 本迁移只建自己这两张表，不碰 org_config / org_node / org_membership / task 等既有表，也不做任何回填。
-- 代码侧常量 PROJECT_DDL（../project.repository.ts）与本文件逐字一致，测试设防漂移闸门。
CREATE TABLE IF NOT EXISTS project (
  project_id     TEXT PRIMARY KEY CHECK (project_id <> ''),
  org_id         TEXT NOT NULL CHECK (org_id <> ''),
  name           TEXT NOT NULL CHECK (name <> '' AND char_length(name) <= 128),
  description    TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  owner_user_id  TEXT NOT NULL CHECK (owner_user_id <> ''),
  status         TEXT NOT NULL DEFAULT 'active'
                 CHECK (status IN ('active','archived')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  archived_at    TIMESTAMPTZ,
  archive_reason TEXT,

  -- 归档态与 archived_at 同进同出：只改 status 不改时间（或反之）的一律写不进去。
  CONSTRAINT chk_project_archived_at
    CHECK ((status = 'archived') = (archived_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_project_org_status ON project (org_id, status);
CREATE INDEX IF NOT EXISTS idx_project_owner      ON project (owner_user_id);
-- 同一 owner 名下，活跃项目不重名（归档项目不占名字，历史重名留给审计查询）。
CREATE UNIQUE INDEX IF NOT EXISTS uq_project_owner_active_name
  ON project (owner_user_id, name) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS project_member (
  project_id TEXT NOT NULL CHECK (project_id <> ''),
  user_id    TEXT NOT NULL CHECK (user_id <> ''),
  role       TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','member')),
  joined_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  added_by   TEXT NOT NULL CHECK (added_by <> ''),

  PRIMARY KEY (project_id, user_id)
);
-- owner 每个项目至多一个：靠部分唯一索引兜住，应用层"先查再写"挡不住并发。
CREATE UNIQUE INDEX IF NOT EXISTS uq_project_member_single_owner
  ON project_member (project_id) WHERE role = 'owner';
CREATE INDEX IF NOT EXISTS idx_project_member_user ON project_member (user_id);

-- 外键幂等（对齐 002_org_membership 的写法）：表已存在的库上 CREATE TABLE IF NOT EXISTS 不会补约束，
-- 必须按 pg_constraint 存在性判重后 ALTER TABLE 显式补；重复执行安全。
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'fk_project_org_node'
       AND conrelid = 'project'::regclass
  ) THEN
    ALTER TABLE project
      ADD CONSTRAINT fk_project_org_node
      FOREIGN KEY (org_id) REFERENCES org_node (org_id) ON DELETE RESTRICT;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'fk_project_member_project'
       AND conrelid = 'project_member'::regclass
  ) THEN
    ALTER TABLE project_member
      ADD CONSTRAINT fk_project_member_project
      FOREIGN KEY (project_id) REFERENCES project (project_id) ON DELETE RESTRICT;
  END IF;
END $$;
