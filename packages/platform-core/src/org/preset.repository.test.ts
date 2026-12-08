import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isUlid } from '@dsh/shared';
import {
  PRESET_ARCHIVE_DDL,
  PRESET_DDL,
  PRESET_REPOSITORY,
  PRESET_STATUSES,
  PresetNameConflictError,
  PresetRepository,
  canArchive,
  canDelete,
  canEdit,
  canPublish,
  isPresetStatus,
  type PgPoolLike,
} from './preset.repository.js';

class FakePool implements PgPoolLike {
  readonly calls: { text: string; params?: unknown[] }[] = [];
  private readonly queue: { rows: Record<string, unknown>[]; error?: unknown }[] = [];

  enqueue(result: { rows: Record<string, unknown>[]; error?: unknown }): this {
    this.queue.push(result);
    return this;
  }

  async query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ text, params });
    const next = this.queue.shift();
    if (next === undefined) return { rows: [] };
    if (next.error !== undefined) throw next.error;
    return { rows: next.rows };
  }

  get lastCall(): { text: string; params?: unknown[] } {
    return this.calls[this.calls.length - 1] as { text: string; params?: unknown[] };
  }
}

function presetRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    preset_id: 'ps_01HXYZ00000000000000000000',
    name: '周末助手',
    org_id: 'org-1',
    version: 1,
    manifest: { systemPrompt: '你是周末助手', model: 'qwen' },
    status: 'draft',
    published_at: null,
    created_at: '2026-12-04T01:00:00Z',
    updated_at: '2026-12-04T01:00:00Z',
    ...overrides,
  };
}

describe('三态与守卫', () => {
  it('status 只认 draft/published/archived；没有五态', () => {
    for (const s of PRESET_STATUSES) expect(isPresetStatus(s)).toBe(true);
    expect(isPresetStatus('retired')).toBe(false);
    expect(isPresetStatus('published ')).toBe(false);
    expect(isPresetStatus(undefined)).toBe(false);
  });

  it('只有 draft 能发布、能改内容；只有 draft 能删除；published/archived 可归档', () => {
    expect(canPublish('draft')).toBe(true);
    expect(canPublish('published')).toBe(false);
    expect(canEdit('draft')).toBe(true);
    expect(canEdit('published')).toBe(false);
    expect(canDelete('draft')).toBe(true);
    expect(canDelete('published')).toBe(false);
    expect(canDelete('archived')).toBe(false);
    expect(canArchive('published')).toBe(true);
    expect(canArchive('archived')).toBe(true);
    expect(canArchive('draft')).toBe(false);
  });

  it('DI token 稳定', () => {
    expect(PRESET_REPOSITORY).toBe('PRESET_REPOSITORY');
  });
});

describe('create', () => {
  it('生成 ps_+ULID、version=1、status=draft、manifest 序列化为 JSON', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [presetRow()] });

    const preset = await repo.create({ name: '周末助手', orgId: 'org-1', manifest: { a: 1 } });

    const call = pool.lastCall;
    expect(call.text).toContain('INSERT INTO preset');
    expect(call.text).toContain("'draft'");
    expect(call.params?.[1]).toBe('周末助手');
    expect(call.params?.[2]).toBe('org-1');
    expect(call.params?.[3]).toBe('{"a":1}');
    const id = String(call.params?.[0]);
    expect(id.startsWith('ps_')).toBe(true);
    expect(isUlid(id.slice(3))).toBe(true);
    expect(preset.status).toBe('draft');
    expect(preset.version).toBe(1);
  });

  it('平台通用预设：orgId 缺省写 null', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [presetRow({ org_id: null })] });
    const preset = await repo.create({ name: '通用助手' });
    expect(pool.lastCall.params?.[2]).toBeNull();
    expect(pool.lastCall.params?.[3]).toBe('{}');
    expect(preset.orgId).toBeNull();
  });

  it('name 为空 → 抛错且不查库；manifest 非对象 → 抛错', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    await expect(repo.create({ name: '   ' })).rejects.toThrow(/name/);
    await expect(repo.create({ name: 'x', manifest: [] as unknown as Record<string, unknown> })).rejects.toThrow(
      /manifest/,
    );
    expect(pool.calls).toHaveLength(0);
  });

  it('唯一索引冲突（23505）→ 归一成 PresetNameConflictError，不把 PG 原文抛给调用方', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [], error: { code: '23505', detail: 'duplicate key value violates unique constraint' } });
    await expect(repo.create({ name: '周末助手', orgId: 'org-1' })).rejects.toBeInstanceOf(
      PresetNameConflictError,
    );
  });

  it('其它 PG 错误原样抛出（不吞）', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [], error: { code: '08006' } });
    await expect(repo.create({ name: 'x' })).rejects.toMatchObject({ code: '08006' });
  });
});

