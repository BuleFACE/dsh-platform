import { describe, expect, it } from 'vitest';
import type { SessionBinding, SessionBindingRepository } from './session-binding.js';
import {
  SessionKvProjector,
  type ProjectedBinding,
  type SessionKvStore,
} from './session-projector.js';

function binding(overrides: Partial<SessionBinding> = {}): SessionBinding {
  return {
    sessionId: 'sess-1',
    orgId: 'org-1',
    userId: 'user-1',
    state: 'active',
    sourceVersion: 1,
    projectedAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

class FakeRepo {
  readonly bindings = new Map<string, SessionBinding>();
  readonly projectedCalls: { sessionId: string; at: Date }[] = [];

  async get(sessionId: string): Promise<SessionBinding | null> {
    return this.bindings.get(sessionId) ?? null;
  }
  async list(): Promise<SessionBinding[]> {
    return [...this.bindings.values()];
  }
  async markProjected(sessionId: string, at: Date): Promise<void> {
    this.projectedCalls.push({ sessionId, at });
  }
  asRepo(): SessionBindingRepository {
    return this as unknown as SessionBindingRepository;
  }
}

class FakeKv implements SessionKvStore {
  readonly store = new Map<string, ProjectedBinding>();
  failGet = false;
  putCount = 0;

  async get(sessionId: string): Promise<ProjectedBinding | null> {
    if (this.failGet) throw new Error('kv down');
    return this.store.get(sessionId) ?? null;
  }
  async put(sessionId: string, value: ProjectedBinding): Promise<void> {
    this.putCount += 1;
    this.store.set(sessionId, value);
  }
}

const NOW = new Date('2026-12-01T05:00:00Z');

describe('SessionKvProjector · CAS 仅更大版本覆盖', () => {
  it('PG 无绑定 → no-binding，不写 KV', async () => {
    const repo = new FakeRepo();
    const kv = new FakeKv();
    const projector = new SessionKvProjector(repo.asRepo(), kv);
    await expect(projector.project('sess-none', NOW)).resolves.toEqual({ projected: false, reason: 'no-binding' });
    expect(kv.putCount).toBe(0);
  });

  it('KV 为空 → 首次投影写入，并回写 projected_at', async () => {
    const repo = new FakeRepo();
    repo.bindings.set('sess-1', binding({ sourceVersion: 1 }));
    const kv = new FakeKv();
    const projector = new SessionKvProjector(repo.asRepo(), kv);
    const result = await projector.project('sess-1', NOW);
    expect(result).toEqual({ projected: true, sourceVersion: 1 });
    expect(kv.store.get('sess-1')).toMatchObject({ sessionId: 'sess-1', orgId: 'org-1', userId: 'user-1', state: 'active', sourceVersion: 1, projectedAt: NOW.toISOString() });
    expect(repo.projectedCalls).toEqual([{ sessionId: 'sess-1', at: NOW }]);
  });

  it('PG 版本更大 → 覆盖 KV（CAS 通过）', async () => {
    const repo = new FakeRepo();
    repo.bindings.set('sess-1', binding({ sourceVersion: 5, state: 'suspended' }));
    const kv = new FakeKv();
    kv.store.set('sess-1', { sessionId: 'sess-1', orgId: 'org-1', userId: 'user-1', state: 'active', sourceVersion: 3, projectedAt: '2026-12-01T04:00:00Z' });
    const projector = new SessionKvProjector(repo.asRepo(), kv);
    await expect(projector.project('sess-1', NOW)).resolves.toEqual({ projected: true, sourceVersion: 5 });
    expect(kv.store.get('sess-1')).toMatchObject({ sourceVersion: 5, state: 'suspended' });
  });

  it('PG 版本相等 → stale，不覆盖、不回写', async () => {
    const repo = new FakeRepo();
    repo.bindings.set('sess-1', binding({ sourceVersion: 4 }));
    const kv = new FakeKv();
    kv.store.set('sess-1', { sessionId: 'sess-1', orgId: 'org-1', userId: 'user-1', state: 'active', sourceVersion: 4, projectedAt: '2026-12-01T04:00:00Z' });
    const projector = new SessionKvProjector(repo.asRepo(), kv);
    await expect(projector.project('sess-1', NOW)).resolves.toEqual({ projected: false, reason: 'stale' });
    expect(kv.putCount).toBe(0);
    expect(repo.projectedCalls).toHaveLength(0);
  });

  it('KV 版本更大（PG 落后）→ stale，绝不回退版本', async () => {
    const repo = new FakeRepo();
    repo.bindings.set('sess-1', binding({ sourceVersion: 2 }));
    const kv = new FakeKv();
    kv.store.set('sess-1', { sessionId: 'sess-1', orgId: 'org-1', userId: 'user-1', state: 'active', sourceVersion: 9, projectedAt: '2026-12-01T04:00:00Z' });
    const projector = new SessionKvProjector(repo.asRepo(), kv);
    await expect(projector.project('sess-1', NOW)).resolves.toEqual({ projected: false, reason: 'stale' });
    expect(kv.store.get('sess-1')?.sourceVersion).toBe(9);
  });

  it('KV get 抛错 → kv-unavailable，fail-safe 不写不伪造', async () => {
    const repo = new FakeRepo();
    repo.bindings.set('sess-1', binding({ sourceVersion: 1 }));
    const kv = new FakeKv();
    kv.failGet = true;
    const projector = new SessionKvProjector(repo.asRepo(), kv);
    await expect(projector.project('sess-1', NOW)).resolves.toEqual({ projected: false, reason: 'kv-unavailable' });
    expect(kv.putCount).toBe(0);
    expect(repo.projectedCalls).toHaveLength(0);
  });
});

describe('SessionKvProjector.rebuildAll（重启从 PG 真相源重建）', () => {
  it('逐会话 CAS 投影：新会话写入、已最新跳过', async () => {
    const repo = new FakeRepo();
    repo.bindings.set('sess-a', binding({ sessionId: 'sess-a', sourceVersion: 2 }));
    repo.bindings.set('sess-b', binding({ sessionId: 'sess-b', sourceVersion: 7 }));
    const kv = new FakeKv();
    // sess-b 在 KV 已是同版本 → 应跳过；sess-a KV 为空 → 应写入
    kv.store.set('sess-b', { sessionId: 'sess-b', orgId: 'org-1', userId: 'user-1', state: 'active', sourceVersion: 7, projectedAt: '2026-12-01T04:00:00Z' });
    const projector = new SessionKvProjector(repo.asRepo(), kv);
    const result = await projector.rebuildAll(NOW);
    expect(result).toEqual({ projected: 1, skipped: 1 });
    expect(kv.store.get('sess-a')).toMatchObject({ sourceVersion: 2 });
    expect(kv.store.get('sess-b')?.sourceVersion).toBe(7);
  });

  it('空 PG → 0/0', async () => {
    const projector = new SessionKvProjector(new FakeRepo().asRepo(), new FakeKv());
    await expect(projector.rebuildAll(NOW)).resolves.toEqual({ projected: 0, skipped: 0 });
  });
});
