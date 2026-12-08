import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_EXECUTOR_ID,
  DEFAULT_HOME_ID,
  EXECUTOR_ID_RE,
  PRINCIPAL_TYPES,
  SESSION_STATES,
  canTransition,
  isAuthorizableState,
  isExecutorId,
  isPrincipalType,
  isSessionState,
  validateSessionId,
  SessionBindingRepository,
  type PgPoolLike,
  type SessionState,
} from './session-binding.js';
import {
  SESSION_BINDING_DDL,
  SESSION_BINDING_DDL_DOWN,
  SESSION_REGISTRY_DDL,
  SESSION_REGISTRY_DDL_DOWN,
  SESSION_MIGRATIONS,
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
    principal_type: 'user',
    principal_id: 'u-1',
    executor_id: 'local',
    home_id: 'legacy',
    state: 'creating',
    source_version: 1,
    projected_at: null,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

describe('DP-2 validateSessionId（单 token，无点号/空白/通配）', () => {
  it.each(['sess-1', 'abc', 'a_b-c', 'S123', 'tenant_session_1'])('接受合法单 token：%s', (id) => {
    expect(validateSessionId(id)).toEqual({ ok: true });
  });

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

  it('终态不可授权，非终态可授权', () => {
    expect(isAuthorizableState('creating')).toBe(true);
    expect(isAuthorizableState('active')).toBe(true);
    expect(isAuthorizableState('suspended')).toBe(true);
    expect(isAuthorizableState('terminated')).toBe(false);
    expect(isAuthorizableState('expired')).toBe(false);
  });
});

describe('主体三元组的两个枚举（与 DB CHECK 同源）', () => {
  it('principal 四类，与 shared/events/types.ts 一致', () => {
    expect(PRINCIPAL_TYPES).toEqual(['user', 'agent', 'service', 'system']);
    for (const t of PRINCIPAL_TYPES) expect(isPrincipalType(t)).toBe(true);
    expect(isPrincipalType('bot')).toBe(false);
    expect(isPrincipalType('')).toBe(false);
  });

  it('executor_id 四形态：local / pc: / pod: / butler:', () => {
    expect(DEFAULT_EXECUTOR_ID).toBe('local');
    expect(DEFAULT_HOME_ID).toBe('legacy');
    for (const id of [
      'local',
      'pc:DESKTOP-OQ4GF4D',
      'pod:233c93c7-1f00-4a4a-9a1c-2b0f0e7d6c11',
      'butler:org-1',
      'butler:org.dsh.prod',
    ]) {
      expect(isExecutorId(id)).toBe(true);
    }
  });

  it.each([
    ['大小写敏感', 'Local'],
    ['未知前缀', 'k8s:pod-1'],
    ['前缀后为空', 'pod:'],
    ['空串', ''],
    ['纯裸标识（无前缀也不是 local）', 'pod-1'],
    ['带空白', 'pc: my device'],
  ])('executor_id 非法：%s', (_label, id) => {
    expect(isExecutorId(id)).toBe(false);
  });

  it('正则本身不放宽：不允许多段前缀或末尾冒号', () => {
    expect(EXECUTOR_ID_RE.test('pc:pod:1')).toBe(true); // 允许出现冒号在主体段内（设备名可能带冒号）
    expect(EXECUTOR_ID_RE.test('butler:')).toBe(false);
  });
});

describe('SessionBindingRepository.upsert：user 主体（legacy 列自动同值）', () => {
  it('插入新绑定：source_version=1、executor/home 走缺省、user_id 由 principalId 派生', async () => {
    const pool = new FakePool().enqueue({ rows: [bindingRow({ source_version: 1 })] });
    const repo = new SessionBindingRepository(pool);
    const result = await repo.upsert({
      sessionId: 'sess-1',
      orgId: 'org-1',
      principalType: 'user',
      principalId: 'u-1',
    });
    expect(result).toMatchObject({
      sessionId: 'sess-1',
      orgId: 'org-1',
      userId: 'u-1',
      principalType: 'user',
      principalId: 'u-1',
      executorId: 'local',
      homeId: 'legacy',
      state: 'creating',
      sourceVersion: 1,
      projectedAt: null,
    });
    expect(pool.lastCall.text).toContain('ON CONFLICT (session_id) DO UPDATE');
    expect(pool.lastCall.text).toContain('source_version = session_binding.source_version + 1');
    expect(pool.lastCall.params).toEqual([
      'sess-1',
      'org-1',
      'u-1',
      'user',
      'u-1',
      'local',
      'legacy',
      'creating',
    ]);
  });

  it('显式给 legacyUserId 时以它为准（不强行等于 principalId）', async () => {
    const pool = new FakePool().enqueue({ rows: [bindingRow({ user_id: 'legacy-u' })] });
    const repo = new SessionBindingRepository(pool);
    const result = await repo.upsert({
      sessionId: 'sess-1',
      orgId: 'org-1',
      principalType: 'user',
      principalId: 'u-1',
      legacyUserId: 'legacy-u',
    });
    expect(result.userId).toBe('legacy-u');
    expect(pool.lastCall.params?.[2]).toBe('legacy-u');
  });

  it('重复 upsert 走 ON CONFLICT 且 source_version 递增（返回值反映更大版本）', async () => {
    const pool = new FakePool().enqueue({
      rows: [bindingRow({ source_version: 4, state: 'active' })],
    });
    const repo = new SessionBindingRepository(pool);
    const result = await repo.upsert({
      sessionId: 'sess-1',
      orgId: 'org-1',
      principalType: 'user',
      principalId: 'u-1',
      state: 'active',
    });
    expect(result.sourceVersion).toBe(4);
    expect(result.state).toBe('active');
  });
});

describe('SessionBindingRepository.upsert：agent / 其它主体', () => {
  it('agent 主体带 executor + home + legacyUserId：三元组原样落库', async () => {
    const pool = new FakePool().enqueue({
      rows: [
        bindingRow({
          user_id: 'owner-1',
          principal_type: 'agent',
          principal_id: 'butler:org-1',
          executor_id: 'butler:org-1',
        }),
      ],
    });
    const repo = new SessionBindingRepository(pool);
    await repo.upsert({
      sessionId: 'sess-a',
      orgId: 'org-1',
      principalType: 'agent',
      principalId: 'butler:org-1',
      executorId: 'butler:org-1',
      legacyUserId: 'owner-1',
    });
    expect(pool.lastCall.params).toEqual([
      'sess-a',
      'org-1',
      'owner-1',
      'agent',
      'butler:org-1',
      'butler:org-1',
      'legacy',
      'creating',
    ]);
  });

  it('非 user 主体不给 legacyUserId → 触库前抛错（不许猜 user_id）', async () => {
    const pool = new FakePool();
    const repo = new SessionBindingRepository(pool);
    await expect(
      repo.upsert({
        sessionId: 'sess-a',
        orgId: 'org-1',
        principalType: 'agent',
        principalId: 'butler:org-1',
      }),
    ).rejects.toThrow(/必须显式给 legacyUserId/);
    expect(pool.calls).toHaveLength(0);
  });

  it('legacyUserId 传空串 → 抛错（空串不是「没传」）', async () => {
    const repo = new SessionBindingRepository(new FakePool());
    await expect(
      repo.upsert({
        sessionId: 'sess-a',
        orgId: 'org-1',
        principalType: 'service',
        principalId: 'svc-1',
        legacyUserId: '',
      }),
    ).rejects.toThrow(/legacyUserId 不能是空串/);
  });
});

describe('SessionBindingRepository.upsert：旧口径 userId 兼容层', () => {
  it('只给 userId（现役调用点 SessionService.writeBinding）→ 等价 user 主体三元组', async () => {
    const pool = new FakePool().enqueue({ rows: [bindingRow({ user_id: 'u-9', principal_id: 'u-9' })] });
    const repo = new SessionBindingRepository(pool);
    await repo.upsert({ sessionId: 'sess-1', orgId: 'org-1', userId: 'u-9', state: 'active' });
    expect(pool.lastCall.params).toEqual([
      'sess-1',
      'org-1',
      'u-9',
      'user',
      'u-9',
      'local',
      'legacy',
      'active',
    ]);
  });

  it('userId 与三元组同给 → 抛错（互斥，不许二选一时瞎猜）', async () => {
    const pool = new FakePool();
    const repo = new SessionBindingRepository(pool);
    await expect(
      repo.upsert({
        sessionId: 'sess-1',
        orgId: 'org-1',
        userId: 'u-1',
        principalType: 'agent',
        principalId: 'agt_1',
        legacyUserId: 'u-1',
      }),
    ).rejects.toThrow(/不能同时给/);
    expect(pool.calls).toHaveLength(0);
  });

  it('principalType 与 principalId 必须成对：只给一个是调用方 bug', async () => {
    const repo = new SessionBindingRepository(new FakePool());
    await expect(
      repo.upsert({ sessionId: 'sess-1', orgId: 'org-1', principalType: 'user' }),
    ).rejects.toThrow(/必须同时给/);
    await expect(
      repo.upsert({ sessionId: 'sess-1', orgId: 'org-1', principalId: 'u-1' }),
    ).rejects.toThrow(/必须同时给/);
  });

  it('userId 空串 → 抛错（不是「没传」）', async () => {
    const repo = new SessionBindingRepository(new FakePool());
    await expect(
      repo.upsert({ sessionId: 'sess-1', orgId: 'org-1', userId: '' }),
    ).rejects.toThrow(/userId 不能为空/);
  });
});

describe('SessionBindingRepository.upsert：入参校验全部在触库前', () => {
  const base = {
    sessionId: 'sess-1',
    orgId: 'org-1',
    principalType: 'user' as const,
    principalId: 'u-1',
  };

  it.each([
    ['非法 sessionId（含点号）', { sessionId: 'tenant.session.1' }, /非法 sessionId/],
    ['orgId 为空', { orgId: '' }, /orgId 不能为空/],
    ['principalType 非法', { principalType: 'bot' as unknown as 'user' }, /principalType 非法/],
    ['principalId 为空', { principalId: '' }, /principalId 不能为空/],
    ['executorId 非法', { executorId: 'Local' }, /executorId 非法/],
    ['homeId 空串', { homeId: '' }, /homeId 不能是空串/],
  ])('%s', async (_label, patch, pattern) => {
    const pool = new FakePool();
    const repo = new SessionBindingRepository(pool);
    await expect(repo.upsert({ ...base, ...patch })).rejects.toThrow(pattern as RegExp);
    expect(pool.calls).toHaveLength(0);
  });
});

describe('SessionBindingRepository.upsert：主体不可改（归属冲突）', () => {
  it('ON CONFLICT 的 UPDATE 带主体相等条件，命中 0 行即抛归属冲突', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new SessionBindingRepository(pool);
    await expect(
      repo.upsert({
        sessionId: 'sess-1',
        orgId: 'org-1',
        principalType: 'user',
        principalId: 'u-2',
      }),
    ).rejects.toThrow(/归属冲突/);

    const text = pool.lastCall.text;
    expect(text).toContain('WHERE session_binding.principal_type = EXCLUDED.principal_type');
    expect(text).toContain('AND session_binding.principal_id = EXCLUDED.principal_id');
    // 执行器/工作区允许随 resume 迁移，所以不在守卫里
    expect(text).not.toContain('session_binding.executor_id = EXCLUDED.executor_id');
  });
});

