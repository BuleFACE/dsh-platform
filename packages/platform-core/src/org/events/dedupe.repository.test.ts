import { describe, expect, it } from 'vitest';
import type { PgPoolLike, PgQueryRow } from '../../session/session-binding.js';
import {
  DEFAULT_LEASE_MS,
  PROCESSED_EVENT_DDL,
  ProcessedEventRepository,
} from './dedupe.repository.js';

interface Row {
  consumer: string;
  event_id: string;
  idempotency_key: string | null;
  status: 'processing' | 'done';
  attempts: number;
  lease_until: string;
  processed_at: string | null;
  created_at: string;
}

/**
 * 内存版 PG：按语句形状分派，刻意实现**唯一约束语义**（主键 + idempotency_key 部分唯一索引），
 * 这样 `claim` 的三层判定与「ON CONFLICT DO NOTHING 必须不带列」这条坑才能在单测里被证明。
 * 真正的 SQL 正确性由 §三.4 的真库冒烟兜（PG 16.16）。
 */
class FakePg implements PgPoolLike {
  rows: Row[] = [];
  calls: string[] = [];
  private seq = 0;

  async query(text: string, params: unknown[] = []): Promise<{ rows: PgQueryRow[] }> {
    const sql = text.replace(/\s+/g, ' ').trim();
    this.calls.push(sql.slice(0, 40));

    if (sql.startsWith('INSERT INTO processed_event')) {
      const [consumer, eventId, key, leaseUntil] = params as [string, string, string | null, string];
      if (sql.includes('ON CONFLICT (consumer, event_id) DO NOTHING')) {
        throw new Error('ON CONFLICT 必须不带列，否则幂等键冲突会抛 23505');
      }
      const dupPk = this.rows.some((r) => r.consumer === consumer && r.event_id === eventId);
      const dupKey = key !== null && this.rows.some((r) => r.consumer === consumer && r.idempotency_key === key);
      if (dupPk || dupKey) return { rows: [] };
      this.seq += 1;
      const row: Row = {
        consumer,
        event_id: eventId,
        idempotency_key: key,
        status: 'processing',
        attempts: 1,
        lease_until: leaseUntil,
        processed_at: null,
        created_at: new Date(1_700_000_000_000 + this.seq).toISOString(),
      };
      this.rows.push(row);
      return { rows: [row] };
    }

    if (sql.startsWith('SELECT consumer') && sql.includes('idempotency_key = $2')) {
      const [consumer, key] = params as [string, string];
      const hits = this.rows
        .filter((r) => r.consumer === consumer && r.idempotency_key === key)
        .sort((a, b) => a.created_at.localeCompare(b.created_at));
      return { rows: hits.slice(0, 1) };
    }

    if (sql.startsWith('SELECT consumer') && sql.includes('event_id = $2')) {
      const [consumer, eventId] = params as [string, string];
      return { rows: this.rows.filter((r) => r.consumer === consumer && r.event_id === eventId) };
    }

    if (sql.startsWith('UPDATE processed_event SET lease_until')) {
      const [consumer, eventId, leaseUntil, nowIso] = params as [string, string, string, string];
      const row = this.rows.find((r) => r.consumer === consumer && r.event_id === eventId);
      if (!row || row.status !== 'processing' || row.lease_until > nowIso) return { rows: [] };
      row.lease_until = leaseUntil;
      row.attempts += 1;
      return { rows: [row] };
    }

    if (sql.startsWith("UPDATE processed_event SET status = 'done'")) {
      const [consumer, eventId, at] = params as [string, string, string];
      const row = this.rows.find((r) => r.consumer === consumer && r.event_id === eventId);
      if (!row) return { rows: [] };
      row.status = 'done';
      row.processed_at = at;
      return { rows: [row] };
    }

    if (sql.startsWith('SELECT 1 FROM processed_event')) {
      const [consumer, value] = params as [string, string];
      const byKey = sql.includes('idempotency_key = $2');
      const hit = this.rows.some(
        (r) => r.consumer === consumer && r.status === 'done' && (byKey ? r.idempotency_key === value : r.event_id === value),
      );
      return { rows: hit ? [{ '?column?': 1 }] : [] };
    }

    if (sql.startsWith('DELETE FROM processed_event WHERE status = ') && sql.includes("status = 'done'")) {
      const [cutoff] = params as [string];
      const removed = this.rows.filter((r) => r.status === 'done' && (r.processed_at ?? '') < cutoff);
      this.rows = this.rows.filter((r) => !removed.includes(r));
      return { rows: removed.map((r) => ({ event_id: r.event_id })) };
    }

    if (sql.startsWith('DELETE FROM processed_event')) {
      const [consumer, eventId] = params as [string, string];
      const row = this.rows.find((r) => r.consumer === consumer && r.event_id === eventId && r.status === 'processing');
      if (!row) return { rows: [] };
      this.rows = this.rows.filter((r) => r !== row);
      return { rows: [{ event_id: row.event_id }] };
    }

    if (sql.includes('GROUP BY status')) {
      const [consumer] = params as [string];
      const mine = this.rows.filter((r) => r.consumer === consumer);
      const out: PgQueryRow[] = [];
      for (const status of ['processing', 'done'] as const) {
        const group = mine.filter((r) => r.status === status);
        if (group.length === 0) continue;
        const oldest = group.map((r) => r.lease_until).sort()[0] ?? null;
        out.push({ status, n: group.length, oldest_lease: oldest });
      }
      return { rows: out };
    }

    throw new Error(`FakePg 未识别的语句：${sql.slice(0, 60)}`);
  }

