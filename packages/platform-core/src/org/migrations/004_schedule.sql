-- B29-I26 · org 日程表（v2 §4.4 + ticker）：管家「给自己排下次唤醒」就是往这里写一行。
-- 代码侧 SCHEDULE_DDL 常量（../schedule.repository.ts）与本文件逐字一致，测试设防漂移闸门。
-- 刻意不做 cron：B29 最小集只需要「到点触发一次 / 每 N 秒重复」，用 repeat_every_seconds 表达，
-- 不引 cron 解析依赖（离线包里少一个依赖少一个坑）。真需要 cron 表达式时是在这之上再加列，不是改语义。
CREATE TABLE IF NOT EXISTS schedule (
  schedule_id          TEXT PRIMARY KEY,
  org_id               TEXT NOT NULL CHECK (org_id <> ''),
  owner_type           TEXT NOT NULL CHECK (owner_type IN ('agent','user','system')),
  owner_id             TEXT NOT NULL CHECK (owner_id <> ''),
  title                TEXT NOT NULL DEFAULT '',
  payload              JSONB NOT NULL DEFAULT '{}'::jsonb,
  fire_at              TIMESTAMPTZ NOT NULL,
  repeat_every_seconds INTEGER CHECK (repeat_every_seconds IS NULL OR repeat_every_seconds >= 60),
  status               TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending','fired','cancelled')),
  last_fired_at        TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_schedule_fired_at CHECK (status <> 'fired' OR last_fired_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_schedule_due     ON schedule (status, fire_at);
CREATE INDEX IF NOT EXISTS idx_schedule_org     ON schedule (org_id, status);
