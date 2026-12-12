import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PlatformConfig } from '../config/config.loader.js';
import type { PgPoolLike, PgQueryRow } from './pg-pool.js';
import { AUDIT_EVENTS_DDL } from './migrations/schema.js';
import {
  AuditService,
  resolveAuditActor,
  resolveAuditPrincipal,
  sanitizeAuditPayload,
} from './audit.service.js';
import { formatAuditActor, parseAuditActor, principalFromActor } from './audit.types.js';

/** 内存 fake pool：参数化条件按列名解析，覆盖审计服务用到的全部过滤/分页 */
class FakePool implements PgPoolLike {
  rows: Array<Record<string, unknown>> = [];
  calls: Array<{ text: string; params: unknown[] }> = [];
  /** 剩余抛错次数：>0 时每次 query 抛错并递减，模拟 PG 抖动后恢复 */
  failTimes = 0;
  /** failTimes>0 时抛出的错误；默认普通抖动，可传 `{ code: '42703' }` 模拟列缺失等 PG 错误 */
  failError?: unknown;

  async query(text: string, params: unknown[] = []): Promise<{ rows: PgQueryRow[] }> {
    this.calls.push({ text, params });
    if (this.failTimes > 0) {
      this.failTimes -= 1;
      throw this.failError ?? new Error('pg down');
    }

    if (text.trimStart().startsWith('INSERT')) {
      const [ts, actor, scope, action, resource_type, resource_id, request_id, session_id, status, latency_ms, payload, org_id] = params;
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
        // B35-I05：org_id 是第 12 参（追加在末尾，$1..$11 位置口径不变）
        org_id: org_id ?? null,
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
    const eqCols = ['actor', 'action', 'session_id', 'resource_type', 'org_id'];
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

describe('B29-I07 审计主体（payload.principal + actor 前缀）', () => {
  it('formatAuditActor：type:id；空 id 退 unknown；非法 type 落 system', () => {
    expect(formatAuditActor({ type: 'agent', id: 'agt_x' })).toBe('agent:agt_x');
    expect(formatAuditActor({ type: 'user', id: ' u-1 ' })).toBe('user:u-1');
    expect(formatAuditActor({ type: 'agent', id: '   ' })).toBe('agent:unknown');
    expect(formatAuditActor({ type: 'nope' as never, id: 'x' })).toBe('system:x');
  });

  it('parseAuditActor：只认 <type>:<id>', () => {
    expect(parseAuditActor('agent:agt_x')).toEqual({ type: 'agent', id: 'agt_x' });
    expect(parseAuditActor('service:facade')).toEqual({ type: 'service', id: 'facade' });
    // 老口径一律不是合法前缀串
    expect(parseAuditActor('u-1')).toBeNull();
    expect(parseAuditActor('platform')).toBeNull();
    expect(parseAuditActor('user:')).toBeNull();
    expect(parseAuditActor(':x')).toBeNull();
    expect(parseAuditActor('nope:x')).toBeNull();
    // id 里允许再有冒号（比如 `agent:org:agt_x` 这种带组织的 id）
    expect(parseAuditActor('agent:org-1:agt_x')).toEqual({ type: 'agent', id: 'org-1:agt_x' });
  });

  it('principalFromActor：老 actor 兼容归一', () => {
    expect(principalFromActor('platform')).toEqual({ type: 'system', id: 'platform' });
    expect(principalFromActor('u-1')).toEqual({ type: 'user', id: 'u-1' });
    expect(principalFromActor('agent:agt_x')).toEqual({ type: 'agent', id: 'agt_x' });
    expect(principalFromActor('')).toEqual({ type: 'system', id: 'unknown' });
    expect(principalFromActor(undefined)).toEqual({ type: 'system', id: 'unknown' });
  });

  it('resolveAuditPrincipal 优先级：入参 principal > payload.principal > actor 推导', () => {
    const payloadPrincipal = { principal: { type: 'user', id: 'from-payload' } };
    expect(
      resolveAuditPrincipal({
        principal: { type: 'agent', id: 'agt_x' },
        actor: 'user:u-1',
        payload: payloadPrincipal,
      }),
    ).toEqual({ type: 'agent', id: 'agt_x' });
    expect(resolveAuditPrincipal({ actor: 'u-1', payload: payloadPrincipal })).toEqual({
      type: 'user',
      id: 'from-payload',
    });
    expect(resolveAuditPrincipal({ actor: 'agent:agt_x' })).toEqual({ type: 'agent', id: 'agt_x' });
    // payload 里的脏主体不算数，回落到 actor
    expect(resolveAuditPrincipal({ actor: 'agent:agt_x', payload: { principal: 'garbage' } })).toEqual({
      type: 'agent',
      id: 'agt_x',
    });
  });

  it('resolveAuditActor：显式 actor 原样保留，缺省才由主体推导', () => {
    expect(resolveAuditActor({ actor: ' u-1 ' })).toBe('u-1');
    expect(resolveAuditActor({ actor: 'platform' })).toBe('platform');
    expect(resolveAuditActor({ principal: { type: 'agent', id: 'agt_x' } })).toBe('agent:agt_x');
    expect(resolveAuditActor({ actor: 'agent:agt_x' })).toBe('agent:agt_x');
    expect(resolveAuditActor({})).toBe('system:unknown');
  });

  it('record 带 principal → actor=agent:agt_x，payload.principal 落库', async () => {
    const pool = new FakePool();
    const service = makeService(pool);
    await service.record({
      principal: { type: 'agent', id: 'agt_x', executorId: 'pod:butler', homeId: 'home-1' },
      scope: 'assistant',
      action: 'butler.wake',
      status: 'success',
    });
    const stored = pool.rows[0]!;
    expect(stored.actor).toBe('agent:agt_x');
    expect(stored.payload).toEqual({
      principal: { type: 'agent', id: 'agt_x', executorId: 'pod:butler', homeId: 'home-1' },
    });
  });

  it('record 只给老 actor → actor 不变，主体从 actor 归一进 payload', async () => {
    const pool = new FakePool();
    const service = makeService(pool);
    await service.record({ actor: 'u-1', scope: 'user', action: 'session.open', status: 'success' });
    await service.record({ actor: 'platform', scope: 'platform', action: 'config.reload', status: 'success' });
    expect(pool.rows[0]!.actor).toBe('u-1');
    expect(pool.rows[0]!.payload).toEqual({ principal: { type: 'user', id: 'u-1' } });
    expect(pool.rows[1]!.payload).toEqual({ principal: { type: 'system', id: 'platform' } });
  });

  it('payload 已带主体时不覆盖；入参 principal 优先且覆盖', async () => {
    const pool = new FakePool();
    const service = makeService(pool);
    await service.record({
      actor: 'agent:agt_x',
      scope: 'assistant',
      action: 'tool.call',
      status: 'success',
      payload: { tool: 'schedule.create', principal: { type: 'user', id: 'u-9' } },
    });
    await service.record({
      actor: 'agent:agt_x',
      scope: 'assistant',
      action: 'tool.call',
      status: 'success',
      principal: { type: 'agent', id: 'agt_x' },
      payload: { tool: 'schedule.create', principal: { type: 'user', id: 'u-9' } },
    });
    expect(pool.rows[0]!.payload).toEqual({
      tool: 'schedule.create',
      principal: { type: 'user', id: 'u-9' },
    });
    expect(pool.rows[1]!.payload).toEqual({ tool: 'schedule.create', principal: { type: 'agent', id: 'agt_x' } });
  });

  it('主体与脱敏共存：payload 里的 token 仍被脱敏，主体保留', async () => {
    const pool = new FakePool();
    const service = makeService(pool);
    await service.record({
      principal: { type: 'agent', id: 'agt_x' },
      scope: 'assistant',
      action: 'tool.call',
      status: 'failure',
      payload: { token: 'leak', nested: { apiKey: 'leak' } },
    });
    const stored = pool.rows[0]!.payload as Record<string, unknown>;
    expect(stored.token).toBe('[REDACTED]');
    expect((stored.nested as Record<string, unknown>).apiKey).toBe('[REDACTED]');
    expect(stored.principal).toEqual({ type: 'agent', id: 'agt_x' });
  });

  it('未启 PG 的内存缓冲也带主体，query 查得到', async () => {
    const service = makeService(null);
    await service.record({ principal: { type: 'agent', id: 'agt_mem' }, scope: 'assistant', action: 'wake', status: 'success' });
    const page = await service.query({ action: 'wake' });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]!.actor).toBe('agent:agt_mem');
    expect(page.items[0]!.payload).toEqual({ principal: { type: 'agent', id: 'agt_mem' } });
  });

  it('降级缓冲里的事件同样带主体（PG 抖动后可查、恢复后补写）', async () => {
    const pool = new FakePool();
    const service = makeService(pool);
    pool.failTimes = 1;
    await service.record({ principal: { type: 'agent', id: 'agt_d' }, scope: 'assistant', action: 'wake', status: 'success' });
    expect(service.degradedBufferSize).toBe(1);
    const page = await service.query({ action: 'wake' });
    expect(page.items[0]!.actor).toBe('agent:agt_d');
    expect(page.items[0]!.payload).toEqual({ principal: { type: 'agent', id: 'agt_d' } });

    // PG 恢复后补写：一次干净写入会触发 backfill（补写在本次写入之后，故行序是新的在前）
    await service.record({ principal: { type: 'agent', id: 'agt_d2' }, scope: 'assistant', action: 'wake', status: 'success' });
    expect(service.degradedBufferSize).toBe(0);
    expect(pool.rows.map((r) => r.actor)).toEqual(['agent:agt_d2', 'agent:agt_d']);
  });

  it('B35-I05：显式 orgId 落 org_id（第 12 参），可查可过滤', async () => {
    const pool = new FakePool();
    const service = makeService(pool);
    await service.record({ actor: 'u-1', scope: 'user', action: 'org.create', status: 'success', orgId: 'org-1' });

    const insert = pool.calls.filter((c) => c.text.trimStart().startsWith('INSERT'));
    expect(insert).toHaveLength(1);
    expect(insert[0]!.params).toHaveLength(12);
    expect(insert[0]!.params[11]).toBe('org-1');
    expect(pool.rows[0]!.org_id).toBe('org-1');

    const page = await service.query({ orgId: 'org-1' });
    expect(page.total).toBe(1);
    expect(page.items[0]!.orgId).toBe('org-1');
  });

  it('B35-I05：未显式给 orgId → 写 NULL，不从 payload / 配置推断', async () => {
    // makeService 的 config 里没有 org 段：若实现仍去读 config.org.orgId 这里会直接抛
    const pool = new FakePool();
    const service = makeService(pool);
    await service.record({
      actor: 'u-1',
      scope: 'user',
      action: 'session.open',
      status: 'success',
      payload: { orgId: 'org-from-payload', org_id: 'org-from-payload-2' },
    });

    const insert = pool.calls.filter((c) => c.text.trimStart().startsWith('INSERT'));
    expect(insert[0]!.params[11]).toBeNull();
    expect(pool.rows[0]!.org_id).toBeNull();
    // payload 原样保留（不删不改），只是不拿它当 org_id
    expect(pool.rows[0]!.payload).toMatchObject({ orgId: 'org-from-payload', org_id: 'org-from-payload-2' });
    expect(pool.rows[0]!.org_id).not.toBe('org-from-payload');
  });

  it('B35-I05：org_id 列缺失（42703）不静默兜底，照既有降级缓冲语义处理', async () => {
    const pool = new FakePool();
    const service = makeService(pool);
    pool.failTimes = 1;
    pool.failError = Object.assign(new Error('column "org_id" of relation "audit_events" does not exist'), { code: '42703' });
    await service.record({ actor: 'u-1', scope: 'user', action: 'org.create', status: 'success', orgId: 'org-1' });

    // 没有「去掉 org_id 再来一次」的第二次 INSERT：错误如实上抛，不静默降级
    expect(pool.calls.filter((c) => c.text.trimStart().startsWith('INSERT'))).toHaveLength(1);
    expect(service.degradedFailureCount).toBe(1);
    expect(service.degradedBufferSize).toBe(1);
    // 降级缓冲里的事件仍带 orgId，PG 恢复后补写不丢组织维度
    const page = await service.query({ action: 'org.create' });
    expect(page.items[0]!.orgId).toBe('org-1');
  });
});

/**
 * B35-I05 判据 5 + 8：`AUDIT_EVENTS_DDL`（运行时建表口径，migrate.ts 只执行它、不读 .sql）
 * 与 002 迁移的 org_id 定义防漂移。
 *
 * 只比 **列名 / 列类型 / 可空性**，不做全文逐字比对——DDL 是整表 CREATE、002 是 ALTER TABLE，
 * 文本本就不同（见 issue #373 判据 5）。两份定义一旦分叉，本用例就红。
 */
describe('B35-I05 AUDIT_EVENTS_DDL ⇄ 002_audit_org_id.up.sql 防漂移', () => {
  const upSql = readFileSync(path.join(__dirname, 'migrations', '002_audit_org_id.up.sql'), 'utf8');

  /** 取真正声明列的那一行；跳过 `--` 注释行，避免把文件头的契约注释当成定义 */
  const columnLine = (text: string): string =>
    text.split('\n').find((line) => !line.trimStart().startsWith('--') && /\borg_id\b/i.test(line)) ?? '';

  it('DDL 含 org_id，且类型/可空性与 002 的 ALTER 一致', () => {
    expect(AUDIT_EVENTS_DDL).toMatch(/\borg_id\b/);
    expect(upSql).toMatch(/ALTER\s+TABLE\s+audit_events\s+ADD\s+COLUMN\s+(IF\s+NOT\s+EXISTS\s+)?org_id/i);

    const ddlLine = columnLine(AUDIT_EVENTS_DDL);
    const sqlLine = columnLine(upSql);
    expect(ddlLine, 'AUDIT_EVENTS_DDL 里找不到 org_id 列定义').not.toBe('');
    expect(sqlLine, '002 迁移里找不到 org_id 的 ALTER 定义').not.toBe('');

    // 列类型一致：两边都是 TEXT
    expect(ddlLine).toMatch(/org_id\s+TEXT\b/i);
    expect(sqlLine).toMatch(/org_id\s+TEXT\b/i);
    // 可空性一致：两边都不带 NOT NULL（org_id 可空、历史行留 NULL 不回填）
    expect(ddlLine).not.toMatch(/org_id\s+TEXT[^,]*NOT\s+NULL/i);
    expect(sqlLine).not.toMatch(/org_id\s+TEXT[^,]*NOT\s+NULL/i);
  });

  it('DDL 里 org_id 列位于 payload 之后（新库列序与老库 ALTER 追加末尾对齐）', () => {
    const lines = AUDIT_EVENTS_DDL.split('\n');
    const payloadIdx = lines.findIndex((line) => /^\s*payload\s+JSONB/i.test(line));
    const orgIdx = lines.findIndex((line) => /^\s*org_id\s+TEXT/i.test(line));
    expect(payloadIdx).toBeGreaterThan(-1);
    expect(orgIdx).toBeGreaterThan(payloadIdx);
  });
});