  async end(): Promise<void> {}
}

const T0 = new Date('2026-12-05T01:00:00.000Z');

function repo() {
  const pg = new FakePg();
  return { pg, r: new ProcessedEventRepository(pg) };
}

describe('ProcessedEventRepository · DDL（B29-I33）', () => {
  it('DDL 常量自洽：三态、双唯一约束、done 必须有 processed_at', () => {
    expect(PROCESSED_EVENT_DDL).toContain('CREATE TABLE IF NOT EXISTS processed_event');
    expect(PROCESSED_EVENT_DDL).toContain('PRIMARY KEY (consumer, event_id)');
    expect(PROCESSED_EVENT_DDL).toContain("status IN ('processing','done')");
    expect(PROCESSED_EVENT_DDL).toContain("CHECK (status <> 'done' OR processed_at IS NOT NULL)");
    expect(PROCESSED_EVENT_DDL).toContain('uq_processed_event_key');
    expect(PROCESSED_EVENT_DDL).toContain('WHERE idempotency_key IS NOT NULL');
    // 幂等可重跑
    expect(PROCESSED_EVENT_DDL.match(/CREATE TABLE/g)?.length).toBe(1);
    expect(PROCESSED_EVENT_DDL).toContain('CREATE TABLE IF NOT EXISTS');
  });
});

