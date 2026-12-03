-- B29-I42 · butler 唤醒日志（G2 / G3 / G6 的唯一凭据）：管家每被唤起一次记一行。
-- 代码侧 WAKE_LOG_DDL 常量（../wake-log.repository.ts）与本文件逐字一致，测试设防漂移闸门。
-- 刻意不加唯一约束：I45 退避重试会让同一 trigger_event 产生多条记录；防重复唤醒由 I43 串行队列保证。
CREATE TABLE IF NOT EXISTS wake_log (
  wake_id          TEXT PRIMARY KEY,
  org_id           TEXT NOT NULL CHECK (org_id <> ''),
  trigger_event_id TEXT NOT NULL CHECK (trigger_event_id <> ''),
  started_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at         TIMESTAMPTZ,
  session_id       TEXT,
  outcome          TEXT NOT NULL DEFAULT 'running'
                   CHECK (outcome IN ('running','ok','failed','dead'))
);
CREATE INDEX IF NOT EXISTS idx_wake_log_org_started ON wake_log (org_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_wake_log_trigger     ON wake_log (trigger_event_id);
