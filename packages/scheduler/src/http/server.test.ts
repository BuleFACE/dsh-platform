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

  it('/healthz 不鉴权；受保护端点缺 token 返回 401；带 token 返回 200', async () => {
    const config = makeConfig();
    const mock = new MockK8s();
    const store = new StateStore(config.k8s.statePath);
    const audit = new AuditLog('');
    const pool = new PoolService({ config, k8s: mock, store, audit });
    server = createServer({ config, pool, audit });

    await new Promise((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server!.address() as { port: number }).port;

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
});
