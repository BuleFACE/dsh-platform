import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from './server.js';
import { StateStore } from '../store/state-store.js';
import { AuditLog } from '../audit/audit-log.js';
import { PoolService } from '../pool/pool-service.js';
import { MockK8s, makeConfig } from '../test-helpers.js';

describe('HTTP 鉴权与路由', () => {
  let server: ReturnType<typeof createServer> | null = null;

  afterEach(() => {
    server?.close();
    server = null;
  });

  function boot(config = makeConfig()): Promise<number> {
    const mock = new MockK8s();
    const store = new StateStore(config.k8s.statePath);
    const audit = new AuditLog('');
    const pool = new PoolService({ config, k8s: mock, store, audit });
    server = createServer({ config, pool, audit });
    return new Promise((resolve) => server!.listen(0, '127.0.0.1', () => {
      resolve((server!.address() as { port: number }).port);
    }));
  }

  it('/healthz 不鉴权；受保护端点缺 token 返回 401；带 token 返回 200', async () => {
    const port = await boot();

    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(health.status).toBe(200);
    const healthBody = await health.json();
    expect(healthBody.ok).toBe(true);

    const noToken = await fetch(`http://127.0.0.1:${port}/v1/status`);
    expect(noToken.status).toBe(401);

    const ok = await fetch(`http://127.0.0.1:${port}/v1/status`, {
      headers: { 'x-scheduler-token': 'test-token' },
    });
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.pool).toBeDefined();
    expect(Array.isArray(body.sessions)).toBe(true);
  });

  it('空串 token 请求返回 401', async () => {
    const port = await boot();
    const res = await fetch(`http://127.0.0.1:${port}/v1/status`, {
      headers: { 'x-scheduler-token': '' },
    });
    expect(res.status).toBe(401);
  });

  it('错误 token 返回 401', async () => {
    const port = await boot();
    const res = await fetch(`http://127.0.0.1:${port}/v1/status`, {
      headers: { 'x-scheduler-token': 'wrong-token' },
    });
    expect(res.status).toBe(401);
  });

  it('长度不等的 token 直接 401（不进入常量时间比较）', async () => {
    const port = await boot();
    const res = await fetch(`http://127.0.0.1:${port}/v1/status`, {
      headers: { 'x-scheduler-token': 'test-token-x' },
    });
    expect(res.status).toBe(401);
  });

  it('配置 token 为空时 fail-closed：带任何头一律 401', async () => {
    const port = await boot(makeConfig({ token: '' }));
    const res = await fetch(`http://127.0.0.1:${port}/v1/status`, {
      headers: { 'x-scheduler-token': 'test-token' },
    });
    expect(res.status).toBe(401);
  });
});
