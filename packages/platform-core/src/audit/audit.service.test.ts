import { describe, expect, it } from 'vitest';
import type { PlatformConfig } from '../config/config.loader.js';
import type { PgPoolLike, PgQueryRow } from './pg-pool.js';
import { AuditService, sanitizeAuditPayload } from './audit.service.js';

/** 内存 fake pool：参数化条件按列名解析，覆盖审计服务用到的全部过滤/分页 */
class FakePool implements PgPoolLike {
  rows: Array<Record<string, unknown>> = [];
  calls: Array<{ text: string; params: unknown[] }> = [];
  /** 剩余抛错次数：>0 时每次 query 抛错并递减，模拟 PG 抖动后恢复 */
  failTimes = 0;

  async query(text: string, params: unknown[] = []): Promise<{ rows: PgQueryRow[] }> {
    this.calls.push({ text, params });
    if (this.failTimes > 0) {
      this.failTimes -= 1;
      throw new Error('pg down');
    }

    if (text.trimStart().startsWith('INSERT')) {
      const [ts, actor, scope, action, resource_type, resource_id, request_id, session_id, status, latency_ms, payload] = params;
      this.rows.push({
        id: String(this.rows.length + 1),
        ts,
        actor,
        scope,
        action,
        resource_type,
        resource_id,
        request_id,
        session_id,
        status,
        latency_ms,
        payload: payload ? JSON.parse(String(payload)) : null,
      });
      return { rows: [] };
    }

    if (text.trimStart().startsWith('DELETE')) {
      const days = Number(params[0]);
      const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
      const removed = this.rows.filter((r) => String(r.ts) < cutoff);
      this.rows = this.rows.filter((r) => String(r.ts) >= cutoff);
      return { rows: removed };
    }

    let items = [...this.rows];
    const eqCols = ['actor', 'action', 'session_id', 'resource_type'];
    for (const col of eqCols) {
      const idx = text.match(new RegExp(`${col} = \\$(\\d+)`))?.[1];
      if (idx !== undefined) {
        const expected = params[Number(idx) - 1];
        items = items.filter((r) => r[col] === expected);
      }
    }
    const fromIdx = text.match(/ts >= \$(\d+)/)?.[1];
    if (fromIdx !== undefined) items = items.filter((r) => String(r.ts) >= String(params[Number(fromIdx) - 1]));
    const toIdx = text.match(/ts <= \$(\d+)/)?.[1];
    if (toIdx !== undefined) items = items.filter((r) => String(r.ts) <= String(params[Number(toIdx) - 1]));

    if (text.includes('COUNT')) return { rows: [{ total: items.length }] };

    const limitIdx = text.match(/LIMIT \$(\d+)/)?.[1];
    const offsetIdx = text.match(/OFFSET \$(\d+)/)?.[1];
    const limit = limitIdx ? Number(params[Number(limitIdx) - 1]) : items.length;
    const offset = offsetIdx ? Number(params[Number(offsetIdx) - 1]) : 0;
    return { rows: items.slice(offset, offset + limit) };
  }

  async end(): Promise<void> {}
}

function makeService(pool: PgPoolLike | null, memoryEnabled = true, capacity = 1000): AuditService {
  const config = {
    audit: {
      ingestToken: '',
      adminToken: '',
      pg: {
        enabled: pool !== null,
        url: pool ? 'postgres://127.0.0.1:5432/dsh' : '',
        redactKeys: ['authorization', 'token', 'apiKey', 'secret', 'password'],
        retentionDays: 30,
        pruneIntervalHours: 24,
      },
      memory: { enabled: memoryEnabled, capacity },
    },
  } as unknown as PlatformConfig;
  return new AuditService(pool, config);
}

