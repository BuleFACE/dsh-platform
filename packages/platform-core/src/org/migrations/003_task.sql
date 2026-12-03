-- B29-I24 · org 任务表（v2 §4.4）：三态 created → in_progress → done，只顺向；due_at 可空。
-- 代码侧 TASK_DDL 常量（../task.repository.ts）与本文件逐字一致，测试设防漂移闸门。
CREATE TABLE IF NOT EXISTS task (
  task_id       TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL CHECK (org_id <> ''),
  title         TEXT NOT NULL CHECK (title <> ''),
  goal          TEXT NOT NULL DEFAULT '',
  acceptance    TEXT NOT NULL DEFAULT '',
  assignee_type TEXT NOT NULL CHECK (assignee_type IN ('human','agent')),
  assignee_id   TEXT NOT NULL CHECK (assignee_id <> ''),
  status        TEXT NOT NULL DEFAULT 'created'
                CHECK (status IN ('created','in_progress','done')),
  due_at        TIMESTAMPTZ,
  created_by    TEXT NOT NULL CHECK (created_by <> ''),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_task_org_status ON task (org_id, status);
CREATE INDEX IF NOT EXISTS idx_task_due_at       ON task (due_at);
