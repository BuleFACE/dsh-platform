import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SQL_PATH = path.join(__dirname, '001_org_config.sql');
const raw = readFileSync(SQL_PATH, 'utf8');
const sql = raw.replace(/\r\n/g, '\n');

describe('001_org_config.sql：v2 §3.4 的七字段一个都不能少', () => {
  it('字段口径逐项在（org_id/name/parent_org_id/responsibilities/members/subscriptions/schedules）', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS org_config');
    expect(sql).toMatch(/\borg_id\s+TEXT PRIMARY KEY/);
    expect(sql).toMatch(/\bname\s+TEXT NOT NULL CHECK \(name <> ''\)/);
    expect(sql).toMatch(/\bparent_org_id\s+TEXT\b/);
    expect(sql).toMatch(/\bresponsibilities\s+TEXT NOT NULL DEFAULT ''/);
    expect(sql).toMatch(/\bmembers\s+JSONB NOT NULL DEFAULT '\[\]'::jsonb/);
    expect(sql).toMatch(/\bsubscriptions\s+TEXT\[\] NOT NULL DEFAULT '\{\}'::text\[\]/);
    expect(sql).toMatch(/\bschedules\s+TEXT\[\] NOT NULL DEFAULT '\{\}'::text\[\]/);
  });

  it('时间戳两列都在，且都带默认值（仓储不用手写 now()）', () => {
    expect(sql).toMatch(/\bcreated_at\s+TIMESTAMPTZ NOT NULL DEFAULT now\(\)/);
    expect(sql).toMatch(/\bupdated_at\s+TIMESTAMPTZ NOT NULL DEFAULT now\(\)/);
  });

  it('不加 B29 没要的列：状态/软删/版本/可见性一律不进这张表', () => {
    for (const bad of ['archived', 'deleted_at', 'enabled', 'version', 'visibility', 'status ']) {
      expect(sql.includes(bad)).toBe(false);
    }
  });
});

describe('约束与索引', () => {
  it('members 必须真的是 JSON 数组（防写成单个对象）', () => {
    expect(sql).toContain("CHECK (jsonb_typeof(members) = 'array')");
  });

  it('parent 不许指向自己（一级环在库里就拦掉）', () => {
    expect(sql).toContain('CHECK (parent_org_id IS NULL OR parent_org_id <> org_id)');
  });

  it('刻意不加 parent 自引用外键：门户侧组织是外部权威源，配置同步允许「子先到、父后到」', () => {
    expect(sql).not.toMatch(/REFERENCES\s+org_config/i);
    expect(sql).not.toMatch(/FOREIGN KEY/i);
  });

  it('两个索引：parent 树查询 + members 的 uid 反查（I14 的消费点）', () => {
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS idx_org_config_parent');
    expect(sql).toContain('ON org_config (parent_org_id)');
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS idx_org_config_members');
    expect(sql).toContain('USING GIN (members jsonb_path_ops)');
  });

  it('三个对象都带 IF NOT EXISTS（重复 apply 幂等，回执里的冒烟要跑两次）', () => {
    const ifNotExists = (sql.match(/IF NOT EXISTS/g) ?? []).length;
    expect(ifNotExists).toBe(3);
  });
});

describe('DDL 硬约束：不许有 mysql 方言 / 多语句分号陷阱', () => {
  it('不出现 AUTO_INCREMENT / ENGINE= / 反引号', () => {
    expect(sql).not.toMatch(/AUTO_INCREMENT|ENGINE\s*=|`/);
  });

  it('每条语句以分号结束，且最后一条也有', () => {
    const statements = sql
      .split('\n')
      .filter((line) => line.trim().length > 0 && !line.trim().startsWith('--'))
      .join('\n');
    expect(statements.trimEnd().endsWith(';')).toBe(true);
  });
});
