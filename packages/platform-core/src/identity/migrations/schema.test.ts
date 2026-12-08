import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AGENT_BUTLER_KEY_DDL,
  AGENT_BUTLER_KEY_DDL_DOWN,
  AGENT_CREDENTIAL_DDL,
  AGENT_CREDENTIAL_STATUSES,
  AGENT_IDENTITY_DDL,
  AGENT_IDENTITY_STATUSES,
  AGENT_ID_PREFIX,
  AGENT_PRESET_BINDING_DDL,
  AGENT_PRESET_BINDING_DDL_DOWN,
  AGENT_RETIREMENT_DDL,
  AGENT_RETIREMENT_DDL_DOWN,
  CREDENTIAL_ID_PREFIX,
  IDENTITY_DDL,
  IDENTITY_DDL_DOWN,
  IDENTITY_MIGRATIONS,
  REVOCATION_EPOCH_DDL,
  isAgentCredentialStatus,
  isAgentIdentityStatus,
} from './schema.js';

const normalize = (sql: string): string => sql.replace(/\r\n/g, '\n').trimEnd();
const readSql = (name: string): string => readFileSync(path.join(__dirname, name), 'utf8');

describe('DDL 防漂移闸门（常量 ⇄ .sql 逐字一致）', () => {
  it('IDENTITY_DDL 与 001_identity.up.sql 一致（仅归一化行尾与末尾空白）', () => {
    expect(normalize(IDENTITY_DDL)).toBe(normalize(readSql('001_identity.up.sql')));
  });

  it('IDENTITY_DDL_DOWN 与 001_identity.down.sql 一致', () => {
    expect(normalize(IDENTITY_DDL_DOWN)).toBe(normalize(readSql('001_identity.down.sql')));
  });

  it('三段常量都出现在 IDENTITY_DDL 里（防「常量改了、文件没跟」）', () => {
    for (const part of [AGENT_IDENTITY_DDL, AGENT_CREDENTIAL_DDL, REVOCATION_EPOCH_DDL]) {
      expect(normalize(IDENTITY_DDL)).toContain(normalize(part));
    }
  });

  it('down 逆序删表：revocation_epoch → agent_credential → agent_identity', () => {
    const down = normalize(IDENTITY_DDL_DOWN);
    const a = down.indexOf('DROP TABLE IF EXISTS revocation_epoch');
    const b = down.indexOf('DROP TABLE IF EXISTS agent_credential');
    const c = down.indexOf('DROP TABLE IF EXISTS agent_identity');
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
  });
});

describe('三表结构与约束（v2 §4.1 口径）', () => {
  it('agent_identity：主键 agt 表、组织/责任人非空、三态 CHECK、两个索引', () => {
    expect(AGENT_IDENTITY_DDL).toContain('CREATE TABLE IF NOT EXISTS agent_identity');
    expect(AGENT_IDENTITY_DDL).toContain('agent_id       TEXT PRIMARY KEY');
    expect(AGENT_IDENTITY_DDL).toContain("org_id         TEXT NOT NULL CHECK (org_id <> '')");
    expect(AGENT_IDENTITY_DDL).toContain("display_name   TEXT NOT NULL CHECK (display_name <> '')");
    expect(AGENT_IDENTITY_DDL).toContain("responsible_id TEXT NOT NULL CHECK (responsible_id <> '')");
    expect(AGENT_IDENTITY_DDL).toContain("CHECK (status IN ('active','suspended','retired'))");
    expect(AGENT_IDENTITY_DDL).toContain('idx_agent_identity_org');
    expect(AGENT_IDENTITY_DDL).toContain('idx_agent_identity_responsible');
  });

  it('agent_identity.responsible_id 没有默认值（必须显式给人类责任人）', () => {
    expect(AGENT_IDENTITY_DDL).not.toContain('responsible_id TEXT NOT NULL DEFAULT');
  });

  it('agent_credential：只存 secret_hash、明文列不存在、status 两态、expires_at 可空', () => {
    expect(AGENT_CREDENTIAL_DDL).toContain('CREATE TABLE IF NOT EXISTS agent_credential');
    expect(AGENT_CREDENTIAL_DDL).toContain("secret_hash   TEXT NOT NULL CHECK (secret_hash <> '')");
    expect(AGENT_CREDENTIAL_DDL).toContain("CHECK (status IN ('active','revoked'))");
    expect(AGENT_CREDENTIAL_DDL).toContain('expires_at    TIMESTAMPTZ');
    expect(AGENT_CREDENTIAL_DDL).toContain('idx_agent_credential_agent');
    // 明文口令列一个都不许有：库只留 scrypt 哈希。
    expect(AGENT_CREDENTIAL_DDL).not.toMatch(/\bsecret\s+TEXT/);
    expect(AGENT_CREDENTIAL_DDL).not.toMatch(/\bpassword\b/i);
  });

  it('revocation_epoch：agent_id 主键、epoch 递增且 >=1', () => {
    expect(REVOCATION_EPOCH_DDL).toContain('CREATE TABLE IF NOT EXISTS revocation_epoch');
    expect(REVOCATION_EPOCH_DDL).toContain('agent_id   TEXT PRIMARY KEY');
    expect(REVOCATION_EPOCH_DDL).toContain('epoch      BIGINT NOT NULL DEFAULT 1 CHECK (epoch >= 1)');
  });

  it('三表全幂等：均用 CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS', () => {
    for (const part of [AGENT_IDENTITY_DDL, AGENT_CREDENTIAL_DDL, REVOCATION_EPOCH_DDL]) {
      expect(part).toContain('CREATE TABLE IF NOT EXISTS');
    }
    expect(IDENTITY_DDL).not.toMatch(/CREATE INDEX (?!IF NOT EXISTS)/);
  });
});

