import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { WAKE_LOG_REASON_DDL } from '../wake-log.repository.js';

const SQL_PATH = path.join(__dirname, '002_wake_log_reason.sql');
const upSql = readFileSync(SQL_PATH, 'utf8');

const normalize = (sql: string): string => sql.replace(/\r\n/g, '\n').trimEnd();

describe('002_wake_log_reason.sql：WAKE_LOG_REASON_DDL 防漂移闸门', () => {
  it('SQL 文件与常量逐字一致（仅归一化行尾/末尾空白）', () => {
    expect(normalize(upSql)).toBe(normalize(WAKE_LOG_REASON_DDL));
  });

  it('三列均以幂等 ALTER 补齐：reason / agent_id / preset_id TEXT', () => {
    expect(upSql).toContain('ALTER TABLE wake_log ADD COLUMN IF NOT EXISTS reason TEXT;');
    expect(upSql).toContain('ALTER TABLE wake_log ADD COLUMN IF NOT EXISTS agent_id TEXT;');
    expect(upSql).toContain('ALTER TABLE wake_log ADD COLUMN IF NOT EXISTS preset_id TEXT;');
  });

  it('三条 ALTER 全部带 IF NOT EXISTS（重复 apply 幂等，不重建表）', () => {
    const alterCount = (upSql.match(/ALTER TABLE wake_log ADD COLUMN IF NOT EXISTS/g) ?? []).length;
    expect(alterCount).toBe(3);
  });
});
