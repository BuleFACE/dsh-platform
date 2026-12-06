import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROCESSED_EVENT_DDL } from '../events/dedupe.repository.js';

const SQL_PATH = path.join(__dirname, '005_processed_event.sql');
const upSql = readFileSync(SQL_PATH, 'utf8');

const normalize = (sql: string): string => sql.replace(/\r\n/g, '\n').trimEnd();

describe('005_processed_event.sql：PROCESSED_EVENT_DDL 防漂移闸门', () => {
  it('SQL 文件与常量逐字一致（仅归一化行尾/末尾空白）', () => {
    expect(normalize(upSql)).toBe(normalize(PROCESSED_EVENT_DDL));
  });

  it('两层去重：主键 (consumer, event_id) + 部分唯一索引 uq_processed_event_key', () => {
    expect(upSql).toContain('PRIMARY KEY (consumer, event_id)');
    expect(upSql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS uq_processed_event_key');
    expect(upSql).toContain(
      'ON processed_event (consumer, idempotency_key) WHERE idempotency_key IS NOT NULL',
    );
  });

  it('查询索引 idx_processed_event_done 建在 (status, processed_at) 上', () => {
    expect(upSql).toContain('CREATE INDEX IF NOT EXISTS idx_processed_event_done');
    expect(upSql).toContain('ON processed_event (status, processed_at)');
  });

  it('三个 DDL 对象都带 IF NOT EXISTS（重复 apply 幂等）', () => {
    const ifNotExists = (upSql.match(/IF NOT EXISTS/g) ?? []).length;
    expect(ifNotExists).toBe(3);
  });
});
