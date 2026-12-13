import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MCP_AUTH_MODES } from '../mcp-registry.repository.js';
import { MCP_MIGRATIONS, MCP_SERVER_DDL, MCP_SERVER_DDL_DOWN } from './schema.js';

const normalize = (sql: string): string => sql.replace(/\r\n/g, '\n').trimEnd();
const readSql = (name: string): string => readFileSync(path.join(__dirname, name), 'utf8');

describe('DDL 防漂移闸门（常量 ⇄ .sql 逐字一致）', () => {
  it('MCP_SERVER_DDL 与 mcp-001.up.sql 一致（仅归一化行尾与末尾空白）', () => {
    expect(normalize(MCP_SERVER_DDL)).toBe(normalize(readSql('mcp-001.up.sql')));
  });

  it('MCP_SERVER_DDL_DOWN 与 mcp-001.down.sql 一致', () => {
    expect(normalize(MCP_SERVER_DDL_DOWN)).toBe(normalize(readSql('mcp-001.down.sql')));
  });
});

describe('mcp_server 表结构与约束（B39-I01 口径）', () => {
  it('建表幂等，主键为 mcp_ 前缀的 server_id', () => {
    expect(MCP_SERVER_DDL).toContain('CREATE TABLE IF NOT EXISTS mcp_server');
    expect(MCP_SERVER_DDL).toContain("CHECK (server_id ~ '^mcp_')");
    expect(MCP_SERVER_DDL).toContain('name        TEXT NOT NULL CHECK (name <> \'\')');
  });

  it('org_id 可空 = 平台级；空串被 CHECK 拒（平台级只认 NULL，防两种「空」混用）', () => {
    expect(MCP_SERVER_DDL).toContain("org_id      TEXT CHECK (org_id IS NULL OR org_id <> '')");
    // 不许写成 NOT NULL：平台级连接没有组织归属。
    expect(MCP_SERVER_DDL).not.toMatch(/org_id\s+TEXT\s+NOT NULL/);
    // 语义注释必须写进 SQL（直读文件的人看得到「空=平台级」）。
    expect(MCP_SERVER_DDL).toContain('NULL = 平台级');
    expect(MCP_SERVER_DDL).toContain('非空 = 组织级');
  });

  it('auth_mode 缺省 secretRef，取值与仓储常量 MCP_AUTH_MODES 同集', () => {
    expect(MCP_SERVER_DDL).toContain("auth_mode   TEXT NOT NULL DEFAULT 'secretRef'");
    expect(MCP_AUTH_MODES).toEqual(['secretRef', 'bearer']);
    expect(MCP_SERVER_DDL).toContain(`CHECK (auth_mode IN ('${MCP_AUTH_MODES.join("','")}'))`);
  });

  it('transport 二选一：stdio / streamable-http，且未用侧必须为 NULL', () => {
    expect(MCP_SERVER_DDL).toContain("CHECK (transport IN ('stdio','streamable-http'))");
    expect(MCP_SERVER_DDL).toContain('ck_mcp_server_transport_config');
    expect(MCP_SERVER_DDL).toContain("transport = 'stdio' AND stdio IS NOT NULL AND http IS NULL");
    expect(MCP_SERVER_DDL).toContain("transport = 'streamable-http' AND http IS NOT NULL AND stdio IS NULL");
  });

  it('status 两态；密钥只存引用（secret_ref 一列，无明文密钥列）', () => {
    expect(MCP_SERVER_DDL).toContain("CHECK (status IN ('active','disabled'))");
    expect(MCP_SERVER_DDL).toContain('secret_ref  JSONB');
    expect(MCP_SERVER_DDL).not.toMatch(/\bsecret\s+TEXT/);
    expect(MCP_SERVER_DDL).not.toMatch(/\bpassword\b/i);
    expect(MCP_SERVER_DDL).not.toMatch(/\btoken\s+TEXT/i);
  });

  it('双标识索引：name 全局唯一 + (org_id, status) 组织级列举', () => {
    expect(MCP_SERVER_DDL).toContain('CREATE UNIQUE INDEX IF NOT EXISTS uq_mcp_server_name ON mcp_server (name)');
    expect(MCP_SERVER_DDL).toContain('CREATE INDEX IF NOT EXISTS idx_mcp_server_org ON mcp_server (org_id, status)');
  });

  it('全幂等：没有裸 CREATE TABLE / CREATE INDEX', () => {
    expect(MCP_SERVER_DDL).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)/);
    expect(MCP_SERVER_DDL).not.toMatch(/CREATE (?:UNIQUE )?INDEX (?!IF NOT EXISTS)/);
  });
});

describe('mcp-001.down 回滚', () => {
  it('先撤两个索引、再撤表（对象不存在时空转，不抛 42P01）', () => {
    const down = normalize(MCP_SERVER_DDL_DOWN);
    const org = down.indexOf('DROP INDEX IF EXISTS idx_mcp_server_org');
    const name = down.indexOf('DROP INDEX IF EXISTS uq_mcp_server_name');
    const table = down.indexOf('DROP TABLE IF EXISTS mcp_server');
    expect(org).toBeGreaterThan(-1);
    expect(name).toBeGreaterThan(org);
    expect(table).toBeGreaterThan(name);
  });

  it('回滚全部带 IF EXISTS（up→down→up 幂等的前提）', () => {
    const down = normalize(MCP_SERVER_DDL_DOWN);
    expect(down).not.toMatch(/DROP (?:TABLE|INDEX) (?!IF EXISTS)/);
  });
});

describe('迁移清单', () => {
  it('mcp-001 一条，up/down 均指向常量（运行器尚未接线，接入归 B39-debt-03）', () => {
    expect(MCP_MIGRATIONS).toHaveLength(1);
    expect(MCP_MIGRATIONS[0]?.id).toBe('mcp-001');
    expect(MCP_MIGRATIONS[0]?.up).toBe(MCP_SERVER_DDL);
    expect(MCP_MIGRATIONS[0]?.down).toBe(MCP_SERVER_DDL_DOWN);
  });

  it('编号以 mcp- 为前缀（不与 identity 的 001~005 抢号）', () => {
    for (const migration of MCP_MIGRATIONS) expect(migration.id.startsWith('mcp-')).toBe(true);
  });
});
