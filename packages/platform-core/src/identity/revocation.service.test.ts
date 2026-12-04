import { describe, expect, it } from 'vitest';
import {
  PgRevocationStore,
  REVOCATION_CACHE_TTL_MS,
  RevocationService,
  RevocationUnavailableError,
  type RevocationEpoch,
  type RevocationStore,
} from './revocation.service.js';

interface FakeStore extends RevocationStore {
  rows: Map<string, RevocationEpoch>;
  queries: string[];
  bumps: Array<{ agentId: string; reason: string }>;
  failGet?: Error;
  failBump?: Error;
}

function fakeStore(seed: Record<string, number> = {}): FakeStore {
  const rows = new Map<string, RevocationEpoch>();
  for (const [agentId, epoch] of Object.entries(seed)) {
    rows.set(agentId, { agentId, epoch, reason: 'seed', updatedAt: new Date(0).toISOString() });
  }
  const store: FakeStore = {
    rows,
    queries: [],
    bumps: [],
    async getEpoch(agentId: string) {
      store.queries.push(agentId);
      if (store.failGet) throw store.failGet;
      return store.rows.get(agentId) ?? null;
    },
    async bumpEpoch(agentId: string, reason: string) {
      if (store.failBump) throw store.failBump;
      store.bumps.push({ agentId, reason });
      const next = (store.rows.get(agentId)?.epoch ?? 0) + 1;
      const row: RevocationEpoch = { agentId, epoch: next, reason, updatedAt: new Date().toISOString() };
      store.rows.set(agentId, row);
      return row;
    },
  };
  return store;
}

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('RevocationService 查询与缓存（B29-I12）', () => {
  it('无吊销行 → epoch 0（任何 token epoch 都放行）', async () => {
    const store = fakeStore();
    const svc = new RevocationService(store);

    await expect(svc.epochOf('agt_1')).resolves.toBe(0);
    const verdict = await svc.check('agt_1', 0);
    expect(verdict).toMatchObject({ ok: true, epoch: 0 });
  });

  it('TTL 内命中缓存：第二次 check 不再查库', async () => {
    const store = fakeStore({ agt_1: 2 });
    const c = clock();
    const svc = new RevocationService(store, { now: c.now });

    await svc.check('agt_1', 2);
    c.advance(REVOCATION_CACHE_TTL_MS - 1);
    const second = await svc.check('agt_1', 2);

    expect(store.queries).toHaveLength(1);
    expect(second).toMatchObject({ ok: true, cached: true });
  });

  it('TTL 到期后重新查库（库已变 → 立刻按新值判定）', async () => {
    const store = fakeStore({ agt_1: 1 });
    const c = clock();
    const svc = new RevocationService(store, { now: c.now });

    expect((await svc.check('agt_1', 1)).ok).toBe(true);
    store.rows.set('agt_1', { agentId: 'agt_1', epoch: 2, reason: 'ops', updatedAt: new Date().toISOString() });
    c.advance(REVOCATION_CACHE_TTL_MS);

    const verdict = await svc.check('agt_1', 1);
    expect(store.queries).toHaveLength(2);
    expect(verdict).toMatchObject({ ok: false, reason: 'stale-epoch', epoch: 2, cached: false });
  });

  it('并发查询单飞：同一 agent 同时 10 个请求只打一次库', async () => {
    const store = fakeStore({ agt_1: 3 });
    const svc = new RevocationService(store);
    const results = await Promise.all(Array.from({ length: 10 }, () => svc.epochOf('agt_1')));
    expect(results.every((v) => v === 3)).toBe(true);
    expect(store.queries).toHaveLength(1);
  });

  it('token epoch 偏低 → stale-epoch；偏高 → epoch-from-future', async () => {
    const store = fakeStore({ agt_1: 4 });
    const svc = new RevocationService(store);

    expect(await svc.check('agt_1', 3)).toMatchObject({ ok: false, reason: 'stale-epoch', tokenEpoch: 3, epoch: 4 });
    expect(await svc.check('agt_1', 5)).toMatchObject({ ok: false, reason: 'epoch-from-future', tokenEpoch: 5, epoch: 4 });
    expect(await svc.check('agt_1', 4)).toMatchObject({ ok: true, epoch: 4 });
  });

  it('脏 token epoch（负数/非整数）按失效拒，不抛错', async () => {
    const svc = new RevocationService(fakeStore());
    expect(await svc.check('agt_1', -1)).toMatchObject({ ok: false, reason: 'stale-epoch' });
    expect(await svc.check('agt_1', 1.5)).toMatchObject({ ok: false, reason: 'stale-epoch' });
    expect(await svc.check('agt_1', Number.NaN)).toMatchObject({ ok: false, reason: 'stale-epoch' });
  });

  it('空 agentId 直接拒（编程错误，不上抛到鉴权链路也不查库）', async () => {
    const store = fakeStore();
    const svc = new RevocationService(store);
    await expect(svc.epochOf('')).rejects.toThrow(/agentId 不能为空/);
    expect(store.queries).toHaveLength(0);
  });

  it('非法 ttlMs 在构造期就拒', () => {
    expect(() => new RevocationService(fakeStore(), { ttlMs: -1 })).toThrow(/ttlMs 非法/);
    expect(() => new RevocationService(fakeStore(), { ttlMs: Number.POSITIVE_INFINITY })).toThrow(/ttlMs 非法/);
  });
});