describe('SessionBindingRepository.get / list', () => {
  it('无行返回 null', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new SessionBindingRepository(pool);
    expect(await repo.get('sess-none')).toBeNull();
    expect(pool.lastCall.text).toContain('WHERE session_id = $1');
  });

  it('有行映射为 SessionBinding（三元组 + projected_at 非空转字符串）', async () => {
    const pool = new FakePool().enqueue({
      rows: [
        bindingRow({
          state: 'active',
          source_version: 7,
          projected_at: '2026-12-01T01:00:00Z',
          principal_type: 'agent',
          principal_id: 'agt_1',
          executor_id: 'pod:uid-1',
          home_id: 'home-1',
          user_id: 'owner-1',
        }),
      ],
    });
    const repo = new SessionBindingRepository(pool);
    const result = await repo.get('sess-1');
    expect(result).toMatchObject({
      state: 'active',
      sourceVersion: 7,
      projectedAt: '2026-12-01T01:00:00Z',
      principalType: 'agent',
      principalId: 'agt_1',
      executorId: 'pod:uid-1',
      homeId: 'home-1',
      userId: 'owner-1',
    });
  });

  it('SELECT 列清单含三元组列（否则 mapRow 会拿到 undefined）', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new SessionBindingRepository(pool);
    await repo.get('sess-1');
    for (const col of ['principal_type', 'principal_id', 'executor_id', 'home_id']) {
      expect(pool.lastCall.text).toContain(col);
    }
  });

  it('DB 返回非法 state 抛错（不静默吞掉脏数据）', async () => {
    const pool = new FakePool().enqueue({ rows: [bindingRow({ state: 'weird' })] });
    const repo = new SessionBindingRepository(pool);
    await expect(repo.get('sess-1')).rejects.toThrow(/状态非法/);
  });

  it('DB 返回非法 principal_type 抛错', async () => {
    const pool = new FakePool().enqueue({ rows: [bindingRow({ principal_type: 'bot' })] });
    const repo = new SessionBindingRepository(pool);
    await expect(repo.get('sess-1')).rejects.toThrow(/主体类型非法/);
  });

  it('DB 返回空 principal_id 抛错（DB CHECK 漏网时的兜底）', async () => {
    const pool = new FakePool().enqueue({ rows: [bindingRow({ principal_id: '' })] });
    const repo = new SessionBindingRepository(pool);
    await expect(repo.get('sess-1')).rejects.toThrow(/主体标识为空/);
  });

  it('list 全量按 session_id 排序', async () => {
    const pool = new FakePool().enqueue({
      rows: [bindingRow({ session_id: 'a' }), bindingRow({ session_id: 'b' })],
    });
    const repo = new SessionBindingRepository(pool);
    const rows = await repo.list();
    expect(rows.map((r) => r.sessionId)).toEqual(['a', 'b']);
    expect(pool.lastCall.text).toContain('ORDER BY session_id');
  });
});

