import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { EngineError } from '@dsh/shared';
import type { AuditService } from '../audit/audit.service.js';
import type { AuditEventInput } from '../audit/audit.types.js';
import { AuditingResolver } from './resolver-audit.js';
import { SchedulerResolver, StaticResolver, createResolver } from './resolver.js';

interface SchedulerRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
  token?: string;
}

function startFakeScheduler(opts: { failStatus?: number; queueFull?: boolean; pending?: number; rateLimited?: boolean } = {}): Promise<{ url: string; requests: SchedulerRequest[]; close: () => Promise<void> }> {
  const requests: SchedulerRequest[] = [];
  let pendingLeft = opts.pending ?? 0;
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ method: req.method ?? 'GET', path: req.url ?? '', body, token: req.headers['x-scheduler-token'] as string | undefined });
      if (req.url === '/v1/allocate') {
        if (pendingLeft > 0) {
          pendingLeft -= 1;
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'SESSION_RESTORE_PENDING', message: '归档恢复中' } }));
          return;
        }
        if (opts.queueFull) {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'POOL_QUEUE_FULL', retryAfterSeconds: 30, message: 'queue full' } }));
          return;
        }
        if (opts.rateLimited) {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'RATE_LIMITED', retryAfterSeconds: 5, message: 'too many allocates' } }));
          return;
        }
        if (opts.failStatus) {
          res.writeHead(opts.failStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'POC_EXHAUSTED', message: 'no ready pod' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ sessionId: body.sessionId, pod: 'warmpool-3', engineUrl: 'http://10.42.0.10:8100', created: false, workspaceGeneration: 7 }));
        return;
      }
      if (req.url === '/v1/release') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (/^\/v1\/sessions\/[^/]+\/busy$/.test(req.url ?? '')) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

const servers: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
});