describe('AuditService', () => {
  it('record 写入一行，query 可按 action/sessionId 查出，payload 反序列化', async () => {
    const pool = new FakePool();
    const service = makeService(pool);
    await service.record({
      actor: 'u-1',
      scope: 'user',
      action: 'session.open',
      sessionId: 's-1',
      resourceType: 'session',
      status: 'success',
      latencyMs: 12,
      payload: { model: 'dsh-default' },
    });

    const page = await service.query({ action: 'session.open', sessionId: 's-1' });
    expect(page.total).toBe(1);
    expect(page.items[0]).toMatchObject({ actor: 'u-1', action: 'session.open', sessionId: 's-1', payload: { model: 'dsh-default' } });
  });

  it('CR-016 PG 写入失败：不抛异常、事件进入降级缓冲且可查，失败计数累加', async () => {
    const pool = new FakePool();
    pool.failTimes = 1;
    const service = makeService(pool);
    await expect(
      service.record({ actor: 'u-1', scope: 'user', action: 'session.turn', status: 'failure', sessionId: 's-9' }),
    ).resolves.toBeUndefined();

    expect(service.degradedFailureCount).toBe(1);
    expect(service.degradedBufferSize).toBe(1);
    // 降级缓冲中的事件在 PG 路径下仍可查询（重启前可查）
    const page = await service.query({ sessionId: 's-9' });
    expect(page.total).toBe(1);
    expect(page.items[0]?.sessionId).toBe('s-9');
    expect(pool.rows).toHaveLength(0);
  });

  it('CR-016 降级缓冲有界：超出容量淘汰最旧事件，不超上限', async () => {
    const pool = new FakePool();
    pool.failTimes = 5;
    const service = makeService(pool, true, 2);
    for (let i = 0; i < 5; i += 1) {
      await service.record({ actor: 'u-1', scope: 'user', action: 'session.turn', status: 'failure', sessionId: `s-${i}` });
    }
    expect(service.degradedFailureCount).toBe(5);
    expect(service.degradedBufferSize).toBe(2);
    const page = await service.query({});
    expect(page.items.map((i) => i.sessionId).sort()).toEqual(['s-3', 's-4']);
    // 最旧的 s-0 / s-1 已被环形缓冲淘汰
    expect(page.items.some((i) => i.sessionId === 's-0')).toBe(false);
    expect(page.items.some((i) => i.sessionId === 's-1')).toBe(false);
  });

  it('CR-016 内存缓冲关闭且 PG 失败：不滞留事件，计数累加、查询空页', async () => {
    const pool = new FakePool();
    pool.failTimes = 1;
    const service = makeService(pool, false);
    await service.record({ actor: 'u-1', scope: 'user', action: 'session.turn', status: 'failure' });
    expect(service.degradedFailureCount).toBe(1);
    expect(service.degradedBufferSize).toBe(0);
    const page = await service.query({});
    expect(page).toEqual({ items: [], total: 0, page: 1, pageSize: 20 });
  });

  it('CR-016 PG 恢复后：降级缓冲事件按序补写回 PG，缓冲清空', async () => {
    const pool = new FakePool();
    pool.failTimes = 2;
    const service = makeService(pool);
    await service.record({ actor: 'u-1', scope: 'user', action: 'session.open', status: 'success', sessionId: 's-1' });
    await service.record({ actor: 'u-1', scope: 'user', action: 'session.turn', status: 'failure', sessionId: 's-2' });
    expect(service.degradedBufferSize).toBe(2);

    // 第三轮写入成功，触发补写
    await service.record({ actor: 'u-1', scope: 'user', action: 'session.open', status: 'success', sessionId: 's-3' });
    expect(service.degradedBufferSize).toBe(0);
    // 补写与新写均落 PG（行序以 PG ts 排序为准，此处只核对三条齐全）
    expect(pool.rows.map((r) => r.session_id).sort()).toEqual(['s-1', 's-2', 's-3']);
    const backfill = await service.backfillDegraded();
    expect(backfill).toEqual({ flushed: 0, pending: 0 });
  });

  it('过滤 + 分页：25 条记录按页返回', async () => {
    const pool = new FakePool();
    const service = makeService(pool);
    for (let i = 0; i < 25; i += 1) {
      await service.record({
        actor: i % 2 === 0 ? 'u-a' : 'u-b',
        scope: 'user',
        action: i % 3 === 0 ? 'session.turn' : 'session.open',
        sessionId: `s-${i}`,
        status: 'success',
      });
    }

    const first = await service.query({ actor: 'u-a', page: 1, pageSize: 10 });
    expect(first.total).toBe(13);
    expect(first.items).toHaveLength(10);
    const second = await service.query({ actor: 'u-a', page: 2, pageSize: 10 });
    expect(second.items).toHaveLength(3);

    const byAction = await service.query({ action: 'session.open', pageSize: 100 });
    expect(byAction.total).toBe(16);
  });

  it('pool 为 null（未启用 PG）：内存环形缓冲落记录，query 可按 sessionId 过滤并分页', async () => {
    const service = makeService(null);
    for (let i = 0; i < 25; i += 1) {
      await service.record({
        actor: 'u-1',
        scope: 'user',
        action: i % 2 === 0 ? 'session.open' : 'session.turn',
        sessionId: `s-${i}`,
        status: 'success',
      });
    }
    const bySession = await service.query({ sessionId: 's-1', page: 1, pageSize: 20 });
    expect(bySession.total).toBe(1);
    expect(bySession.items[0]?.sessionId).toBe('s-1');

    const first = await service.query({ action: 'session.open', page: 1, pageSize: 10 });
    expect(first.total).toBe(13);
    expect(first.items).toHaveLength(10);
    const second = await service.query({ action: 'session.open', page: 2, pageSize: 10 });
    expect(second.items).toHaveLength(3);
  });

  it('pool 为 null 且内存缓冲显式关闭：record no-op，query 返回空页', async () => {
    const service = makeService(null, false);
    await service.record({ actor: 'u-1', scope: 'user', action: 'x', status: 'success' });
    const page = await service.query({});
    expect(page).toEqual({ items: [], total: 0, page: 1, pageSize: 20 });
  });
});

