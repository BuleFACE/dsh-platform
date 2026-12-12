/**
 * 序4 · DP-4 会话归属真相源 DDL（幂等）。
 *
 * 决策口径（DP-4=A）：platform-core 独占写 PG `session_binding`（会话归属唯一真相源）；
 * 单一投影器只读 PG → 写 NATS KV（值带 sourceVersion/projectedAt，CAS 仅允许更大版本覆盖）；
 * 重启走 PG 重建；状态机 creating→active→suspended→terminated/expired。
 * DP-2=A+C：sessionId 规范为不含点号的单 token（生成时校验，DB 层亦有 CHECK 兜底）。
 *
 * 约定（对齐 fourlib/migrations）：本文件 DDL 为权威；同目录 .sql 资源对与 migrate 运行器
 * 在序4「接线批次」随 PG 实跑补齐（见 14 号报告「序4 后续步骤」）。
 * B29 I-01：`session_binding` 增主体三元组（principal_type/principal_id）与执行器/工作区归属
 * （executor_id/home_id），历史行按旧语义回填；目标态 DDL 已折叠该增量，003_*.sql 为版本化副本。
 *
 * 同步约束（改列必须三处同改）：
 *   1) 本文件 SESSION_BINDING_DDL / SESSION_BINDING_PRINCIPAL_DDL；
 *   2) 001_session_binding.up.sql / 003_session_binding_principal.up.sql；
 *   3) 对应 *_DDL_DOWN 与 *.down.sql。
 *   4) org_membership（B35-I01b 起）：ORG_MEMBERSHIP_DDL / ORG_MEMBERSHIP_DDL_DOWN
 *      ↔ 002_org_membership.up.sql / .down.sql，改一处必须同改另一处。
 */

/**
 * 003（B29 I-01）增量：主体三元组 + 执行器/工作区归属。与 003_session_binding_principal.up.sql 逐字一致。
 * 四列皆 NOT NULL DEFAULT，旧代码（I-02 落地前）按老列写入不失败；principal_id 走默认空串时由
 * trg_session_binding_fill_principal 补成 user_id，杜绝对外可见的半填行。
 */
export const SESSION_BINDING_PRINCIPAL_DDL = `
ALTER TABLE session_binding
  ADD COLUMN IF NOT EXISTS principal_type TEXT NOT NULL DEFAULT 'user',
  ADD COLUMN IF NOT EXISTS principal_id   TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS executor_id    TEXT NOT NULL DEFAULT 'local',
  ADD COLUMN IF NOT EXISTS home_id        TEXT NOT NULL DEFAULT 'legacy';

UPDATE session_binding
   SET principal_id = user_id
 WHERE principal_id = '';

CREATE INDEX IF NOT EXISTS idx_session_binding_principal
  ON session_binding (principal_type, principal_id, executor_id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'chk_session_binding_principal_type'
       AND conrelid = 'session_binding'::regclass
  ) THEN
    ALTER TABLE session_binding
      ADD CONSTRAINT chk_session_binding_principal_type
      CHECK (principal_type IN ('user','agent','service','system'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'chk_session_binding_principal_id_nonempty'
       AND conrelid = 'session_binding'::regclass
  ) THEN
    ALTER TABLE session_binding
      ADD CONSTRAINT chk_session_binding_principal_id_nonempty
      CHECK (principal_id <> '');
  END IF;
END $$;

CREATE OR REPLACE FUNCTION session_binding_fill_principal() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.principal_type IS NULL OR NEW.principal_type = '' THEN
    NEW.principal_type := 'user';
  END IF;
  -- 只对 user 主体做「主体标识跟 user_id 走」的兜底；agent/service/system 缺 principal_id
  -- 一律交给 chk_session_binding_principal_id_nonempty 报错，不静默猜值。
  IF (NEW.principal_id IS NULL OR NEW.principal_id = '') AND NEW.principal_type = 'user' THEN
    NEW.principal_id := NEW.user_id;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_session_binding_fill_principal ON session_binding;
CREATE TRIGGER trg_session_binding_fill_principal
  BEFORE INSERT OR UPDATE ON session_binding
  FOR EACH ROW EXECUTE FUNCTION session_binding_fill_principal();
`;

/** 003 回滚：与 003_session_binding_principal.down.sql 逐字一致（表不存在时空转）。 */
export const SESSION_BINDING_PRINCIPAL_DDL_DOWN = `
DO $$
BEGIN
  IF to_regclass('session_binding') IS NULL THEN
    RETURN;
  END IF;
  DROP TRIGGER IF EXISTS trg_session_binding_fill_principal ON session_binding;
  ALTER TABLE session_binding DROP CONSTRAINT IF EXISTS chk_session_binding_principal_type;
  ALTER TABLE session_binding DROP CONSTRAINT IF EXISTS chk_session_binding_principal_id_nonempty;
  ALTER TABLE session_binding
    DROP COLUMN IF EXISTS principal_type,
    DROP COLUMN IF EXISTS principal_id,
    DROP COLUMN IF EXISTS executor_id,
    DROP COLUMN IF EXISTS home_id;
END $$;
DROP INDEX IF EXISTS idx_session_binding_principal;
DROP FUNCTION IF EXISTS session_binding_fill_principal();
`;

