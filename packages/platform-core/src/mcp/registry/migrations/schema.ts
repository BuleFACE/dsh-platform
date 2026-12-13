/**
 * B39-I01 · MCP 连接登记表 DDL（幂等）。
 *
 * 定位：B32-I13 的连接登记是内存实现（重启即丢），本条把落库形态补齐：
 *   `mcp_server { server_id(PK, mcp_+ULID), name(全局唯一), org_id(可空), auth_mode, transport,
 *                 stdio, http, secret_ref, status, created_at, updated_at }`
 *
 * 两列语义（本条新增，**唯一权威在此与 .sql 两处同改**）：
 *   - `org_id`：可空。`NULL` = **平台级**（全体组织可见）；非空 = **组织级**（仅该组织可读）。
 *     语义写进仓储注释与测试，不允许第三方解读成"未归类"。
 *   - `auth_mode ∈ ('secretRef','bearer')`，缺省 `'secretRef'`（兼容 B32-I13 既有「只收引用型密钥」口径）。
 *
 * 同步约束（改列必须两处同改）：
 *   1) 本文件常量 `MCP_SERVER_DDL` / `MCP_SERVER_DDL_DOWN`；
 *   2) `mcp-001.up.sql` / `mcp-001.down.sql`（逐字）。
 * `schema.test.ts` 逐字比对形成防漂移闸门；本文件**不写运行器、不接线**——迁移 runner 接入是
 * `B39-debt-03`，不是本条。
 *
 * 独立目录口径：本迁移落在 `mcp/registry/migrations/`，**不进** `identity/migrations/`，
 * 编号用 `mcp-` 前缀，避免与 B38-I02 的 `005_*` 抢号。
 */

/**
 * mcp-001 up：连接登记表 + 两个索引。与 `mcp-001.up.sql` 逐字一致（含文件头注释）。
 *
 * 约束口径：
 *   - `server_id ~ '^mcp_'`：主键前缀与仓储生成口径一致（`mcp_` + ULID）；
 *   - `org_id IS NULL OR org_id <> ''`：空串不是"平台级"，平台级只认 `NULL`（防止两种"空"混用）；
 *   - `auth_mode` 缺省 `'secretRef'`：存量记录无需回填即合规；
 *   - `status ∈ ('active','disabled')`；
 *   - `ck_mcp_server_transport_config`：`stdio` 与 `streamable-http` 二选一，未用侧必须为 `NULL`，
 *     从库里就挡住「两种传输配置同时存在」的脏行（控制器侧已有同样的二选一校验）。
 */
export const MCP_SERVER_DDL = `-- B39-I01 · MCP 连接登记表（设计 v2.5 §3.6「MCP 连接行」）。
-- 权威 DDL 同步位：packages/platform-core/src/mcp/registry/migrations/schema.ts
--   MCP_SERVER_DDL（本文件与其逐字一致，schema.test.ts 设防漂移闸门）。
-- 独立目录口径：本迁移**不进** identity/migrations/，编号用 \`mcp-\` 前缀，避免与 B38-I02 的 005_* 抢号。
-- 两列语义（B39-I01 新增）：
--   org_id    可空：NULL = 平台级（全体组织可见）；非空 = 组织级（仅该组织可读）。
--   auth_mode 认证方式，缺省 'secretRef'：兼容 B32-I13 既有记录（只收引用型密钥）；'bearer' 为上游 Bearer 令牌。
-- 幂等：建表 / 建索引一律 IF NOT EXISTS。回滚见 mcp-001.down.sql（表不存在时空转，不抛 42P01）。
-- 不建外键（沿用 session / org / identity 迁移惯例：跨表完整性由仓储侧校验）。

CREATE TABLE IF NOT EXISTS mcp_server (
  server_id   TEXT PRIMARY KEY CHECK (server_id ~ '^mcp_'),
  name        TEXT NOT NULL CHECK (name <> ''),
  org_id      TEXT CHECK (org_id IS NULL OR org_id <> ''),
  auth_mode   TEXT NOT NULL DEFAULT 'secretRef'
              CHECK (auth_mode IN ('secretRef','bearer')),
  transport   TEXT NOT NULL CHECK (transport IN ('stdio','streamable-http')),
  stdio       JSONB,
  http        JSONB,
  secret_ref  JSONB,
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_mcp_server_transport_config CHECK (
    (transport = 'stdio' AND stdio IS NOT NULL AND http IS NULL)
    OR (transport = 'streamable-http' AND http IS NOT NULL AND stdio IS NULL)
  )
);
-- 双标识：server_id 稳定（mcp_ + ULID），name 可变且全局唯一（与内存实现「精确、区分大小写」同口径）。
CREATE UNIQUE INDEX IF NOT EXISTS uq_mcp_server_name ON mcp_server (name);
-- 组织级列举：平台级（org_id IS NULL）与组织级同一查询走 (org_id, status)。
CREATE INDEX IF NOT EXISTS idx_mcp_server_org ON mcp_server (org_id, status);
`;

/** mcp-001 down：索引先撤、表后撤；对象不存在时空转（幂等）。与 `mcp-001.down.sql` 逐字一致。 */
export const MCP_SERVER_DDL_DOWN = `-- B39-I01 回滚：撤下 mcp 连接登记表（索引先撤、表后撤；对象不存在时空转，幂等，不抛 42P01）。
-- 无数据迁移：B32-I13 期间连接登记只在内存，库里本无 MCP 连接数据可迁。
DROP INDEX IF EXISTS idx_mcp_server_org;
DROP INDEX IF EXISTS uq_mcp_server_name;
DROP TABLE IF EXISTS mcp_server;
`;

/**
 * 迁移清单（版本有序，全部幂等）。mcp 运行器**尚未**接线：接入归 `B39-debt-03`，
 * 本数组是那份运行的唯一顺序事实源，勿在别处另写顺序；也不改 identity 的 `IDENTITY_MIGRATIONS`。
 */
export const MCP_MIGRATIONS: ReadonlyArray<{ id: string; up: string; down: string }> = [
  { id: 'mcp-001', up: MCP_SERVER_DDL, down: MCP_SERVER_DDL_DOWN },
];
