import { describe, expect, it } from 'vitest';
import {
  ORG_CONFIG_REPOSITORY,
  ORG_MEMBER_ROLES,
  OrgConfigRepository,
  isOrgMemberRole,
  type PgPoolLike,
} from './org-config.repository.js';

class FakePool implements PgPoolLike {
  readonly calls: { text: string; params?: unknown[] }[] = [];
  private readonly queue: { rows: Record<string, unknown>[] }[] = [];

  enqueue(result: { rows: Record<string, unknown>[] }): this {
    this.queue.push(result);
    return this;
  }

  async query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ text, params });
    const next = this.queue.shift();
    if (next === undefined) return { rows: [] };
    return next;
  }

  get lastCall(): { text: string; params?: unknown[] } {
    return this.calls[this.calls.length - 1];
  }
}

function orgRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    org_id: 'org-1',
    name: '信息技术部',
    parent_org_id: null,
    responsibilities: '平台运维',
    members: [
      { uid: 'u-1', role: 'owner' },
      { uid: 'u-2', role: 'member' },
    ],
    subscriptions: ['task.assigned'],
    schedules: ['sch_1'],
    created_at: '2026-12-04T01:00:00Z',
    updated_at: '2026-12-04T01:00:00Z',
    ...overrides,
  };
}

describe('角色枚举与 DI token', () => {
  it('与 org_membership 的 owner/admin/member 同一套', () => {
    expect(ORG_MEMBER_ROLES).toEqual(['owner', 'admin', 'member']);
    for (const role of ORG_MEMBER_ROLES) expect(isOrgMemberRole(role)).toBe(true);
    expect(isOrgMemberRole('Owner')).toBe(false);
    expect(isOrgMemberRole('')).toBe(false);
  });

  it('token 稳定', () => {
    expect(ORG_CONFIG_REPOSITORY).toBe('ORG_CONFIG_REPOSITORY');
  });
});

describe('get', () => {
  it('未命中 null；命中映射 members/subscriptions/schedules', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new OrgConfigRepository(pool);
    expect(await repo.get('org-x')).toBeNull();

    pool.enqueue({ rows: [orgRow()] });
    const cfg = await repo.get('org-1');
    expect(cfg).toMatchObject({
      orgId: 'org-1',
      parentOrgId: null,
      members: [
        { uid: 'u-1', role: 'owner' },
        { uid: 'u-2', role: 'member' },
      ],
      subscriptions: ['task.assigned'],
    });
  });

  it('DB 返回的 members 不是数组 / 角色非法 / uid 空 → 抛错（不吞脏数据）', async () => {
    const repo = new OrgConfigRepository(new FakePool().enqueue({ rows: [orgRow({ members: {} })] }));
    await expect(repo.get('org-1')).rejects.toThrow(/不是数组/);

    const repo2 = new OrgConfigRepository(
      new FakePool().enqueue({ rows: [orgRow({ members: [{ uid: 'u-1', role: 'boss' }] })] }),
    );
    await expect(repo2.get('org-1')).rejects.toThrow(/role 非法/);

    const repo3 = new OrgConfigRepository(
      new FakePool().enqueue({ rows: [orgRow({ members: [{ uid: '', role: 'member' }] })] }),
    );
    await expect(repo3.get('org-1')).rejects.toThrow(/uid 不能为空/);
  });

  it('空 orgId 不查库', async () => {
    const pool = new FakePool();
    const repo = new OrgConfigRepository(pool);
    await expect(repo.get('')).rejects.toThrow(/orgId/);
    expect(pool.calls).toHaveLength(0);
  });
});