describe('claim：三层去重（B29-I33）', () => {
  it('首次消息拿到处理权（attempts=1，租约 60s）', async () => {
    const { r } = repo();
    const result = await r.claim({ consumer: 'c1', eventId: 'evt-1', now: T0 });
    expect(result).toMatchObject({ claimed: true, takeover: false, attempts: 1 });
    if (result.claimed) expect(result.leaseUntil).toBe('2026-12-05T01:01:00.000Z');
  });

  it('同 event_id 重投、还在处理且租约未过期 → in-flight（不双跑）', async () => {
    const { r } = repo();
    await r.claim({ consumer: 'c1', eventId: 'evt-1', now: T0 });
    const again = await r.claim({ consumer: 'c1', eventId: 'evt-1', now: new Date(T0.getTime() + 1_000) });
    expect(again).toMatchObject({ claimed: false, reason: 'in-flight' });
  });

  it('同 event_id、已 done → done（跳过）', async () => {
    const { r } = repo();
    await r.claim({ consumer: 'c1', eventId: 'evt-1', now: T0 });
    await r.complete({ consumer: 'c1', eventId: 'evt-1', now: new Date(T0.getTime() + 500) });
    const again = await r.claim({ consumer: 'c1', eventId: 'evt-1', now: new Date(T0.getTime() + 1_000) });
    expect(again).toMatchObject({ claimed: false, reason: 'done', processedAt: '2026-12-05T01:00:00.500Z' });
  });

  it('租约过期 → 接手（takeover=true，attempts 累加），而不是永远卡住', async () => {
    const { r } = repo();
    await r.claim({ consumer: 'c1', eventId: 'evt-1', now: T0 });
    const later = new Date(T0.getTime() + DEFAULT_LEASE_MS + 1);
    const taken = await r.claim({ consumer: 'c1', eventId: 'evt-1', now: later });
    expect(taken).toMatchObject({ claimed: true, takeover: true, attempts: 2 });
  });

  it('两条不同 event_id、同一 idempotency_key：第二条按 duplicate-key 跳过', async () => {
    const { r } = repo();
    await r.claim({ consumer: 'c1', eventId: 'evt-1', idempotencyKey: 'tick:sch_1:1700000000', now: T0 });
    await r.complete({ consumer: 'c1', eventId: 'evt-1', now: T0 });
    const second = await r.claim({
      consumer: 'c1',
      eventId: 'evt-2',
      idempotencyKey: 'tick:sch_1:1700000000',
      now: new Date(T0.getTime() + 1_000),
    });
    expect(second).toMatchObject({ claimed: false, reason: 'duplicate-key', eventId: 'evt-1' });
  });

  it('同业务键的另一条消息仍在处理 → in-flight（不抢）', async () => {
    const { r } = repo();
    await r.claim({ consumer: 'c1', eventId: 'evt-1', idempotencyKey: 'k1', now: T0 });
    const second = await r.claim({ consumer: 'c1', eventId: 'evt-2', idempotencyKey: 'k1', now: T0 });
    expect(second).toMatchObject({ claimed: false, reason: 'in-flight', eventId: 'evt-1' });
  });

  it('不同 consumer 各自处理一遍（CQRS 多投影常态）', async () => {
    const { r } = repo();
    const a = await r.claim({ consumer: 'proj-a', eventId: 'evt-1', idempotencyKey: 'k1', now: T0 });
    const b = await r.claim({ consumer: 'proj-b', eventId: 'evt-1', idempotencyKey: 'k1', now: T0 });
    expect(a.claimed).toBe(true);
    expect(b.claimed).toBe(true);
  });

  it('没有 idempotency_key 时只按 event_id 去重（空串视作没给）', async () => {
    const { pg, r } = repo();
    await r.claim({ consumer: 'c1', eventId: 'evt-1', idempotencyKey: '   ', now: T0 });
    await r.claim({ consumer: 'c1', eventId: 'evt-2', idempotencyKey: '', now: T0 });
    expect(pg.rows).toHaveLength(2);
    expect(pg.rows.map((row) => row.idempotency_key)).toEqual([null, null]);
  });

  it('必填校验：consumer / eventId 空、leaseMs 非正整数都抛', async () => {
    const { r } = repo();
    await expect(r.claim({ consumer: '', eventId: 'e' })).rejects.toThrow(/consumer 不能为空/);
    await expect(r.claim({ consumer: 'c', eventId: ' ' })).rejects.toThrow(/eventId 不能为空/);
    await expect(r.claim({ consumer: 'c', eventId: 'e', leaseMs: 0 })).rejects.toThrow(/leaseMs 必须是正整数/);
    await expect(r.claim({ consumer: 'c', eventId: 'e', leaseMs: 1.5 })).rejects.toThrow(/leaseMs 必须是正整数/);
  });
});

