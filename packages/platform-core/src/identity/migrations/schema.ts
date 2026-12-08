/**
 * 序5 · B29-I09 · identity 三表 DDL（幂等）。
 *
 * 口径（v2 §4.1）：
 *   - `agent_identity`：`{agent_id(agt_+ULID), org_id, display_name, responsible_id(人类 uid，必填), status, created_at}`
 *     —— 每个智能体必须挂一个人类责任人，`responsible_id` 不给默认值、不许空串，防止「无人负责的智能体」被建出来。
 *   - `agent_credential`：`{credential_id, agent_id, secret_hash, status, expires_at, created_at}`
 *     —— 明文 secret 只在创建时返回一次，库里只留 scrypt 哈希（I10 实现，**禁 argon2/bcrypt**：原生模块在 ARM64 离线包里是风险）。
 *   - `revocation_epoch`：`{agent_id, epoch, reason, updated_at}` —— 吊销用递增 epoch，令牌带 epoch，服务端 epoch 更大即失效（I11/I12 读）。
 *
 * 同步约束（改列必须两处同改）：
 *   1) 本文件三段常量 AGENT_IDENTITY_DDL / AGENT_CREDENTIAL_DDL / REVOCATION_EPOCH_DDL；
 *   2) `001_identity.up.sql`（= 三段拼接，逐字）与 `001_identity.down.sql`（= IDENTITY_DDL_DOWN 逐字）。
 * schema.test.ts 逐字比对形成防漂移闸门；本文件不写运行器、不接线（identity 运行器随 I18 模块装配落地）。
 */

/** identity 状态取值：active 可签发令牌；suspended 暂停（令牌校验不放行）；retired 退休（只读留痕）。 */
export const AGENT_IDENTITY_STATUSES = ['active', 'suspended', 'retired'] as const;
export type AgentIdentityStatus = (typeof AGENT_IDENTITY_STATUSES)[number];

/** 凭据状态取值：revoked 为终态。 */
export const AGENT_CREDENTIAL_STATUSES = ['active', 'revoked'] as const;
export type AgentCredentialStatus = (typeof AGENT_CREDENTIAL_STATUSES)[number];

/** id 前缀（与仓储生成口径一致，避免散落魔法串）。 */
export const AGENT_ID_PREFIX = 'agt_';
export const CREDENTIAL_ID_PREFIX = 'cred_';

export function isAgentIdentityStatus(value: unknown): value is AgentIdentityStatus {
  return typeof value === 'string' && (AGENT_IDENTITY_STATUSES as readonly string[]).includes(value);
}

export function isAgentCredentialStatus(value: unknown): value is AgentCredentialStatus {
  return typeof value === 'string' && (AGENT_CREDENTIAL_STATUSES as readonly string[]).includes(value);
}

/** 001 表一：智能体主体。与 001_identity.up.sql 同名段落逐字一致。 */
export const AGENT_IDENTITY_DDL = `CREATE TABLE IF NOT EXISTS agent_identity (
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
`;

/** 001 表二：服务凭据（只存哈希）。 */
export const AGENT_CREDENTIAL_DDL = `CREATE TABLE IF NOT EXISTS agent_credential (
  credential_id TEXT PRIMARY KEY,
  agent_id      TEXT NOT NULL CHECK (agent_id <> ''),
  secret_hash   TEXT NOT NULL CHECK (secret_hash <> ''),
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','revoked')),
  expires_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_agent_credential_agent ON agent_credential (agent_id, status);
`;

/** 001 表三：吊销 epoch（无行 = epoch 1，由读侧兜底，故不给默认行）。 */
export const REVOCATION_EPOCH_DDL = `CREATE TABLE IF NOT EXISTS revocation_epoch (
  agent_id   TEXT PRIMARY KEY,
  epoch      BIGINT NOT NULL DEFAULT 1 CHECK (epoch >= 1),
  reason     TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

/**
 * 002（B30-I19）增量：`agent_identity` 增可空 `preset_id` 列。与 `002_agent_preset.up.sql` 逐字一致；
 * 目标态 `AGENT_IDENTITY_DDL` 已折叠本增量，新部署走 001 建表即带列，存量库由 002 增量补齐。
 */
export const AGENT_PRESET_BINDING_DDL = `-- B30-I19 · agent ↔ preset 最小绑定增量：agent_identity 增可空 preset_id 列（幂等）。
-- 权威 DDL 同步位：packages/platform-core/src/identity/migrations/schema.ts
--   AGENT_PRESET_BINDING_DDL（本增量）；目标态 AGENT_IDENTITY_DDL 已折叠本增量。
-- 回滚见 002_agent_preset.down.sql。
-- 口径：1 agent : 0..1 preset；不建外键（沿用 identity/org 既有惯例，存在性由仓储 / 控制器校验）；
-- 组织 / 权限 / 多预设绑定语义归 B31，本条不做权限模型。

ALTER TABLE agent_identity
  ADD COLUMN IF NOT EXISTS preset_id TEXT;