describe('取值校验与前缀', () => {
  it('isAgentIdentityStatus 只认三态', () => {
    for (const s of AGENT_IDENTITY_STATUSES) expect(isAgentIdentityStatus(s)).toBe(true);
    expect(isAgentIdentityStatus('deleted')).toBe(false);
    expect(isAgentIdentityStatus(undefined)).toBe(false);
  });

  it('isAgentCredentialStatus 只认两态', () => {
    for (const s of AGENT_CREDENTIAL_STATUSES) expect(isAgentCredentialStatus(s)).toBe(true);
    expect(isAgentCredentialStatus('expired')).toBe(false);
    expect(isAgentCredentialStatus(1)).toBe(false);
  });

  it('id 前缀与仓储口径一致', () => {
    expect(AGENT_ID_PREFIX).toBe('agt_');
    expect(CREDENTIAL_ID_PREFIX).toBe('cred_');
  });
});

describe('迁移清单', () => {
  it('001 目标态 + 002 绑定增量 + 003 管家业务键 + 004 退役时间四条，up/down 均指向常量', () => {
    expect(IDENTITY_MIGRATIONS).toHaveLength(4);
    expect(IDENTITY_MIGRATIONS[0].id).toBe('001_identity');
    expect(IDENTITY_MIGRATIONS[0].up).toBe(IDENTITY_DDL);
    expect(IDENTITY_MIGRATIONS[0].down).toBe(IDENTITY_DDL_DOWN);
    expect(IDENTITY_MIGRATIONS[1].id).toBe('002_agent_preset');
    expect(IDENTITY_MIGRATIONS[1].up).toBe(AGENT_PRESET_BINDING_DDL);
    expect(IDENTITY_MIGRATIONS[1].down).toBe(AGENT_PRESET_BINDING_DDL_DOWN);
    expect(IDENTITY_MIGRATIONS[2].id).toBe('003_butler_agent_key');
    expect(IDENTITY_MIGRATIONS[2].up).toBe(AGENT_BUTLER_KEY_DDL);
    expect(IDENTITY_MIGRATIONS[2].down).toBe(AGENT_BUTLER_KEY_DDL_DOWN);
    expect(IDENTITY_MIGRATIONS[3].id).toBe('004_agent_retired_at');
    expect(IDENTITY_MIGRATIONS[3].up).toBe(AGENT_RETIREMENT_DDL);
    expect(IDENTITY_MIGRATIONS[3].down).toBe(AGENT_RETIREMENT_DDL_DOWN);
  });

  it('002 增量 .sql 与常量逐字一致（仅归一化行尾/末尾空白）', () => {
    expect(normalize(AGENT_PRESET_BINDING_DDL)).toBe(normalize(readSql('002_agent_preset.up.sql')));
    expect(normalize(AGENT_PRESET_BINDING_DDL_DOWN)).toBe(normalize(readSql('002_agent_preset.down.sql')));
  });

  it('003 增量 .sql 与常量逐字一致（仅归一化行尾/末尾空白）', () => {
    expect(normalize(AGENT_BUTLER_KEY_DDL)).toBe(normalize(readSql('003_butler_agent_key.up.sql')));
    expect(normalize(AGENT_BUTLER_KEY_DDL_DOWN)).toBe(normalize(readSql('003_butler_agent_key.down.sql')));
  });

  it('004 增量 .sql 与常量逐字一致（仅归一化行尾/末尾空白）', () => {
    expect(normalize(AGENT_RETIREMENT_DDL)).toBe(normalize(readSql('004_agent_retired_at.up.sql')));
    expect(normalize(AGENT_RETIREMENT_DDL_DOWN)).toBe(normalize(readSql('004_agent_retired_at.down.sql')));
  });
});

describe('003 管家业务键结构（B30-I45a）', () => {
  it('agent_kind 列缺省 member、CHECK 限定 member/butler', () => {
    expect(AGENT_BUTLER_KEY_DDL).toContain("ADD COLUMN IF NOT EXISTS agent_kind TEXT NOT NULL DEFAULT 'member'");
    expect(AGENT_BUTLER_KEY_DDL).toContain("CHECK (agent_kind IN ('member','butler'))");
  });

  it('部分唯一索引：只锁管家单例（member 可多实例，不进唯一键）', () => {
    expect(AGENT_BUTLER_KEY_DDL).toContain('uq_agent_identity_org_butler');
    expect(AGENT_BUTLER_KEY_DDL).toContain('ON agent_identity (org_id)');
    expect(AGENT_BUTLER_KEY_DDL).toContain("WHERE agent_kind = 'butler' AND status <> 'retired'");
    // I48：member 侧不许进唯一键（B30 真机：org 内 10 个 member 撞 (org_id, agent_kind) 全量唯一）
    expect(AGENT_BUTLER_KEY_DDL).not.toContain('ON agent_identity (org_id, agent_kind)');
  });

  it('回滚先撤索引再撤列（列不存在时空转）', () => {
    const down = normalize(AGENT_BUTLER_KEY_DDL_DOWN);
    const idx = down.indexOf('DROP INDEX IF EXISTS uq_agent_identity_org_butler');
    const col = down.indexOf('DROP COLUMN IF EXISTS agent_kind');
    expect(idx).toBeGreaterThan(-1);
    expect(col).toBeGreaterThan(idx);
  });
});