describe('upsert（全量写）', () => {
  it('无 parent 时不查环、直接 INSERT … ON CONFLICT；members 走 $5::jsonb', async () => {
    const pool = new FakePool().enqueue({ rows: [orgRow()] });
    const repo = new OrgConfigRepository(pool);
    const cfg = await repo.upsert({
      orgId: 'org-1',
      name: '信息技术部',
      members: [{ uid: 'u-1', role: 'owner' }],
      subscriptions: ['task.assigned'],
    });
    expect(cfg.orgId).toBe('org-1');
    expect(pool.calls).toHaveLength(1);
    const call = pool.lastCall;
    expect(call.text).toContain('ON CONFLICT (org_id) DO UPDATE');
    expect(call.text).toContain('VALUES ($1, $2, $3, $4, $5::jsonb, $6::text[], $7::text[], now())');
    expect(call.params?.[0]).toBe('org-1');
    expect(call.params?.[2]).toBeNull();
    expect(call.params?.[4]).toBe('[{"uid":"u-1","role":"owner"}]');
    expect(call.params?.[5]).toEqual(['task.assigned']);
  });

  it('mock 里 rows 为空也按插入处理？不——空行即 DB 异常，抛错', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new OrgConfigRepository(pool);
    await expect(repo.upsert({ orgId: 'org-1', name: 'x' })).rejects.toThrow(/查询返回空行/);
  });

  it('带 parent 时先跑环检测（递归 CTE），命中即抛环错误且不发写', async () => {
    const pool = new FakePool().enqueue({ rows: [{ hit: 1 }] }); // wouldCreateCycle 命中
    const repo = new OrgConfigRepository(pool);
    await expect(repo.upsert({ orgId: 'org-a', name: 'x', parentOrgId: 'org-b' })).rejects.toThrow(/会形成环/);
    expect(pool.calls).toHaveLength(1);
    expect(pool.lastCall.text).toContain('WITH RECURSIVE up');
  });

  it('带 parent 但不成环：环检测空结果 → 继续写', async () => {
    const pool = new FakePool()
      .enqueue({ rows: [] }) // 环检测：无命中
      .enqueue({ rows: [orgRow({ parent_org_id: 'org-b' })] });
    const repo = new OrgConfigRepository(pool);
    const cfg = await repo.upsert({ orgId: 'org-a', name: 'x', parentOrgId: 'org-b' });
    expect(cfg.parentOrgId).toBe('org-b');
    expect(pool.calls).toHaveLength(2);
  });

  it('parent 指向自己 → 触库前抛错', async () => {
    const pool = new FakePool();
    const repo = new OrgConfigRepository(pool);
    await expect(repo.upsert({ orgId: 'org-a', name: 'x', parentOrgId: 'org-a' })).rejects.toThrow(
      /不能指向自己/,
    );
    expect(pool.calls).toHaveLength(0);
  });

  it.each([
    ['orgId 空', { orgId: '', name: 'x' }, /orgId/],
    ['name 空', { orgId: 'org-1', name: '' }, /name/],
    [
      'members 里 uid 重复',
      { orgId: 'org-1', name: 'x', members: [{ uid: 'u-1', role: 'owner' }, { uid: 'u-1', role: 'member' }] },
      /uid 重复/,
    ],
    ['members 元素不是对象', { orgId: 'org-1', name: 'x', members: ['u-1'] }, /必须是对象/],
    ['subscriptions 含空串', { orgId: 'org-1', name: 'x', subscriptions: [''] }, /空值/],
    ['schedules 含非字符串', { orgId: 'org-1', name: 'x', schedules: [1] }, /空值/],
  ])('%s → 触库前抛错', async (_label, input, pattern) => {
    const pool = new FakePool();
    const repo = new OrgConfigRepository(pool);
    await expect(
      repo.upsert(input as Parameters<OrgConfigRepository['upsert']>[0]),
    ).rejects.toThrow(pattern as RegExp);
    expect(pool.calls).toHaveLength(0);
  });

  it('subscriptions/schedules 去重（保留首次出现顺序）', async () => {
    const pool = new FakePool().enqueue({ rows: [orgRow()] });
    const repo = new OrgConfigRepository(pool);
    await repo.upsert({
      orgId: 'org-1',
      name: 'x',
      subscriptions: ['a', 'b', 'a'],
      schedules: ['sch_1', 'sch_1'],
    });
    expect(pool.lastCall.params?.[5]).toEqual(['a', 'b']);
    expect(pool.lastCall.params?.[6]).toEqual(['sch_1']);
  });
});

describe('update（局部写）', () => {
  it('只把传了的字段拼进 SET，值一律走占位符', async () => {
    const pool = new FakePool().enqueue({ rows: [orgRow({ name: '新名字' })] });
    const repo = new OrgConfigRepository(pool);
    const cfg = await repo.update('org-1', { name: '新名字' });
    const call = pool.lastCall;
    expect(call.text).toContain('SET name = $2');
    expect(call.text).toContain('updated_at = now()');
    expect(call.text).not.toContain('members =');
    expect(call.params).toEqual(['org-1', '新名字']);
    expect(cfg.name).toBe('新名字');
  });

  it('members / subscriptions / schedules 分别带 ::jsonb / ::text[] 强转', async () => {
    const pool = new FakePool()
      .enqueue({ rows: [orgRow()] })
      .enqueue({ rows: [orgRow()] })
      .enqueue({ rows: [orgRow()] });
    const repo = new OrgConfigRepository(pool);
    await repo.update('org-1', { members: [{ uid: 'u-9', role: 'admin' }] });
    expect(pool.lastCall.text).toContain('members = $2::jsonb');
    await repo.update('org-1', { subscriptions: ['x'] });
    expect(pool.lastCall.text).toContain('subscriptions = $2::text[]');
    await repo.update('org-1', { schedules: ['sch_9'] });
    expect(pool.lastCall.text).toContain('schedules = $2::text[]');
  });

  it('parentOrgId: null 表示「挂到根」（与「没传」不同）', async () => {
    const pool = new FakePool().enqueue({ rows: [orgRow({ parent_org_id: null })] });
    const repo = new OrgConfigRepository(pool);
    await repo.update('org-1', { parentOrgId: null });
    expect(pool.lastCall.text).toContain('parent_org_id = $2');
    expect(pool.lastCall.params).toEqual(['org-1', null]);
  });

  it('改 parent 时先做环检测；成环则拒绝', async () => {
    const pool = new FakePool().enqueue({ rows: [{ hit: 1 }] });
    const repo = new OrgConfigRepository(pool);
    await expect(repo.update('org-a', { parentOrgId: 'org-b' })).rejects.toThrow(/会形成环/);
  });

  it('空 patch / 行不存在 / 字段非法都抛错', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new OrgConfigRepository(pool);
    await expect(repo.update('org-1', {})).rejects.toThrow(/没有任何字段/);
    await expect(repo.update('org-1', { name: 'x' })).rejects.toThrow(/org 不存在/);
    expect(pool.calls).toHaveLength(1);

    const pool2 = new FakePool();
    const repo2 = new OrgConfigRepository(pool2);
    await expect(repo2.update('org-1', { name: '' })).rejects.toThrow(/name 不能为空/);
    expect(pool2.calls).toHaveLength(0);
  });
});