`;

/** 002 回滚：撤下 `preset_id` 列。与 `002_agent_preset.down.sql` 逐字一致（列不存在时空转）。 */
export const AGENT_PRESET_BINDING_DDL_DOWN = `-- B30-I19 回滚：撤下 agent_identity.preset_id 列（列不存在时空转，幂等）。
ALTER TABLE agent_identity DROP COLUMN IF EXISTS preset_id;
`;

/**
 * 003（B30-I45a/I48）增量：`agent_identity` 增 `agent_kind` 列 + 管家部分唯一索引（只锁 butler 单例，member 可多实例）。与 `003_butler_agent_key.up.sql`
 * 逐字一致；同组织内一种 kind 只许一条非 retired agent，并发 ensure 撞 23505 后重读既有行。
 */
export const AGENT_BUTLER_KEY_DDL = `-- B30-I45a/I48 · agent ↔ butler 业务键增量：agent_identity 增 agent_kind 列 + 管家部分唯一索引（幂等）。
-- 权威 DDL 同步位：packages/platform-core/src/identity/migrations/schema.ts
--   AGENT_BUTLER_KEY_DDL（本增量）。
-- 口径：agent_kind 缺省 'member'（组织内成员 agent 不唯一，可多条）；管家 agent 写 'butler'，
-- **同一组织内只许一条非 retired 管家**，并发两路 ensure 由部分唯一索引兜底（撞 23505 后重读既有行）。
-- 索引只覆盖 agent_kind='butler'：member 侧无唯一约束（B30 真机实证：org 内多名 member agent 属正常形态，
-- 早期的 (org_id, agent_kind) 组合唯一键在既有数据上直接建不起来）。retired 终态不占唯一键，便于退役后重建。

ALTER TABLE agent_identity
  ADD COLUMN IF NOT EXISTS agent_kind TEXT NOT NULL DEFAULT 'member'
  CHECK (agent_kind IN ('member','butler'));

CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_identity_org_butler
  ON agent_identity (org_id)
  WHERE agent_kind = 'butler' AND status <> 'retired';`;

/** 003 回滚：撤下管家业务键索引与列。与 `003_butler_agent_key.down.sql` 逐字一致（不存在时空转）。 */
export const AGENT_BUTLER_KEY_DDL_DOWN = `-- B30-I45a/I48 回滚：撤下管家业务键索引与列（不存在时空转，幂等）。
DROP INDEX IF EXISTS uq_agent_identity_org_butler;
ALTER TABLE agent_identity DROP COLUMN IF EXISTS agent_kind;`;

/**
 * 004（B32-I10a）增量：`agent_identity` 增可空 `retired_at` 列（软删除时间戳）。与
 * `004_agent_retired_at.up.sql` 逐字一致；进入 retired 时由仓储写 `now()`，其余状态保持 `NULL`。
 */
export const AGENT_RETIREMENT_DDL = `-- B32-I10a · 软删除时间戳增量：agent_identity 增可空 retired_at 列（幂等）。
-- 权威 DDL 同步位：packages/platform-core/src/identity/migrations/schema.ts
--   AGENT_RETIREMENT_DDL（本增量）。回滚见 004_agent_retired_at.down.sql。
-- 口径：进入 retired 时由仓储写 now()；非 retired 行 retired_at 保持 NULL。

ALTER TABLE agent_identity
  ADD COLUMN IF NOT EXISTS retired_at TIMESTAMPTZ;
`;

/** 004 回滚：撤下 `retired_at` 列（列不存在时空转，幂等）。 */
export const AGENT_RETIREMENT_DDL_DOWN = `-- B32-I10a 回滚：撤下 agent_identity.retired_at 列（列不存在时空转，幂等）。
ALTER TABLE agent_identity DROP COLUMN IF EXISTS retired_at;
`;

/** 001 文件头（注释块，随 up.sql 一起入库，便于直读文件的人看到口径）。 */
const IDENTITY_HEADER = `-- B29-I09 · identity 三表 DDL（v2 §4.1）：agent_identity / agent_credential / revocation_epoch。
-- 代码侧常量（../schema.ts）与本文件逐字一致，schema.test.ts 设防漂移闸门。
-- 沿用 session/org 既有迁移惯例：不建外键，跨表完整性由 identity 仓储（I10）在同一事务内保证。
`;

/** 目标态 up = 文件头 + 三段常量（段间一个空行），测试与 .sql 逐字比对。 */
export const IDENTITY_DDL =
  IDENTITY_HEADER + AGENT_IDENTITY_DDL + '\n' + AGENT_CREDENTIAL_DDL + '\n' + REVOCATION_EPOCH_DDL;

/** down：逆序删表，表不存在时空转。与 001_identity.down.sql 逐字一致。 */
export const IDENTITY_DDL_DOWN = `-- B29-I09 回滚：按 up 的逆序删三表，表不存在时空转（幂等）。
DROP TABLE IF EXISTS revocation_epoch;
DROP TABLE IF EXISTS agent_credential;
DROP TABLE IF EXISTS agent_identity;
`;

/**
 * 迁移清单（版本有序，全部幂等）。identity 运行器随 I18 模块装配接线，
 * 本数组是那份运行的唯一顺序事实源，勿在别处另写顺序。
 */
export const IDENTITY_MIGRATIONS: ReadonlyArray<{ id: string; up: string; down: string }> = [
  { id: '001_identity', up: IDENTITY_DDL, down: IDENTITY_DDL_DOWN },
  { id: '002_agent_preset', up: AGENT_PRESET_BINDING_DDL, down: AGENT_PRESET_BINDING_DDL_DOWN },
  { id: '003_butler_agent_key', up: AGENT_BUTLER_KEY_DDL, down: AGENT_BUTLER_KEY_DDL_DOWN },
  { id: '004_agent_retired_at', up: AGENT_RETIREMENT_DDL, down: AGENT_RETIREMENT_DDL_DOWN },
];
