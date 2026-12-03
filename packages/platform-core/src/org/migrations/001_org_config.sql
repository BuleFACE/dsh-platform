-- B29-I19 · org 组织配置（v2 §3.4）：合成器口径 = preset(当前版本) + org_config(该组织) → {systemPrompt, model, mcp[]}
-- 字段严格对齐 v2 §3.4：{org_id, name, parent_org_id, responsibilities, members[], subscriptions[], schedules[]}
-- 数组只承载「引用与枚举」，不承载结构体：
--   members[]       = [{uid, role}]，I14 用它做 uid → org 反查（门户侧 JWT 只给 uid）
--   subscriptions[] = 事件类型字符串（如 'task.assigned'），给订阅侧过滤用
--   schedules[]     = schedule.schedule_id 列表（004_schedule.sql），指向本组织管家的默认排程
-- 结构体的强校验（uid 非空、role 枚举、事件类型合法）归 I20 仓储，DDL 只保证「这三列是数组」。
CREATE TABLE IF NOT EXISTS org_config (
  org_id           TEXT PRIMARY KEY CHECK (org_id <> ''),
  name             TEXT NOT NULL CHECK (name <> ''),
  parent_org_id    TEXT,
  responsibilities TEXT NOT NULL DEFAULT '',
  members          JSONB NOT NULL DEFAULT '[]'::jsonb,
  subscriptions    TEXT[] NOT NULL DEFAULT '{}'::text[],
  schedules        TEXT[] NOT NULL DEFAULT '{}'::text[],
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT chk_org_config_parent_not_self
    CHECK (parent_org_id IS NULL OR parent_org_id <> org_id),
  CONSTRAINT chk_org_config_members_array
    CHECK (jsonb_typeof(members) = 'array')
);

CREATE INDEX IF NOT EXISTS idx_org_config_parent  ON org_config (parent_org_id);
CREATE INDEX IF NOT EXISTS idx_org_config_members ON org_config USING GIN (members jsonb_path_ops);
