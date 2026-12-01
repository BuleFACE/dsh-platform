/**
 * 序4 · DP-4 会话归属真相源 DDL（幂等）。
 *
 * 决策口径（DP-4=A）：platform-core 独占写 PG `session_binding`（会话归属唯一真相源）；
 * 单一投影器只读 PG → 写 NATS KV（值带 sourceVersion/projectedAt，CAS 仅允许更大版本覆盖）；
 * 重启走 PG 重建；状态机 creating→active→suspended→terminated/expired。
 * DP-2=A+C：sessionId 规范为不含点号的单 token（生成时校验，DB 层亦有 CHECK 兜底）。
 *
 * 约定（对齐 fourlib/migrations）：本文件 DDL 为权威；同目录 .sql 资源对与 migrate 运行器
 * 在序4「接线批次」随 PG 实跑补齐（见 14 号报告「序4 后续步骤」）。当前为休眠增量，
 * 尚未接入 SessionService.open / C7Authorizer，接入前不改变现有 fail-closed 行为。
 */

export const SESSION_BINDING_DDL = `
CREATE TABLE IF NOT EXISTS session_binding (
  session_id     TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL CHECK (org_id <> ''),
  user_id        TEXT NOT NULL CHECK (user_id <> ''),
  state          TEXT NOT NULL DEFAULT 'creating'
                 CHECK (state IN ('creating','active','suspended','terminated','expired')),
  source_version BIGINT NOT NULL DEFAULT 1 CHECK (source_version >= 1),
  projected_at   TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_session_id_single_token CHECK (session_id !~ '[[:space:].*>]')
);
CREATE INDEX IF NOT EXISTS idx_session_binding_org_user ON session_binding (org_id, user_id);
CREATE INDEX IF NOT EXISTS idx_session_binding_state    ON session_binding (state);
`;

export const SESSION_BINDING_DDL_DOWN = `
DROP INDEX IF EXISTS idx_session_binding_state;
DROP INDEX IF EXISTS idx_session_binding_org_user;
DROP TABLE IF EXISTS session_binding;
`;

export const ORG_MEMBERSHIP_DDL = `
CREATE TABLE IF NOT EXISTS org_membership (
  org_id     TEXT NOT NULL CHECK (org_id <> ''),
  user_id    TEXT NOT NULL CHECK (user_id <> ''),
  role       TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_org_membership_user ON org_membership (user_id);
`;

export const ORG_MEMBERSHIP_DDL_DOWN = `
DROP INDEX IF EXISTS idx_org_membership_user;
DROP TABLE IF EXISTS org_membership;
`;