describe('get / listByOrg', () => {
  it('get 命中与未命中', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [presetRow()] });
    expect((await repo.get('ps_1'))?.presetId).toBe('ps_01HXYZ00000000000000000000');
    pool.enqueue({ rows: [] });
    expect(await repo.get('ps_none')).toBeNull();
  });

  it('listByOrg 默认只回 published，且覆盖「本组织 + 平台通用」', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [presetRow({ status: 'published', published_at: '2026-12-04T02:00:00Z', org_id: null })] });

    await repo.listByOrg('org-1');

    const call = pool.lastCall;
    expect(call.text).toContain('(org_id = $1 OR org_id IS NULL)');
    expect(call.text).toContain("AND status = 'published'");
    expect(call.text).toContain('ORDER BY name ASC');
    expect(call.params).toEqual(['org-1']);
  });

  it('includeDraft 时不加状态过滤（运维视图）', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [] });
    await repo.listByOrg('org-1', { includeDraft: true });
    expect(pool.lastCall.text).not.toContain("status = 'published'");
  });

  it('orgId 为空 → 抛错且不查库', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    await expect(repo.listByOrg('')).rejects.toThrow(/orgId/);
    expect(pool.calls).toHaveLength(0);
  });
});

describe('updateManifest：只有 draft 能改', () => {
  it('draft 可改，SQL 带 status 条件卡并发', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [presetRow()] }); // get
    pool.enqueue({ rows: [presetRow({ manifest: { systemPrompt: 'v2' } })] }); // update

    const updated = await repo.updateManifest('ps_1', { systemPrompt: 'v2' });

    const call = pool.lastCall;
    expect(call.text).toContain('UPDATE preset');
    expect(call.text).toContain('WHERE preset_id = $1 AND status = $2');
    expect(call.params?.[1]).toBe('draft');
    expect(updated.manifest).toEqual({ systemPrompt: 'v2' });
  });

  it('已发布 → 拒绝（"改内容请发新版本"），且不发 UPDATE', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [presetRow({ status: 'published', published_at: '2026-12-04T02:00:00Z' })] });

    await expect(repo.updateManifest('ps_1', {})).rejects.toThrow(/已发布/);
    expect(pool.calls).toHaveLength(1); // 只有那次 get
  });

  it('不存在 → 抛错；并发冲突（命中 0 行）→ 抛错', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [] });
    await expect(repo.updateManifest('ps_missing', {})).rejects.toThrow(/不存在/);

    pool.enqueue({ rows: [presetRow()] });
    pool.enqueue({ rows: [] });
    await expect(repo.updateManifest('ps_1', {})).rejects.toThrow(/并发冲突/);
  });
});

describe('publish：draft → published，version+1', () => {
  it('发布后 status=published、version 从 1 变 2、published_at 有值', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [presetRow({ version: 1 })] }); // get
    pool.enqueue({
      rows: [presetRow({ version: 2, status: 'published', published_at: '2026-12-04T03:00:00Z' })],
    });

    const published = await repo.publish('ps_1');

    const call = pool.lastCall;
    expect(call.text).toContain("SET status = 'published'");
    expect(call.text).toContain('version = version + 1');
    expect(call.text).toContain('published_at = now()');
    expect(call.text).toContain("WHERE preset_id = $1 AND status = 'draft'");
    expect(published.status).toBe('published');
    expect(published.version).toBe(2);
    expect(published.publishedAt).toBe('2026-12-04T03:00:00Z');
  });

  it('已 published 再发布 → 拒绝（不静默重复发布）', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [presetRow({ status: 'published', published_at: '2026-12-04T03:00:00Z', version: 2 })] });
    await expect(repo.publish('ps_1')).rejects.toThrow(/不能重复发布/);
    expect(pool.calls).toHaveLength(1);
  });

  it('不存在 → 抛错；并发冲突 → 抛错', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [] });
    await expect(repo.publish('ps_missing')).rejects.toThrow(/不存在/);

    pool.enqueue({ rows: [presetRow()] });
    pool.enqueue({ rows: [] });
    await expect(repo.publish('ps_1')).rejects.toThrow(/并发冲突/);
  });
});

describe('deleteDraft：仅可物理删除草稿', () => {
  it('draft 命中条件 DELETE；published → 仓储层拒绝（不发 DELETE）', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [presetRow()] }); // get draft
    pool.enqueue({ rows: [presetRow()] }); // DELETE RETURNING
    await repo.deleteDraft('ps_1');
    expect(pool.calls).toHaveLength(2);
    expect(pool.lastCall.text).toContain('DELETE FROM preset');
    expect(pool.lastCall.text).toContain("status = 'draft'");

    pool.enqueue({ rows: [presetRow({ status: 'published', published_at: '2026-12-04T03:00:00Z' })] });
    await expect(repo.deleteDraft('ps_1')).rejects.toThrow(/非 draft/);
    expect(pool.calls).toHaveLength(3); // 没有第二次 DELETE
  });

  it('不存在 → 抛错；命中 0 行（并发改写）→ 抛错', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [] });
    await expect(repo.deleteDraft('ps_missing')).rejects.toThrow(/不存在/);

    pool.enqueue({ rows: [presetRow()] });
    pool.enqueue({ rows: [] });
    await expect(repo.deleteDraft('ps_1')).rejects.toThrow(/并发冲突/);
  });
});

