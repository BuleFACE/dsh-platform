import { describe, it, expect } from 'vitest';
import {
  SESSION_STATES,
  canTransition,
  isSessionState,
  validateSessionId,
  SessionBindingRepository,
  type PgPoolLike,
  type SessionState,
} from './session-binding.js';
import {
  SESSION_BINDING_DDL,
  SESSION_BINDING_DDL_DOWN,
  ORG_MEMBERSHIP_DDL,
  ORG_MEMBERSHIP_DDL_DOWN,
} from './migrations/schema.js';

/** 记录调用并按队列返回 canned rows 的 fake pool（对齐 fourlib 测试注入风格）。 */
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

function bindingRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    session_id: 'sess-1',
    org_id: 'org-1',
    user_id: 'u-1',
    state: 'creating',
    source_version: 1,
    projected_at: null,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

describe('DP-2 validateSessionId（单 token，无点号/空白/通配）', () => {
  it.each(['sess-1', 'abc', 'a_b-c', 'S123', 'tenant_session_1'])(
    '接受合法单 token：%s',
    (id) => {
      expect(validateSessionId(id)).toEqual({ ok: true });
    },
  );

  it('拒绝空串', () => {
    expect(validateSessionId('')).toEqual({ ok: false, reason: 'empty' });
  });

  it.each([
    ['含点号（NATS subject 分隔符）', 'tenant.session.1'],
    ['含星号通配', 'sess*'],
    ['含大于号通配', 'sess>'],
    ['含空白', 'sess 1'],
    ['含斜杠', 'a/b'],
  ])('拒绝非法：%s', (_label, id) => {
    expect(validateSessionId(id)).toEqual({ ok: false, reason: 'not-single-token' });
  });
});

describe('DP-4 状态机', () => {
  it('isSessionState 只认五个状态', () => {
    for (const s of SESSION_STATES) expect(isSessionState(s)).toBe(true);
    expect(isSessionState('bogus')).toBe(false);
    expect(isSessionState(undefined)).toBe(false);
  });

  it.each<[SessionState, SessionState, boolean]>([
    ['creating', 'active', true],
    ['creating', 'terminated', false],
    ['creating', 'creating', false],
    ['active', 'suspended', true],
    ['active', 'terminated', true],
    ['active', 'expired', true],
    ['active', 'creating', false],
    ['suspended', 'active', true],
    ['suspended', 'terminated', true],
    ['suspended', 'expired', true],
    ['terminated', 'active', false],
    ['expired', 'suspended', false],
  ])('%s → %s 应为 %s', (from, to, allowed) => {
    expect(canTransition(from, to)).toBe(allowed);
  });
});

describe('SessionBindingRepository.upsert', () => {
  it('插入新绑定（source_version=1）并映射行', async () => {
    const pool = new FakePool().enqueue({ rows: [bindingRow({ source_version: 1 })] });
    const repo = new SessionBindingRepository(pool);
    const result = await repo.upsert({ sessionId: 'sess-1', orgId: 'org-1', userId: 'u-1' });
    expect(result).toMatchObject({ sessionId: 'sess-1', orgId: 'org-1', userId: 'u-1', state: 'creating', sourceVersion: 1, projectedAt: null });
    expect(pool.lastCall.text).toContain('ON CONFLICT (session_id) DO UPDATE');
    expect(pool.lastCall.text).toContain('source_version = session_binding.source_version + 1');
    // 默认 state=creating
    expect(pool.lastCall.params).toEqual(['sess-1', 'org-1', 'u-1', 'creating']);
  });

  it('重复 upsert 走 ON CONFLICT 且 source_version 递增（返回值反映更大版本）', async () => {
    const pool = new FakePool().enqueue({ rows: [bindingRow({ source_version: 4, state: 'active' })] });
    const repo = new SessionBindingRepository(pool);
    const result = await repo.upsert({ sessionId: 'sess-1', orgId: 'org-1', userId: 'u-1', state: 'active' });
    expect(result.sourceVersion).toBe(4);
    expect(result.state).toBe('active');
    expect(pool.lastCall.params).toEqual(['sess-1', 'org-1', 'u-1', 'active']);
  });

  it('非法 sessionId（含点号）在触库前抛错，不发查询', async () => {
    const pool = new FakePool();
    const repo = new SessionBindingRepository(pool);
    await expect(repo.upsert({ sessionId: 'tenant.session.1', orgId: 'org-1', userId: 'u-1' }))
      .rejects.toThrow(/非法 sessionId/);
    expect(pool.calls).toHaveLength(0);
  });

  it('orgId / userId 为空抛错', async () => {
    const repo = new SessionBindingRepository(new FakePool());
    await expect(repo.upsert({ sessionId: 'sess-1', orgId: '', userId: 'u-1' })).rejects.toThrow(/不能为空/);
    await expect(repo.upsert({ sessionId: 'sess-1', orgId: 'org-1', userId: '' })).rejects.toThrow(/不能为空/);
  });
});

