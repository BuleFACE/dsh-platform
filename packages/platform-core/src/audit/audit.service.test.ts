import { describe, expect, it } from 'vitest';
import type { PlatformConfig } from '../config/config.loader.js';
import type { PgPoolLike, PgQueryRow } from './pg-pool.js';
import { AuditService } from './audit.service.js';

/** 内存 fake pool：参数化条件按列名解析，覆盖审计服务用到的全部过滤/分页 */
class FakePool implements PgPoolLike {
  rows: Array<Record<string, unknown>> = [];
  calls: Array<{ text: string; params: unknown[] }> = [];
  failNext = false;

  async query(text: string, params: unknown[] = []): Promise<{ rows: PgQueryRow[] }> {
    this.calls.push({ text, params });
    if (this.failNext) throw new Error('pg down');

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

function makeService(pool: PgPoolLike | null, memoryEnabled = true): AuditService {
  const config = {
    audit: {
      ingestToken: '',
      adminToken: '',
      memory: { enabled: memoryEnabled, capacity: 1000 },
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

  it('写入失败降级：不抛异常、不阻断主流程', async () => {
    const pool = new FakePool();
    pool.failNext = true;
    const service = makeService(pool);
    await expect(
      service.record({ actor: 'u-1', scope: 'user', action: 'session.turn', status: 'failure' }),
    ).resolves.toBeUndefined();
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
