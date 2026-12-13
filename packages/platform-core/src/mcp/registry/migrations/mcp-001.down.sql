-- B39-I01 回滚：撤下 mcp 连接登记表（索引先撤、表后撤；对象不存在时空转，幂等，不抛 42P01）。
-- 无数据迁移：B32-I13 期间连接登记只在内存，库里本无 MCP 连接数据可迁。
DROP INDEX IF EXISTS idx_mcp_server_org;
DROP INDEX IF EXISTS uq_mcp_server_name;
DROP TABLE IF EXISTS mcp_server;
