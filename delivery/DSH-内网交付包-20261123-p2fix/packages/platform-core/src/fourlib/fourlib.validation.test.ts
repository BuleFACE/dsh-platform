import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryFourLibProvider } from './memory-provider.js';
import { FourLibValidationError } from './fourlib.types.js';
import { FOURLIB_RESOURCES_DDL, FOURLIB_RESOURCES_DDL_DOWN } from './migrations/schema.js';

function stripCommentsAndWs(sql: string): string {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .replace(/\s+/g, '');
}

describe('fourlib 边界：空 scope / 非法资源类型 / 身份约束', () => {
  it.each([
    ['空 scope', { scope: '', resourceType: 'memory', key: 'k' }],
    ['非法 scope', { scope: 'admin', resourceType: 'memory', key: 'k' }],
    ['非法资源类型', { scope: 'user', resourceType: 'document', scopeId: 'u1', key: 'k' }],
    ['空 key', { scope: 'user', resourceType: 'memory', scopeId: 'u1', key: '  ' }],
    ['platform 携带 scopeId', { scope: 'platform', resourceType: 'param', scopeId: 'x', key: 'k' }],
    ['user 缺 scopeId', { scope: 'user', resourceType: 'memory', key: 'k' }],
    ['project 空 scopeId', { scope: 'project', resourceType: 'rule', scopeId: '  ', key: 'k' }],
  ])('%s → FourLibValidationError', async (_label, input) => {
    const provider = new MemoryFourLibProvider();
    await expect(provider.upsert(input as never)).rejects.toBeInstanceOf(FourLibValidationError);
  });

  it('list 选择器非法 scope 同样被拒', async () => {
    const provider = new MemoryFourLibProvider();
    await expect(
      provider.list({ resourceType: 'memory', scope: 'ghost' as never, scopeId: null }),
    ).rejects.toBeInstanceOf(FourLibValidationError);
  });
});

describe('fourlib 迁移 SQL 与内嵌 DDL 对齐', () => {
  const upSql = readFileSync(path.join(__dirname, 'migrations', '001_fourlib_resources.up.sql'), 'utf8');
  const downSql = readFileSync(path.join(__dirname, 'migrations', '001_fourlib_resources.down.sql'), 'utf8');

  it('up：表名、四类资源、四作用域、唯一约束、scope_id 约束、索引齐全', () => {
    expect(upSql).toContain('CREATE TABLE IF NOT EXISTS fourlib_resources');
    expect(upSql).toContain("IN ('memory', 'knowledge', 'rule', 'param')");
    expect(upSql).toContain("IN ('platform', 'assistant', 'user', 'project')");
    expect(upSql).toContain('uq_fourlib_resource UNIQUE (resource_type, scope, scope_id, key)');
    expect(upSql).toContain('chk_fourlib_scope_id');
    expect(upSql).toContain('idx_fourlib_lookup');
    expect(upSql).toContain('idx_fourlib_key');
  });

  it('up 内嵌 DDL 与 .sql 正文一致（去注释/空白后）', () => {
    expect(stripCommentsAndWs(FOURLIB_RESOURCES_DDL)).toBe(stripCommentsAndWs(upSql));
  });

  it('down：先删索引再删表，内嵌 DDL 与 .sql 一致', () => {
    expect(downSql).toContain('DROP INDEX IF EXISTS idx_fourlib_key');
    expect(downSql).toContain('DROP INDEX IF EXISTS idx_fourlib_lookup');
    expect(downSql).toContain('DROP TABLE IF EXISTS fourlib_resources');
    expect(stripCommentsAndWs(FOURLIB_RESOURCES_DDL_DOWN)).toBe(stripCommentsAndWs(downSql));
  });
});
