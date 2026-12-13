-- B39-I01 · MCP 连接登记表（设计 v2.5 §3.6「MCP 连接行」）。
-- 权威 DDL 同步位：packages/platform-core/src/mcp/registry/migrations/schema.ts
--   MCP_SERVER_DDL（本文件与其逐字一致，schema.test.ts 设防漂移闸门）。
-- 独立目录口径：本迁移**不进** identity/migrations/，编号用 `mcp-` 前缀，避免与 B38-I02 的 005_* 抢号。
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