describe('RevocationService 存储不可用（fail-closed 边界）', () => {
  it('查库失败 → RevocationUnavailableError，且不缓存失败结果（恢复后立刻能查）', async () => {
    const store = fakeStore({ agt_1: 1 });
    const svc = new RevocationService(store);

    store.failGet = new Error('connect ECONNREFUSED');
    await expect(svc.epochOf('agt_1')).rejects.toBeInstanceOf(RevocationUnavailableError);
    expect(svc.stats().size).toBe(0);

    store.failGet = undefined;
    await expect(svc.check('agt_1', 1)).resolves.toMatchObject({ ok: true, epoch: 1 });
  });

  it('bump 失败：缓存被作废（不留「以为吊销了」的旧值），错误包成 Unavailable', async () => {
    const store = fakeStore({ agt_1: 1 });
    const svc = new RevocationService(store);
    await svc.epochOf('agt_1');
    expect(svc.stats().size).toBe(1);

    store.failBump = new Error('deadlock detected');
    await expect(svc.bump('agt_1', 'ops')).rejects.toBeInstanceOf(RevocationUnavailableError);
    expect(svc.stats().size).toBe(0);
  });

  it('库返回非法 epoch（负数）→ 当存储不可用拒，不当 0 放行', async () => {
    const store = fakeStore();
    store.rows.set('agt_1', { agentId: 'agt_1', epoch: -3, reason: '', updatedAt: new Date().toISOString() });
    const svc = new RevocationService(store);
    await expect(svc.epochOf('agt_1')).rejects.toBeInstanceOf(RevocationUnavailableError);
  });
});

describe('RevocationService 吊销写侧与缓存失效（B29-I12）', () => {
  it('bump 后缓存立刻是新值：旧令牌当场失效，不必等 30s', async () => {
    const store = fakeStore();
    const svc = new RevocationService(store);

    expect((await svc.check('agt_1', 0)).ok).toBe(true);
    const row = await svc.bump('agt_1', 'credential-leak');
    expect(row.epoch).toBe(1);

    const verdict = await svc.check('agt_1', 0);
    expect(verdict).toMatchObject({ ok: false, reason: 'stale-epoch', epoch: 1 });
    expect(store.queries).toHaveLength(1); // 只 open 那次查过库，bump 后走缓存
  });

  it('bump 两次 → epoch 单调递增（1 → 2），新令牌放行', async () => {
    const store = fakeStore();
    const svc = new RevocationService(store);

    await svc.bump('agt_1', 'r1');
    await svc.bump('agt_1', 'r2');
    await expect(svc.check('agt_1', 2)).resolves.toMatchObject({ ok: true, epoch: 2 });
    await expect(svc.check('agt_1', 1)).resolves.toMatchObject({ ok: false, reason: 'stale-epoch' });
  });

  it('invalidate(agentId) 只清该 agent；invalidate() 全清（跨进程吊销 / 手工改库）', async () => {
    const store = fakeStore({ agt_1: 1, agt_2: 1 });
    const svc = new RevocationService(store);

    await svc.epochOf('agt_1');
    await svc.epochOf('agt_2');
    expect(svc.stats().size).toBe(2);

    svc.invalidate('agt_1');
    expect(svc.stats().size).toBe(1);
    await svc.epochOf('agt_2');
    expect(store.queries).toEqual(['agt_1', 'agt_2']);

    svc.invalidate();
    expect(svc.stats().size).toBe(0);
  });
});

describe('PgRevocationStore SQL 形状（不连库，只验语句与参数）', () => {
  it('getEpoch：按主键查、无行返回 null', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(sql: string, params: unknown[]) {
        calls.push({ sql, params });
        return { rows: [] };
      },
    };
    const store = new PgRevocationStore(pool as never);
    await expect(store.getEpoch('agt_1')).resolves.toBeNull();
    expect(calls[0]?.sql).toContain('FROM revocation_epoch WHERE agent_id = $1');
    expect(calls[0]?.params).toEqual(['agt_1']);
  });

  it('bumpEpoch：INSERT ... ON CONFLICT 递增，RETURNING 一行', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(sql: string, params: unknown[]) {
        calls.push({ sql, params });
        return {
          rows: [{ agent_id: 'agt_1', epoch: 2, reason: 'ops', updated_at: '2026-12-04T00:00:00.000Z' }],
        };
      },
    };
    const store = new PgRevocationStore(pool as never);
    const row = await store.bumpEpoch('agt_1', 'ops');

    expect(calls[0]?.sql).toContain('INSERT INTO revocation_epoch');
    expect(calls[0]?.sql).toContain('SET epoch = revocation_epoch.epoch + 1');
    expect(calls[0]?.params).toEqual(['agt_1', 'ops']);
    expect(row).toEqual({ agentId: 'agt_1', epoch: 2, reason: 'ops', updatedAt: '2026-12-04T00:00:00.000Z' });
  });

  it('bumpEpoch：RETURNING 空行 → 抛错（不静默当成成功）', async () => {
    const pool = { async query() { return { rows: [] }; } };
    const store = new PgRevocationStore(pool as never);
    await expect(store.bumpEpoch('agt_1', 'ops')).rejects.toThrow(/递增无返回行/);
  });
});
