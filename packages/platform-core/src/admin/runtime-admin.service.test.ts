import { describe, expect, it, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EngineAdapter, SessionHandle } from '@dsh/shared';
import type { PlatformConfig } from '../config/config.loader.js';
import type { AuditService } from '../audit/audit.service.js';
import { RuntimeAdminService } from './runtime-admin.service.js';

function makeConfig(overrides: { resolver: string; schedulerUrl: string }): PlatformConfig {
  return {
    app: { env: 'local', name: 'dsh-platform' },
    engine: {
      adapter: 'dsh-bridge',
      resolver: overrides.resolver,
      baseUrl: 'http://127.0.0.1:8100',
      schedulerUrl: overrides.schedulerUrl,
      schedulerToken: '',
      timeoutMs: 1000,
      stream: { heartbeatMs: 15000, idleTimeoutMs: 120000 },
      session: { reusePolicy: 'warm-pool' },
      workspaceRoot: '/workspace',
      paths: { openSession: '/v1/sessions', stream: '/v1/sessions/:id/turns', closeSession: '/v1/sessions/:id' },
    },
  } as unknown as PlatformConfig;
}

interface Harness {
  service: RuntimeAdminService;
  closeCalls: string[];
  auditRecords: Array<{ action: string; status: string; payload?: Record<string, unknown> }>;
  handle: SessionHandle;
}

function makeHarness(resolver: string, schedulerUrl: string): Harness {
  const handle: SessionHandle = {
    sessionId: 's-admin-1',
    engineRef: 'mock://s-admin-1',
    userId: 'u1',
    status: 'ready',
    createdAt: new Date().toISOString(),
  };
  const handles = new Map<string, SessionHandle>([[handle.sessionId, handle]]);
  const closeCalls: string[] = [];
  const auditRecords: Array<{ action: string; status: string; payload?: Record<string, unknown> }> = [];

  const adapter = {
    kind: 'stub',
    capabilities: { streaming: true, toolCall: true, cancel: false, resume: true, multiTurn: true },
    async openSession() {
      return handle;
    },
    async closeSession(h: SessionHandle) {
      closeCalls.push(h.sessionId);
    },
    async *streamTurn() {
      yield { type: 'stream.done', sessionId: handle.sessionId, text: 'x' };
    },
  } as unknown as EngineAdapter;

  const sessions = {
    getHandle: (id: string) => handles.get(id),
    dropHandle: (id: string) => handles.delete(id),
    listHandles: () => [...handles.values()],
  };

  const audit = {
    record: async (event: { action: string; status: string; payload?: Record<string, unknown> }) => {
      auditRecords.push({ action: event.action, status: event.status, payload: event.payload });
    },
  } as unknown as AuditService;

  const service = new RuntimeAdminService(makeConfig({ resolver, schedulerUrl }), adapter, sessions as never, audit);
  return { service, closeCalls, auditRecords, handle };
}

describe('RuntimeAdminService.forceRelease 三态（CR-021）', () => {
  let server: Server | undefined;
  let serverPort = 0;

  afterEach(() => {
    server?.close();
    server = undefined;
  });

  function startServer(status: number): Promise<void> {
    return new Promise((resolve) => {
      const srv = createServer((_req, res) => {
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: status < 400 }));
      });
      server = srv;
      srv.listen(0, '127.0.0.1', () => {
        serverPort = (srv.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  it('调度器确认释放（200）→ released，released=true，适配器 registry 条目摘除，审计 success', async () => {
    await startServer(200);
    const h = makeHarness('scheduler', `http://127.0.0.1:${serverPort}`);

    const result = await h.service.forceRelease('s-admin-1', 'admin-panel-force-release');

    expect(result.outcome).toBe('released');
    expect(result.released).toBe(true);
    expect(result.localDropped).toBe(true);
    expect(result.adapterDropped).toBe(true);
    expect(h.closeCalls).toEqual(['s-admin-1']);
    const outer = h.auditRecords.find((r) => r.action === 'admin.runtime.force-release');
    expect(outer?.status).toBe('success');
    expect(outer?.payload?.outcome).toBe('released');
  });

  it('调度器 404 幂等已回收 → released', async () => {
    await startServer(404);
    const h = makeHarness('scheduler', `http://127.0.0.1:${serverPort}`);

    const result = await h.service.forceRelease('s-admin-1');

    expect(result.outcome).toBe('released');
    expect(result.released).toBe(true);
    expect(h.closeCalls).toEqual(['s-admin-1']);
  });

  it('调度器不可达（死端口）→ local-only，released=false，本地/适配器已摘除，审计 failure', async () => {
    const h = makeHarness('scheduler', 'http://127.0.0.1:1');

    const result = await h.service.forceRelease('s-admin-1');

    expect(result.outcome).toBe('local-only');
    expect(result.released).toBe(false);
    expect(result.localDropped).toBe(true);
    // 适配器 registry 条目仍被 best-effort 摘除，避免陈旧条目指向漂移 Pod（CR-004）
    expect(result.adapterDropped).toBe(true);
    expect(h.closeCalls).toEqual(['s-admin-1']);
    const outer = h.auditRecords.find((r) => r.payload?.outcome !== undefined);
    expect(outer?.status).toBe('failure');
    expect(outer?.payload?.outcome).toBe('local-only');
    expect(result.scheduler.status).toBe('unreachable');
  });

  it('调度器 4xx 拒绝 → failed，released=false，审计 failure', async () => {
    await startServer(400);
    const h = makeHarness('scheduler', `http://127.0.0.1:${serverPort}`);

    const result = await h.service.forceRelease('s-admin-1');

    expect(result.outcome).toBe('failed');
    expect(result.released).toBe(false);
    expect(result.localDropped).toBe(true);
    expect(h.closeCalls).toEqual(['s-admin-1']);
    const outer = h.auditRecords.find((r) => r.action === 'admin.runtime.force-release');
    expect(outer?.status).toBe('failure');
    expect(outer?.payload?.outcome).toBe('failed');
    expect(result.scheduler.status).toBe('release-rejected');
  });

  it('static 解析无调度器槽位 → released（本地摘除 + 适配器摘除即完成动作）', async () => {
    const h = makeHarness('static', 'http://127.0.0.1:8200');

    const result = await h.service.forceRelease('s-admin-1');

    expect(result.outcome).toBe('released');
    expect(result.released).toBe(true);
    expect(result.scheduler.status).toBe('static-no-scheduler');
    expect(h.closeCalls).toEqual(['s-admin-1']);
  });

  it('空 sessionId → 抛 BadGatewayException', async () => {
    const h = makeHarness('static', '');
    await expect(h.service.forceRelease('   ')).rejects.toThrow();
  });
});