describe('SessionBindingRepository.get', () => {
  it('无行返回 null', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new SessionBindingRepository(pool);
    expect(await repo.get('sess-none')).toBeNull();
    expect(pool.lastCall.text).toContain('WHERE session_id = $1');
  });

  it('有行映射为 SessionBinding（projected_at 非空转字符串）', async () => {
    const pool = new FakePool().enqueue({ rows: [bindingRow({ state: 'active', source_version: 7, projected_at: '2026-12-01T01:00:00Z' })] });
    const repo = new SessionBindingRepository(pool);
    const result = await repo.get('sess-1');
    expect(result).toMatchObject({ state: 'active', sourceVersion: 7, projectedAt: '2026-12-01T01:00:00Z' });
  });

  it('DB 返回非法 state 抛错（不静默吞掉脏数据）', async () => {
    const pool = new FakePool().enqueue({ rows: [bindingRow({ state: 'weird' })] });
    const repo = new SessionBindingRepository(pool);
    await expect(repo.get('sess-1')).rejects.toThrow(/状态非法/);
  });
});

describe('SessionBindingRepository.transition', () => {
  it('合法迁移 creating→active：先查后条件 UPDATE，source_version+1', async () => {
    const pool = new FakePool()
      .enqueue({ rows: [bindingRow({ state: 'creating', source_version: 1 })] })   // get
      .enqueue({ rows: [bindingRow({ state: 'active', source_version: 2 })] });   // update
    const repo = new SessionBindingRepository(pool);
    const result = await repo.transition('sess-1', 'active');
    expect(result).toMatchObject({ state: 'active', sourceVersion: 2 });
    expect(pool.calls).toHaveLength(2);
    expect(pool.calls[1].text).toContain('WHERE session_id = $1 AND state = $2');
    expect(pool.calls[1].params).toEqual(['sess-1', 'creating', 'active']);
  });

  it('非法迁移 creating→terminated 抛错，且只发 get 不发 UPDATE', async () => {
    const pool = new FakePool().enqueue({ rows: [bindingRow({ state: 'creating' })] });
    const repo = new SessionBindingRepository(pool);
    await expect(repo.transition('sess-1', 'terminated')).rejects.toThrow(/非法迁移/);
    expect(pool.calls).toHaveLength(1);
  });

  it('会话不存在抛错', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new SessionBindingRepository(pool);
    await expect(repo.transition('sess-none', 'active')).rejects.toThrow(/会话不存在/);
  });

  it('条件 UPDATE 命中 0 行视为并发冲突抛错', async () => {
    const pool = new FakePool()
      .enqueue({ rows: [bindingRow({ state: 'active' })] })   // get
      .enqueue({ rows: [] });                                 // update 被并发改写
    const repo = new SessionBindingRepository(pool);
    await expect(repo.transition('sess-1', 'suspended')).rejects.toThrow(/并发冲突/);
  });
});

describe('SessionBindingRepository.markProjected', () => {
  it('回写 projected_at（ISO 字符串）', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new SessionBindingRepository(pool);
    await repo.markProjected('sess-1', new Date('2026-12-01T02:00:00Z'));
    expect(pool.lastCall.text).toContain('SET projected_at = $2');
    expect(pool.lastCall.params).toEqual(['sess-1', '2026-12-01T02:00:00.000Z']);
  });
});

describe('DDL 常量（休眠增量：权威 DDL 已就位，.sql 对/migrate 运行器接线批次补齐）', () => {
  it('session_binding DDL 含状态机 CHECK、单 token CHECK、source_version、投影列', () => {
    expect(SESSION_BINDING_DDL).toContain('CREATE TABLE IF NOT EXISTS session_binding');
    expect(SESSION_BINDING_DDL).toContain("CHECK (state IN ('creating','active','suspended','terminated','expired'))");
    expect(SESSION_BINDING_DDL).toContain("chk_session_id_single_token CHECK (session_id !~ '[[:space:].*>]')");
    expect(SESSION_BINDING_DDL).toContain('source_version BIGINT NOT NULL DEFAULT 1');
    expect(SESSION_BINDING_DDL).toContain('projected_at');
  });

  it('org_membership DDL 含复合主键与 role CHECK', () => {
    expect(ORG_MEMBERSHIP_DDL).toContain('CREATE TABLE IF NOT EXISTS org_membership');
    expect(ORG_MEMBERSHIP_DDL).toContain("CHECK (role IN ('owner','admin','member'))");
    expect(ORG_MEMBERSHIP_DDL).toContain('PRIMARY KEY (org_id, user_id)');
  });

  it('DOWN DDL 逆序清理（先索引后表）', () => {
    expect(SESSION_BINDING_DDL_DOWN).toContain('DROP TABLE IF EXISTS session_binding');
    expect(ORG_MEMBERSHIP_DDL_DOWN).toContain('DROP TABLE IF EXISTS org_membership');
    expect(SESSION_BINDING_DDL_DOWN.indexOf('DROP INDEX')).toBeLessThan(SESSION_BINDING_DDL_DOWN.indexOf('DROP TABLE'));
  });
});