/**
 * 004（B32-I15）增量：会话登记台账增列——末序号 `last_seq`、预设版本 `preset_version`。
 * 与 004_session_registry.up.sql 逐字一致。只做增量 `ADD COLUMN IF NOT EXISTS`：
 * 不动既有列、不改既有 DDL、不 drop/rename；`state` 列 001 已有五值 CHECK，本条不重建。
 */
export const SESSION_REGISTRY_DDL = `
ALTER TABLE session_binding
  ADD COLUMN IF NOT EXISTS last_seq       BIGINT      NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  ADD COLUMN IF NOT EXISTS preset_version INTEGER;
`;

/** 004 回滚：与 004_session_registry.down.sql 逐字一致（表不存在时空转）。 */
export const SESSION_REGISTRY_DDL_DOWN = `
DO $$
BEGIN
  IF to_regclass('session_binding') IS NULL THEN
    RETURN;
  END IF;
  ALTER TABLE session_binding
    DROP COLUMN IF EXISTS last_seq,
    DROP COLUMN IF EXISTS preset_version;
END $$;
`;

/** 目标态：001 建表 + 003 增量折叠（concat 保证与增量常量永不漂移）。 */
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
` + SESSION_BINDING_PRINCIPAL_DDL + SESSION_REGISTRY_DDL;

export const SESSION_BINDING_DDL_DOWN = `
DROP INDEX IF EXISTS idx_session_binding_state;
DROP INDEX IF EXISTS idx_session_binding_org_user;
DROP INDEX IF EXISTS idx_session_binding_principal;
DROP TABLE IF EXISTS session_binding;
DROP FUNCTION IF EXISTS session_binding_fill_principal();
`;

/**
 * 002 · 组织成员归属。与 002_org_membership.up.sql 逐字一致（语句级：该文件头注不进常量）。
 * B35-I01b：`org_id` 增跨表引用 org_node(org_id)，约束名 fk_org_membership_org。
 * 外键走 ALTER TABLE + pg_constraint 判重（PG 无 ADD CONSTRAINT IF NOT EXISTS）：既有库上
 * CREATE TABLE IF NOT EXISTS 不补约束，只有 ALTER 才补得上；真机 org_membership 0 行，无回填。
 * 顺序依赖：org_node 由 org/migrations/007_org_node.up.sql 建，须先于本迁移（deploy 20-org → 30-session）。
 */
export const ORG_MEMBERSHIP_DDL = `
CREATE TABLE IF NOT EXISTS org_membership (
  org_id     TEXT NOT NULL CHECK (org_id <> ''),
  user_id    TEXT NOT NULL CHECK (user_id <> ''),
  role       TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_org_membership_user ON org_membership (user_id);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'fk_org_membership_org'
       AND conrelid = 'org_membership'::regclass
  ) THEN
    ALTER TABLE org_membership
      ADD CONSTRAINT fk_org_membership_org
      FOREIGN KEY (org_id) REFERENCES org_node (org_id);
  END IF;
END $$;
`;

/** 002 回滚：与 002_org_membership.down.sql 逐字一致（表不存在时空转）。 */
export const ORG_MEMBERSHIP_DDL_DOWN = `
DROP INDEX IF EXISTS idx_org_membership_user;
DO $$
BEGIN
  IF to_regclass('org_membership') IS NULL THEN
    RETURN;
  END IF;
  ALTER TABLE org_membership DROP CONSTRAINT IF EXISTS fk_org_membership_org;
END $$;
DROP TABLE IF EXISTS org_membership;
`;

/**
 * 迁移清单（版本有序，供运行器按序应用；全部幂等）。
 * 现状：`session/migrate.ts` 仍按 SESSION_BINDING_DDL → ORG_MEMBERSHIP_DDL 显式调用（目标态已含 003 增量），
 * 本数组是「接线批次」把运行器改成遍历清单时的唯一事实源，勿在别处另写顺序。
 */
export const SESSION_MIGRATIONS: ReadonlyArray<{ id: string; up: string; down: string }> = [
  { id: '001_session_binding', up: SESSION_BINDING_DDL, down: SESSION_BINDING_DDL_DOWN },
  { id: '002_org_membership', up: ORG_MEMBERSHIP_DDL, down: ORG_MEMBERSHIP_DDL_DOWN },
  {
    id: '003_session_binding_principal',
    up: SESSION_BINDING_PRINCIPAL_DDL,
    down: SESSION_BINDING_PRINCIPAL_DDL_DOWN,
  },
  { id: '004_session_registry', up: SESSION_REGISTRY_DDL, down: SESSION_REGISTRY_DDL_DOWN },
];