describe('SessionBindingRepository.listByPrincipal（三元组索引的前缀命中）', () => {
  it('只给类型+标识：两参数 + limit 占位符', async () => {
    const pool = new FakePool().enqueue({ rows: [bindingRow()] });
    const repo = new SessionBindingRepository(pool);
    await repo.listByPrincipal('agent', 'butler:org-1');
    const text = pool.lastCall.text;
    expect(text).toContain('WHERE principal_type = $1 AND principal_id = $2');
    expect(text).toContain('ORDER BY created_at DESC, session_id DESC');
    expect(text).toContain('LIMIT $3');
    expect(pool.lastCall.params).toEqual(['agent', 'butler:org-1', 100]);
  });

  it('给 executorId：三参数，且 WHERE 列序与 idx_session_binding_principal 一致', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new SessionBindingRepository(pool);
    await repo.listByPrincipal('user', 'u-1', { executorId: 'pc:dev-1', limit: 5 });
    const text = pool.lastCall.text;
    expect(text).toContain('WHERE principal_type = $1 AND principal_id = $2 AND executor_id = $3');
    expect(text).toContain('LIMIT $4');
    expect(pool.lastCall.params).toEqual(['user', 'u-1', 'pc:dev-1', 5]);
  });

  it.each([
    ['principalType 非法', ['bot' as unknown as 'user', 'x'] as const, {}, /principalType 非法/],
    ['principalId 为空', ['user', ''] as const, {}, /principalId 不能为空/],
    ['limit=0', ['user', 'u-1'] as const, { limit: 0 }, /limit 非法/],
    ['executorId 非法', ['user', 'u-1'] as const, { executorId: 'POD:1' }, /executorId 非法/],
  ])('%s：不查库', async (_label, args, options, pattern) => {
    const pool = new FakePool();
    const repo = new SessionBindingRepository(pool);
    await expect(
      repo.listByPrincipal(args[0], args[1], options as { executorId?: string; limit?: number }),
    ).rejects.toThrow(pattern as RegExp);
    expect(pool.calls).toHaveLength(0);
  });
});

