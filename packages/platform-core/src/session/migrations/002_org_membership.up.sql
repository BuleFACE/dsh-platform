-- 序4 · DP-4 组织成员归属（与 migrations/schema.ts 的 ORG_MEMBERSHIP_DDL 同步修改）。
-- 回滚见 002_org_membership.down.sql。
CREATE TABLE IF NOT EXISTS org_membership (
  org_id     TEXT NOT NULL CHECK (org_id <> ''),
  user_id    TEXT NOT NULL CHECK (user_id <> ''),
  role       TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_org_membership_user ON org_membership (user_id);
