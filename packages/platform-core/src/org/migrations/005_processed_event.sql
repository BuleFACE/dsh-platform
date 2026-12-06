-- B29-I33 · 消费侧幂等表（v2 §4.1 / R13）：挡住 NATS 重投与「不同 event_id、同一业务事实」。
-- 代码侧 PROCESSED_EVENT_DDL 常量（../dedupe.repository.ts）与本段逐字一致，测试设防漂移闸门。
CREATE TABLE IF NOT EXISTS processed_event (
  consumer         TEXT NOT NULL CHECK (consumer <> ''),
  event_id         TEXT NOT NULL CHECK (event_id <> ''),
  idempotency_key  TEXT,
  status           TEXT NOT NULL DEFAULT 'processing'
                   CHECK (status IN ('processing','done')),
  attempts         INTEGER NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  lease_until      TIMESTAMPTZ NOT NULL,
  processed_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id),
  CONSTRAINT chk_processed_done_at CHECK (status <> 'done' OR processed_at IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_processed_event_key
  ON processed_event (consumer, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_processed_event_done
  ON processed_event (status, processed_at);