describe('archive：published → archived，幂等', () => {
  it('published 更新为 archived；二次调用原样返回（不打 UPDATE）', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [presetRow({ status: 'published', published_at: '2026-12-04T03:00:00Z', version: 2 })] });
    pool.enqueue({
      rows: [presetRow({ status: 'archived', published_at: '2026-12-04T03:00:00Z', version: 2 })],
    });

    const archived = await repo.archive('ps_1');
    expect(pool.calls).toHaveLength(2);
    expect(pool.lastCall.text).toContain("SET status = 'archived'");
    expect(archived.status).toBe('archived');

    pool.enqueue({ rows: [presetRow({ status: 'archived', published_at: '2026-12-04T03:00:00Z', version: 2 })] });
    const again = await repo.archive('ps_1');
    expect(pool.calls).toHaveLength(3); // 只有第二次 get，没有 UPDATE
    expect(again.status).toBe('archived');
  });

  it('draft → 仓储层拒绝；不存在 → 抛错；并发冲突 → 抛错', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);
    pool.enqueue({ rows: [presetRow()] });
    await expect(repo.archive('ps_1')).rejects.toThrow(/draft/);

    pool.enqueue({ rows: [] });
    await expect(repo.archive('ps_missing')).rejects.toThrow(/不存在/);

    pool.enqueue({ rows: [presetRow({ status: 'published', published_at: '2026-12-04T03:00:00Z' })] });
    pool.enqueue({ rows: [] });
    await expect(repo.archive('ps_1')).rejects.toThrow(/并发冲突/);
  });
});

describe('mapRow 严格校验', () => {
  it('非法 status / 非法 version / 非对象 manifest → 抛错', async () => {
    const pool = new FakePool();
    const repo = new PresetRepository(pool);

    pool.enqueue({ rows: [presetRow({ status: 'retired' })] });
    await expect(repo.get('ps_1')).rejects.toThrow(/状态非法/);

    pool.enqueue({ rows: [presetRow({ version: 0 })] });
    await expect(repo.get('ps_1')).rejects.toThrow(/版本非法/);

    pool.enqueue({ rows: [presetRow({ manifest: [] })] });
    await expect(repo.get('ps_1')).rejects.toThrow(/manifest/);
  });
});

describe('DDL 防漂移闸门与结构', () => {
  const normalize = (sql: string): string => sql.replace(/\r\n/g, '\n').trimEnd();

  it('PRESET_DDL 与 002_preset.sql 逐字一致', () => {
    const sql = readFileSync(path.join(__dirname, 'migrations', '002_preset.sql'), 'utf8');
    expect(normalize(PRESET_DDL)).toBe(normalize(sql));
  });

  it('两态 CHECK、published_at 与 status 的一致性约束、org_id 可空、同名唯一（COALESCE）', () => {
    expect(PRESET_DDL).toContain('CREATE TABLE IF NOT EXISTS preset');
    expect(PRESET_DDL).toContain("CHECK (status IN ('draft','published'))");
    expect(PRESET_DDL).toContain('chk_preset_published_at');
    expect(PRESET_DDL).toContain("status = 'published' AND published_at IS NOT NULL");
    expect(PRESET_DDL).toContain('org_id       TEXT,');
    expect(PRESET_DDL).toContain("uq_preset_org_name ON preset ((COALESCE(org_id, '')), name)");
    expect(PRESET_DDL).toContain('idx_preset_org_status');
  });

  it('006 归档迁移：PRESET_ARCHIVE_DDL 与 006_preset_archived.sql 逐字一致', () => {
    const sql = readFileSync(path.join(__dirname, 'migrations', '006_preset_archived.sql'), 'utf8');
    expect(normalize(PRESET_ARCHIVE_DDL)).toBe(normalize(sql));
  });

  it('归档迁移扩展 status 枚举到 archived，并允许 archived 行保留 published_at', () => {
    expect(PRESET_ARCHIVE_DDL).toContain("status IN ('draft','published','archived')");
    expect(PRESET_ARCHIVE_DDL).toContain("status IN ('published','archived') AND published_at IS NOT NULL");
    expect(PRESET_DDL).not.toMatch(/parent_version/);
  });
});