describe('SessionBindingRepository.transition', () => {
  it('合法迁移 creating→active：先查后条件 UPDATE，source_version+1', async () => {
    const pool = new FakePool()
      .enqueue({ rows: [bindingRow({ state: 'creating', source_version: 1 })] }) // get
      .enqueue({ rows: [bindingRow({ state: 'active', source_version: 2 })] }); // update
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
      .enqueue({ rows: [bindingRow({ state: 'active' })] }) // get
      .enqueue({ rows: [] }); // update 被并发改写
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

describe('DDL 常量：三元组列与索引必须已在库里（本 issue 只读不改 DDL）', () => {
  it('session_binding DDL 含状态机 CHECK、单 token CHECK、source_version、投影列', () => {
    expect(SESSION_BINDING_DDL).toContain('CREATE TABLE IF NOT EXISTS session_binding');
    expect(SESSION_BINDING_DDL).toContain(
      "CHECK (state IN ('creating','active','suspended','terminated','expired'))",
    );
    expect(SESSION_BINDING_DDL).toContain(
      "chk_session_id_single_token CHECK (session_id !~ '[[:space:].*>]')",
    );
    expect(SESSION_BINDING_DDL).toContain('source_version BIGINT NOT NULL DEFAULT 1');
    expect(SESSION_BINDING_DDL).toContain('projected_at');
  });

  it('三元组四列与三列索引由 I-01 提供，本仓储依赖其列序', () => {
    expect(SESSION_BINDING_DDL).toContain('ADD COLUMN IF NOT EXISTS principal_type TEXT NOT NULL');
    expect(SESSION_BINDING_DDL).toContain('ADD COLUMN IF NOT EXISTS principal_id');
    expect(SESSION_BINDING_DDL).toContain('ADD COLUMN IF NOT EXISTS executor_id');
    expect(SESSION_BINDING_DDL).toContain('ADD COLUMN IF NOT EXISTS home_id');
    expect(SESSION_BINDING_DDL).toContain(
      'CREATE INDEX IF NOT EXISTS idx_session_binding_principal\n  ON session_binding (principal_type, principal_id, executor_id)',
    );
  });

  it('org_membership DDL 含复合主键与 role CHECK', () => {
    expect(ORG_MEMBERSHIP_DDL).toContain('CREATE TABLE IF NOT EXISTS org_membership');
    expect(ORG_MEMBERSHIP_DDL).toContain("CHECK (role IN ('owner','admin','member'))");
    expect(ORG_MEMBERSHIP_DDL).toContain('PRIMARY KEY (org_id, user_id)');
  });

  it('DOWN DDL 逆序清理（先索引后表）', () => {
    expect(SESSION_BINDING_DDL_DOWN).toContain('DROP TABLE IF EXISTS session_binding');
    expect(ORG_MEMBERSHIP_DDL_DOWN).toContain('DROP TABLE IF EXISTS org_membership');
    expect(SESSION_BINDING_DDL_DOWN.indexOf('DROP INDEX')).toBeLessThan(
      SESSION_BINDING_DDL_DOWN.indexOf('DROP TABLE'),
    );
  });
});

// ───────────────────────── B32-I15 登记台账仓储 ─────────────────────────

describe('SessionBindingRepository.listRegistry（分页 + 状态过滤）', () => {
  it('带 state 过滤：先 COUNT 后分页查询，占位符与参数顺序正确，回显 total', async () => {
    const pool = new FakePool()
      .enqueue({ rows: [{ n: 2 }] }) // count
      .enqueue({ rows: [bindingRow({ session_id: 'a' }), bindingRow({ session_id: 'b' })] }); // page
    const repo = new SessionBindingRepository(pool);
    const result = await repo.listRegistry({ state: 'active', limit: 20, offset: 40 });

    expect(result.total).toBe(2);
    expect(result.rows.map((r) => r.sessionId)).toEqual(['a', 'b']);
    expect(pool.calls[0].text).toContain('COUNT(*)::int AS n FROM session_binding WHERE state = $1');
    expect(pool.calls[0].params).toEqual(['active']);
    expect(pool.calls[1].text).toContain('WHERE state = $1');
    expect(pool.calls[1].text).toContain('LIMIT $2 OFFSET $3');
    expect(pool.calls[1].params).toEqual(['active', 20, 40]);
  });

  it('不带 state：COUNT 与分页查询均无过滤参数', async () => {
    const pool = new FakePool()
      .enqueue({ rows: [{ n: 0 }] })
      .enqueue({ rows: [] });
    const repo = new SessionBindingRepository(pool);
    const result = await repo.listRegistry({ limit: 50, offset: 0 });

    expect(result.total).toBe(0);
    expect(pool.calls[0].text).toContain('FROM session_binding');
    expect(pool.calls[0].params).toEqual([]);
    expect(pool.calls[1].params).toEqual([50, 0]);
  });

  it('非法 state 触库前抛错', async () => {
    const pool = new FakePool();
    const repo = new SessionBindingRepository(pool);
    await expect(
      repo.listRegistry({ state: 'bogus' as SessionState, limit: 10, offset: 0 }),
    ).rejects.toThrow(/state 非法/);
    expect(pool.calls).toHaveLength(0);
  });
});

describe('SessionBindingRepository.readAgentStatus（只读探针）', () => {
  it.each([
    ['active', 'active'],
    ['suspended', 'suspended'],
    ['retired', 'retired'],
  ])('状态 %s 原样回传', async (status, expected) => {
    const pool = new FakePool().enqueue({ rows: [{ status }] });
    const repo = new SessionBindingRepository(pool);
    expect(await repo.readAgentStatus('agt_1')).toBe(expected);
    expect(pool.lastCall.text).toContain('SELECT status FROM agent_identity WHERE agent_id = $1');
    expect(pool.lastCall.params).toEqual(['agt_1']);
  });

  it('行缺失或状态非法 → null（调用方按不可用处理）', async () => {
    const missing = new FakePool().enqueue({ rows: [] });
    expect(await new SessionBindingRepository(missing).readAgentStatus('agt_x')).toBeNull();

    const weird = new FakePool().enqueue({ rows: [{ status: 'bot' }] });
    expect(await new SessionBindingRepository(weird).readAgentStatus('agt_y')).toBeNull();
  });

  it('agentId 为空触库前抛错', async () => {
    const pool = new FakePool();
    const repo = new SessionBindingRepository(pool);
    await expect(repo.readAgentStatus('')).rejects.toThrow(/agentId 不能为空/);
    expect(pool.calls).toHaveLength(0);
  });
});

describe('SessionBinding 新列映射（last_seq / preset_version）', () => {
  it('有值时按数值解析；缺列/NULL 回落 0 与 null', async () => {
    const pool = new FakePool().enqueue({
      rows: [bindingRow({ last_seq: 12, preset_version: 3 })],
    });
    const repo = new SessionBindingRepository(pool);
    const hit = await repo.get('sess-1');
    expect(hit?.lastSeq).toBe(12);
    expect(hit?.presetVersion).toBe(3);

    const legacy = new FakePool().enqueue({ rows: [bindingRow()] });
    const row = await new SessionBindingRepository(legacy).get('sess-1');
    expect(row?.lastSeq).toBe(0);
    expect(row?.presetVersion).toBeNull();
  });
});

describe('004_session_registry 迁移三处同改（schema.ts ↔ up.sql ↔ down.sql）', () => {
  const MIG_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
  const upSql = readFileSync(join(MIG_DIR, '004_session_registry.up.sql'), 'utf8');
  const downSql = readFileSync(join(MIG_DIR, '004_session_registry.down.sql'), 'utf8');

  function addedColumns(sql: string): string[] {
    return [...sql.matchAll(/ADD COLUMN IF NOT EXISTS (\w+)/g)].map((m) => m[1]).sort();
  }

  function droppedColumns(sql: string): string[] {
    return [...sql.matchAll(/DROP COLUMN IF EXISTS (\w+)/g)].map((m) => m[1]).sort();
  }

  it('up 侧列名集合：schema 常量与 004 up.sql 一致（last_seq、preset_version）', () => {
    expect(addedColumns(SESSION_REGISTRY_DDL)).toEqual(['last_seq', 'preset_version']);
    expect(addedColumns(SESSION_REGISTRY_DDL)).toEqual(addedColumns(upSql));
  });

  it('down 侧列名集合：schema 常量与 004 down.sql 一致，且与 up 侧同集', () => {
    expect(droppedColumns(SESSION_REGISTRY_DDL_DOWN)).toEqual(['last_seq', 'preset_version']);
    expect(droppedColumns(SESSION_REGISTRY_DDL_DOWN)).toEqual(droppedColumns(downSql));
    expect(droppedColumns(SESSION_REGISTRY_DDL_DOWN)).toEqual(addedColumns(SESSION_REGISTRY_DDL));
  });

  it('目标态 DDL 已折叠 004 增量；迁移清单含 004 条目且 up/down 指向同一常量', () => {
    expect(SESSION_BINDING_DDL).toContain('ADD COLUMN IF NOT EXISTS last_seq');
    expect(SESSION_BINDING_DDL).toContain('ADD COLUMN IF NOT EXISTS preset_version');
    const entry = SESSION_MIGRATIONS.find((m) => m.id === '004_session_registry');
    expect(entry).toBeDefined();
    expect(entry?.up).toBe(SESSION_REGISTRY_DDL);
    expect(entry?.down).toBe(SESSION_REGISTRY_DDL_DOWN);
  });

  it('增量只 ADD COLUMN：不动既有 state CHECK、不 drop/rename 既有列', () => {
    expect(upSql).not.toMatch(/DROP COLUMN|RENAME|ALTER COLUMN/);
    // 增量段不得出现对既有列（含 state）的 DDL 改写：只允许 ADD COLUMN IF NOT EXISTS
    expect(upSql).not.toMatch(/ALTER TABLE\s+\w+\s+(DROP|RENAME|ALTER)/);
    expect(SESSION_BINDING_DDL).toContain(
      "CHECK (state IN ('creating','active','suspended','terminated','expired'))",
    );
  });
});
