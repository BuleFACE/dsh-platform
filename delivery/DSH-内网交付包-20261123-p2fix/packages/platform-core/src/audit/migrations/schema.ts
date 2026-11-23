/**
 * audit_events 建表 DDL（与同目录 001_audit_events.sql 保持一致）。
 * 脚本内嵌一份字符串，避免编译产物丢失 .sql 资源文件；两份内容必须同步修改。
 */
export const AUDIT_EVENTS_DDL = `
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
`;