describe('complete / release / isProcessed（B29-I33）', () => {
  it('complete 置 done 并写 processed_at；release 只删 processing', async () => {
    const { pg, r } = repo();
    await r.claim({ consumer: 'c1', eventId: 'evt-1', now: T0 });
    expect(await r.release({ consumer: 'c1', eventId: 'evt-1' })).toBe(true);
    expect(pg.rows).toHaveLength(0);

    await r.claim({ consumer: 'c1', eventId: 'evt-2', now: T0 });
    expect(await r.complete({ consumer: 'c1', eventId: 'evt-2', now: T0 })).toBe(true);
    // done 是永久锚点：release 不能删它
    expect(await r.release({ consumer: 'c1', eventId: 'evt-2' })).toBe(false);
    expect(pg.rows).toHaveLength(1);
  });

  it('complete 不存在的行返回 false（不抛）', async () => {
    const { r } = repo();
    expect(await r.complete({ consumer: 'c1', eventId: 'nope' })).toBe(false);
  });

  it('release 后重投能立刻重新 claim（不必等租约）', async () => {
    const { r } = repo();
    await r.claim({ consumer: 'c1', eventId: 'evt-1', now: T0 });
    await r.release({ consumer: 'c1', eventId: 'evt-1' });
    const again = await r.claim({ consumer: 'c1', eventId: 'evt-1', now: new Date(T0.getTime() + 10) });
    expect(again).toMatchObject({ claimed: true, takeover: false, attempts: 1 });
  });

  it('isProcessed：done 才为 true；只认 done，不认 processing', async () => {
    const { r } = repo();
    await r.claim({ consumer: 'c1', eventId: 'evt-1', idempotencyKey: 'k1', now: T0 });
    expect(await r.isProcessed({ consumer: 'c1', eventId: 'evt-1' })).toBe(false);
    await r.complete({ consumer: 'c1', eventId: 'evt-1' });
    expect(await r.isProcessed({ consumer: 'c1', eventId: 'evt-1' })).toBe(true);
    expect(await r.isProcessed({ consumer: 'c1', idempotencyKey: 'k1' })).toBe(true);
    expect(await r.isProcessed({ consumer: 'c1', eventId: 'evt-other' })).toBe(false);
    await expect(r.isProcessed({ consumer: 'c1' })).rejects.toThrow(/至少给一个/);
  });

  it('get 读单条（排障用）', async () => {
    const { r } = repo();
    await r.claim({ consumer: 'c1', eventId: 'evt-1', idempotencyKey: 'k1', now: T0 });
    const row = await r.get('c1', 'evt-1');
    expect(row).toMatchObject({ consumer: 'c1', eventId: 'evt-1', idempotencyKey: 'k1', status: 'processing', attempts: 1 });
    expect(await r.get('c1', 'nope')).toBeNull();
  });
});

describe('prune / stats（B29-I33）', () => {
  it('prune 只删过期的 done，不碰 processing', async () => {
    const { pg, r } = repo();
    await r.claim({ consumer: 'c1', eventId: 'old', now: T0 });
    await r.complete({ consumer: 'c1', eventId: 'old', now: new Date('2026-11-01T00:00:00.000Z') });
    await r.claim({ consumer: 'c1', eventId: 'fresh', now: T0 });
    await r.complete({ consumer: 'c1', eventId: 'fresh', now: new Date('2026-12-04T00:00:00.000Z') });
    await r.claim({ consumer: 'c1', eventId: 'running', now: T0 });

    const removed = await r.prune({ olderThanDays: 14, now: new Date('2026-12-05T00:00:00.000Z') });
    expect(removed).toBe(1);
    expect(pg.rows.map((row) => row.event_id).sort()).toEqual(['fresh', 'running']);
  });

  it('prune 参数校验', async () => {
    const { r } = repo();
    await expect(r.prune({ olderThanDays: 0 })).rejects.toThrow(/olderThanDays 必须是正整数/);
  });

  it('stats 按 consumer 统计三态', async () => {
    const { r } = repo();
    expect(await r.stats('c1')).toEqual({ processing: 0, done: 0, oldestLease: null });
    await r.claim({ consumer: 'c1', eventId: 'a', now: T0 });
    await r.claim({ consumer: 'c1', eventId: 'b', now: T0 });
    await r.complete({ consumer: 'c1', eventId: 'b' });
    expect(await r.stats('c1')).toMatchObject({ processing: 1, done: 1 });
    expect(await r.stats('other')).toEqual({ processing: 0, done: 0, oldestLease: null });
  });
});