describe('listChildren / list', () => {
  it('listChildren 按 parent 索引查，limit 占位符', async () => {
    const pool = new FakePool().enqueue({ rows: [orgRow({ parent_org_id: 'org-0' })] });
    const repo = new OrgConfigRepository(pool);
    const kids = await repo.listChildren('org-0', { limit: 10 });
    expect(kids).toHaveLength(1);
    expect(pool.lastCall.text).toContain('WHERE parent_org_id = $1');
    expect(pool.lastCall.params).toEqual(['org-0', 10]);
  });

  it('list 默认 limit 500；非法 limit 不查库', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new OrgConfigRepository(pool);
    await repo.list();
    expect(pool.lastCall.params).toEqual([500]);
    await expect(repo.list({ limit: 0 })).rejects.toThrow(/limit 非法/);
    expect(pool.calls).toHaveLength(1);
  });
});

describe('findByMemberUid（I14 的 uid → org 反查）', () => {
  it('用 members @> jsonb 包含查询（走 GIN jsonb_path_ops）', async () => {
    const pool = new FakePool().enqueue({ rows: [orgRow()] });
    const repo = new OrgConfigRepository(pool);
    const orgs = await repo.findByMemberUid('u-2');
    expect(orgs.map((o) => o.orgId)).toEqual(['org-1']);
    expect(pool.lastCall.text).toContain('WHERE members @> $1::jsonb');
    expect(pool.lastCall.params).toEqual(['[{"uid":"u-2"}]', 50]);
  });

  it('一个 uid 属于多个组织时全部返回（顺序稳定）', async () => {
    const pool = new FakePool().enqueue({
      rows: [orgRow({ org_id: 'org-a' }), orgRow({ org_id: 'org-b' })],
    });
    const repo = new OrgConfigRepository(pool);
    const orgs = await repo.findByMemberUid('u-1');
    expect(orgs.map((o) => o.orgId)).toEqual(['org-a', 'org-b']);
    expect(pool.lastCall.text).toContain('ORDER BY org_id');
  });

  it('空 uid 不查库', async () => {
    const pool = new FakePool();
    const repo = new OrgConfigRepository(pool);
    await expect(repo.findByMemberUid('')).rejects.toThrow(/uid/);
    expect(pool.calls).toHaveLength(0);
  });
});

describe('wouldCreateCycle', () => {
  it('自己挂自己直接 true，不查库', async () => {
    const pool = new FakePool();
    const repo = new OrgConfigRepository(pool);
    expect(await repo.wouldCreateCycle('org-a', 'org-a')).toBe(true);
    expect(pool.calls).toHaveLength(0);
  });

  it('递归 CTE 带深度上限（库里已有环时不会打转）', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new OrgConfigRepository(pool);
    expect(await repo.wouldCreateCycle('org-a', 'org-b')).toBe(false);
    const text = pool.lastCall.text;
    expect(text).toContain('WITH RECURSIVE up');
    expect(text).toContain('WHERE up.depth < $3');
    expect(pool.lastCall.params).toEqual(['org-b', 'org-a', 64]);
  });
});

describe('I-timefix：时间列毫秒不丢', () => {
  it('updated_at / created_at 是 Date 时保留毫秒（If-Match 靠它区分同秒两次写）', async () => {
    const pool = new FakePool().enqueue({
      rows: [
        orgRow({
          created_at: new Date('2026-12-04T07:26:42.033Z'),
          updated_at: new Date('2026-12-04T07:26:42.369Z'),
        }),
      ],
    });
    const repo = new OrgConfigRepository(pool);
    const config = await repo.get('org-a');
    expect(config?.createdAt).toBe('2026-12-04T07:26:42.033Z');
    expect(config?.updatedAt).toBe('2026-12-04T07:26:42.369Z');
    expect(JSON.stringify(config)).not.toContain('GMT');
  });

  it('同一秒内两次写的 updatedAt 不再撞成同一个值', async () => {
    const a = new FakePool().enqueue({ rows: [orgRow({ updated_at: new Date('2026-12-04T07:26:42.120Z') })] });
    const b = new FakePool().enqueue({ rows: [orgRow({ updated_at: new Date('2026-12-04T07:26:42.880Z') })] });
    const first = await new OrgConfigRepository(a).get('org-a');
    const second = await new OrgConfigRepository(b).get('org-a');
    expect(first?.updatedAt).not.toBe(second?.updatedAt);
  });
});
