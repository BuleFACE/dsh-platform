-- B29-I09 · identity 三表 DDL（v2 §4.1）：agent_identity / agent_credential / revocation_epoch。
-- 代码侧常量（../schema.ts）与本文件逐字一致，schema.test.ts 设防漂移闸门。
-- 沿用 session/org 既有迁移惯例：不建外键，跨表完整性由 identity 仓储（I10）在同一事务内保证。
CREATE TABLE IF NOT EXISTS agent_identity (
  agent_id       TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL CHECK (org_id <> ''),
  display_name   TEXT NOT NULL CHECK (display_name <> ''),
  responsible_id TEXT NOT NULL CHECK (responsible_id <> ''),
  preset_id      TEXT,
  status         TEXT NOT NULL DEFAULT 'active'
                 CHECK (status IN ('active','suspended','retired')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_agent_identity_org         ON agent_identity (org_id, status);
CREATE INDEX IF NOT EXISTS idx_agent_identity_responsible ON agent_identity (responsible_id);

CREATE TABLE IF NOT EXISTS agent_credential (
  credential_id TEXT PRIMARY KEY,
  agent_id      TEXT NOT NULL CHECK (agent_id <> ''),
  secret_hash   TEXT NOT NULL CHECK (secret_hash <> ''),
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','revoked')),
  expires_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_agent_credential_agent ON agent_credential (agent_id, status);

CREATE TABLE IF NOT EXISTS revocation_epoch (
  agent_id   TEXT PRIMARY KEY,
  epoch      BIGINT NOT NULL DEFAULT 1 CHECK (epoch >= 1),
  reason     TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