describe('AuditService 生产化：脱敏 / 保留清理', () => {
  it('payload 递归脱敏且不改原对象', async () => {
    const pool = new FakePool();
    const service = makeService(pool);
    const payload = {
      model: 'dsh-default',
      Authorization: 'Bearer leak',
      nested: { token: 'leak', password: 'p', apiKey: 'k', safe: 'ok' },
    };
    await service.record({ actor: 'u-1', scope: 'user', action: 'session.open', status: 'success', payload });

    const stored = pool.rows[0]?.payload as Record<string, unknown>;
    expect(stored.Authorization).toBe('[REDACTED]');
    expect((stored.nested as Record<string, unknown>).token).toBe('[REDACTED]');
    expect((stored.nested as Record<string, unknown>).safe).toBe('ok');
    expect(payload.nested.token).toBe('leak');
  });

  it('sanitizeAuditPayload 不改入参，超深对象截断', () => {
    const source = { a: { b: { c: { d: { e: 'deep' } } } } };
    const out = sanitizeAuditPayload(source, ['token']);
    expect(out).not.toBe(source);
    expect(JSON.stringify(out)).toContain('[TRUNCATED]');
  });

  it('prune 按 retentionDays 删除旧行并返回数量', async () => {
    const pool = new FakePool();
    const service = makeService(pool);
    pool.rows.push({ id: 'old', ts: '2000-01-01T00:00:00.000Z' });
    pool.rows.push({ id: 'new', ts: new Date().toISOString() });
    const deleted = await service.prune(30);
    expect(deleted).toBe(1);
    expect(pool.rows.map((r) => r.id)).toEqual(['new']);
  });

  it('CR-017 retentionDays=0 明确 no-op：不发 DELETE，返回 0', async () => {
    const pool = new FakePool();
    const service = makeService(pool);
    pool.rows.push({ id: 'old', ts: '2000-01-01T00:00:00.000Z' });
    const deleted = await service.prune(0);
    expect(deleted).toBe(0);
    expect(pool.calls.some((c) => c.text.trimStart().startsWith('DELETE'))).toBe(false);
    expect(pool.rows.map((r) => r.id)).toEqual(['old']);
  });

  it('CR-017 未启 PG（pool=null）：prune no-op 返回 0', async () => {
    const service = makeService(null);
    await expect(service.prune(30)).resolves.toBe(0);
  });
});