describe('EngineResolver', () => {
  it('static：直接返回配置 baseUrl，release 为空操作', async () => {
    const resolver = new StaticResolver('http://bridge:8100');
    const resolved = await resolver.resolve({ sessionId: 's-1' });
    expect(resolved.engineUrl).toBe('http://bridge:8100');
    await expect(resolver.release('s-1')).resolves.toBeUndefined();
  });

  it('scheduler：allocate 取 engineUrl，携带 X-Scheduler-Token；release 回调调度器', async () => {
    const scheduler = await startFakeScheduler();
    servers.push(scheduler);
    const resolver = new SchedulerResolver({ url: scheduler.url, token: 't-123', timeoutMs: 1000 });

    const resolved = await resolver.resolve({ sessionId: 's-9', userId: 'u-1', affinity: 'warm' });
    expect(resolved).toMatchObject({ engineUrl: 'http://10.42.0.10:8100', pod: 'warmpool-3', created: false });

    const allocate = scheduler.requests.find((r) => r.path === '/v1/allocate');
    expect(allocate?.token).toBe('t-123');
    expect(allocate?.body).toMatchObject({ sessionId: 's-9', userId: 'u-1', affinity: 'warm' });

    await resolver.release('s-9');
    const release = scheduler.requests.find((r) => r.path === '/v1/release');
    expect(release?.token).toBe('t-123');
    expect(release?.body).toEqual({ sessionId: 's-9' });
  });

  it('scheduler：allocate 5xx → ENGINE_UNAVAILABLE（retryable）', async () => {
    const scheduler = await startFakeScheduler({ failStatus: 503 });
    servers.push(scheduler);
    const resolver = new SchedulerResolver({ url: scheduler.url, token: 't', timeoutMs: 1000 });
    await expect(resolver.resolve({ sessionId: 's-1' })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE', retryable: true });
  });

  it('scheduler：429 POOL_QUEUE_FULL → 映射 retryAfterSeconds 的可读错误，不无限重试', async () => {
    const scheduler = await startFakeScheduler({ queueFull: true });
    servers.push(scheduler);
    const resolver = new SchedulerResolver({ url: scheduler.url, token: 't', timeoutMs: 1000 });

    const err = await resolver.resolve({ sessionId: 's-q', userId: 'u-1' }).catch((e) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect(err).toMatchObject({ code: 'POOL_QUEUE_FULL', retryable: true, retryAfterSeconds: 30 });
    expect(err.message).toContain('30');

    const allocate = scheduler.requests.find((r) => r.path === '/v1/allocate');
    expect(allocate?.body).toMatchObject({ sessionId: 's-q', userId: 'u-1' });
  });

  it('IMP-30：429 非排队满额码（RATE_LIMITED）→ ENGINE_UNAVAILABLE，不归 POOL_QUEUE_FULL', async () => {
    const scheduler = await startFakeScheduler({ rateLimited: true });
    servers.push(scheduler);
    const resolver = new SchedulerResolver({ url: scheduler.url, token: 't', timeoutMs: 1000 });

    const err = await resolver.resolve({ sessionId: 's-rate' }).catch((e) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect(err.code).toBe('ENGINE_UNAVAILABLE');
    expect(err.code).not.toBe('POOL_QUEUE_FULL');
    expect(err.message).toContain('429');
    expect(err.retryable).toBe(true);
  });

  it('scheduler：429 SESSION_RESTORE_PENDING 有界重试，恢复完成后返回 engineUrl 与 workspaceGeneration', async () => {
    const scheduler = await startFakeScheduler({ pending: 2 });
    servers.push(scheduler);
    const resolver = new SchedulerResolver({
      url: scheduler.url,
      token: 't',
      timeoutMs: 1000,
      restoreRetryIntervalMs: 1,
      restoreMaxAttempts: 5,
      sleep: async () => {},
    });

    const resolved = await resolver.resolve({ sessionId: 's-restore', userId: 'u-1' });
    expect(resolved.engineUrl).toBe('http://10.42.0.10:8100');
    expect(resolved.workspaceGeneration).toBe(7);

    const allocates = scheduler.requests.filter((r) => r.path === '/v1/allocate');
    expect(allocates).toHaveLength(3); // 2 次 pending + 1 次成功
  });

  it('scheduler：SESSION_RESTORE_PENDING 超上限 → ENGINE_UNAVAILABLE（不归 POOL_QUEUE_FULL，retryable=false）', async () => {
    const scheduler = await startFakeScheduler({ pending: 100 });
    servers.push(scheduler);
    const resolver = new SchedulerResolver({
      url: scheduler.url,
      token: 't',
      timeoutMs: 1000,
      restoreRetryIntervalMs: 1,
      restoreMaxAttempts: 3,
      sleep: async () => {},
    });

    const err = await resolver.resolve({ sessionId: 's-pend' }).catch((e) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect(err).toMatchObject({ code: 'ENGINE_UNAVAILABLE', retryable: false });
    expect(err.code).not.toBe('POOL_QUEUE_FULL');
    expect(err.message).toContain('SESSION_RESTORE_PENDING');

    const allocates = scheduler.requests.filter((r) => r.path === '/v1/allocate');
    expect(allocates).toHaveLength(3);
  });

  it('scheduler：markBusy 回调 /v1/sessions/{sid}/busy，true/false 与 token 正确', async () => {
    const scheduler = await startFakeScheduler();
    servers.push(scheduler);
    const resolver = new SchedulerResolver({ url: scheduler.url, token: 't-123', timeoutMs: 1000 });

    await resolver.markBusy('s-9', true, 120);
    await resolver.markBusy('s-9', false);

    const busyCalls = scheduler.requests.filter((r) => /\/busy$/.test(r.path));
    expect(busyCalls).toHaveLength(2);
    expect(busyCalls[0]).toMatchObject({ method: 'POST', body: { busy: true, ttlSeconds: 120 }, token: 't-123' });
    expect(busyCalls[1]).toMatchObject({ method: 'POST', body: { busy: false }, token: 't-123' });
  });

  it('static：markBusy 为空操作', async () => {
    const resolver = new StaticResolver('http://bridge:8100');
    await expect(resolver.markBusy('s-1', true)).resolves.toBeUndefined();
    await expect(resolver.markBusy('s-1', false)).resolves.toBeUndefined();
  });

  it('createResolver 按配置产出 static / scheduler', () => {
    const staticResolver = createResolver({ resolver: 'static', baseUrl: 'http://b:1', schedulerUrl: '', schedulerToken: '', timeoutMs: 1000 });
    expect(staticResolver.kind).toBe('static');
    const schedulerResolver = createResolver({ resolver: 'scheduler', baseUrl: '', schedulerUrl: 'http://s:2', schedulerToken: 'x', timeoutMs: 1000 });
    expect(schedulerResolver.kind).toBe('scheduler');
  });

  it('scheduler 响应缺 engineUrl → PROTOCOL_ERROR', async () => {
    const server: Server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ sessionId: 's-1' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const resolver = new SchedulerResolver({ url: `http://127.0.0.1:${port}`, token: '', timeoutMs: 1000 });
    await expect(resolver.resolve({ sessionId: 's-1' })).rejects.toBeInstanceOf(EngineError);
    server.close();
  });

  it('AuditingResolver 记录 allocate/release 成功审计', async () => {
    const server: Server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ engineUrl: 'http://engine-7:8080', pod: 'pool-7' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const inner = new SchedulerResolver({ url: `http://127.0.0.1:${port}`, token: '', timeoutMs: 1000 });

    const records: AuditEventInput[] = [];
    const audit = { record: async (r: AuditEventInput) => { records.push(r); } } as unknown as AuditService;
    const audited = new AuditingResolver(inner, audit);

    const resolved = await audited.resolve({ sessionId: 's-audit' });
    expect(resolved.engineUrl).toBe('http://engine-7:8080');
    await audited.release('s-audit');

    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ action: 'scheduler.allocate', status: 'success', sessionId: 's-audit', resourceType: 'engine-instance' });
    expect(records[1]).toMatchObject({ action: 'scheduler.release', status: 'success', sessionId: 's-audit' });
    expect(typeof records[0].latencyMs).toBe('number');
    server.close();
  });

  it('AuditingResolver 记录 scheduler.busy 成功审计', async () => {
    const server: Server = createServer((req, res) => {
      res.writeHead(204);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const inner = new SchedulerResolver({ url: `http://127.0.0.1:${port}`, token: '', timeoutMs: 1000 });

    const records: AuditEventInput[] = [];
    const audit = { record: async (r: AuditEventInput) => { records.push(r); } } as unknown as AuditService;
    const audited = new AuditingResolver(inner, audit);

    await audited.markBusy('s-busy', true);
    await audited.markBusy('s-busy', false);

    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ action: 'scheduler.busy', status: 'success', sessionId: 's-busy', payload: { busy: true } });
    expect(records[1]).toMatchObject({ action: 'scheduler.busy', status: 'success', sessionId: 's-busy', payload: { busy: false } });
    server.close();
  });

  it('AuditingResolver 内层失败时记录 failure 审计并抛出', async () => {
    const server: Server = createServer((_req, res) => {
      res.writeHead(500);
      res.end('boom');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const inner = new SchedulerResolver({ url: `http://127.0.0.1:${port}`, token: '', timeoutMs: 1000 });

    const records: AuditEventInput[] = [];
    const audit = { record: async (r: AuditEventInput) => { records.push(r); } } as unknown as AuditService;
    const audited = new AuditingResolver(inner, audit);

    await expect(audited.resolve({ sessionId: 's-err' })).rejects.toBeInstanceOf(EngineError);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ action: 'scheduler.allocate', status: 'failure', sessionId: 's-err' });
    server.close();
  });
});
