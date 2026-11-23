-- Phase 1 审计骨架：audit_events
-- 连接串来自配置 audit.pg.url / 环境变量 DSH__AUDIT__PG__URL，不在本文件写死。
-- 幂等：可重复执行（IF NOT EXISTS）。

CREATE TABLE IF NOT EXISTS audit_events (
  id            BIGSERIAL PRIMARY KEY,
  ts            TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor         TEXT NOT NULL,
  scope         TEXT NOT NULL CHECK (scope IN ('platform', 'assistant', 'user', 'project')),
  action        TEXT NOT NULL,
  resource_type TEXT,
  resource_id   TEXT,
  request_id    TEXT,
  session_id    TEXT,
  status        TEXT NOT NULL,
  latency_ms    INTEGER,
  payload       JSONB
);

CREATE INDEX IF NOT EXISTS idx_audit_events_ts     ON audit_events (ts);
CREATE INDEX IF NOT EXISTS idx_audit_events_actor  ON audit_events (actor);
CREATE INDEX IF NOT EXISTS idx_audit_events_action ON audit_events (action);
