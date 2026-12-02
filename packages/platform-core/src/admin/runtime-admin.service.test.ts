import { describe, expect, it, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EngineAdapter, SessionHandle } from '@dsh/shared';
import type { PlatformConfig } from '../config/config.loader.js';
import type { AuditService } from '../audit/audit.service.js';
import { RuntimeAdminService } from './runtime-admin.service.js';
import { ReleaseInfoService, extractImageTag } from './release-info.service.js';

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

function makeReleaseHarness(opts: {
  env?: Record<string, string | undefined>;
  files?: Record<string, string>;
  deploymentImage?: (namespace: string, name: string) => Promise<string | null>;
}): ReleaseInfoService {
  const files = opts.files ?? {};
  return new ReleaseInfoService({
    env: opts.env ?? {},
    readFile: (path) => (Object.prototype.hasOwnProperty.call(files, path) ? files[path]! : null),
    deploymentImage: opts.deploymentImage ?? (async () => null),
  });
}

describe('ReleaseInfoService 版本信息降级（B27-I08）', () => {
  it('清单缺失、Deployment 不可达、env 为空 → imageTags/builds 均为 null，不抛 500', async () => {
    const h = makeReleaseHarness({ deploymentImage: async () => null });
    const info = await h.describe();
    expect(info.imageTags).toBeNull();
    expect(info.builds).toBeNull();
  });

  it('Deployment 读取抛错 → 降级 null，不向接口冒泡', async () => {
    const h = makeReleaseHarness({
      deploymentImage: async () => {
        throw new Error('k8s 403 Forbidden');
      },
    });
    await expect(h.describe()).resolves.toEqual({ imageTags: null, builds: null });
  });

  it('发布清单（flat imageTags/builds）→ 返回三组件 tag 与 gitSha', async () => {
    const manifest = [
      'imageTags:',
      '  platform-core: v17',
      '  engine-bridge: v17',
      '  portal: v3',
      'builds:',
      '  gitSha: abc1234567890',
    ].join('\n');
    const h = makeReleaseHarness({ files: { 'deploy/releases/latest.yaml': manifest } });

    const info = await h.describe();

    expect(info.imageTags).toEqual({ 'platform-core': 'v17', 'engine-bridge': 'v17', portal: 'v3' });
    expect(info.builds).toEqual({ gitSha: 'abc1234567890' });
  });

  it('清单缺失 → 兜底读 Deployment 镜像 tag；gitSha 取环境变量', async () => {
    const images: Record<string, string> = {
      'platform-core': '192.168.66.10:30002/myapps/platform-core:24-gitee-12',
      'engine-bridge': '192.168.66.10:30002/myapps/dsh-engine-bridge:24c-20261202',
      portal: '192.168.66.10:30002/myapps/portal:25-gitee-v3',
    };
    const h = makeReleaseHarness({
      env: { GIT_SHA: 'deadbeef' },
      deploymentImage: async (_namespace, name) => images[name] ?? null,
    });

    const info = await h.describe();

    expect(info.imageTags).toEqual({
      'platform-core': '24-gitee-12',
      'engine-bridge': '24c-20261202',
      portal: '25-gitee-v3',
    });
    expect(info.builds).toEqual({ gitSha: 'deadbeef' });
  });

  it('清单内容损坏 → 不抛错，回落 Deployment 来源', async () => {
    const h = makeReleaseHarness({
      files: { 'deploy/releases/latest.yaml': ': this is : not: valid: yaml: [' },
      deploymentImage: async (_namespace, name) => (name === 'portal' ? 'portal:v9' : null),
    });

    const info = await h.describe();

    expect(info.imageTags).toEqual({ 'platform-core': null, 'engine-bridge': null, portal: 'v9' });
    expect(info.builds).toBeNull();
  });

  it('extractImageTag 剥离 registry/repo 与 digest，无 tag 返回 null', () => {
    expect(extractImageTag('192.168.66.10:30002/myapps/portal:25-gitee-v3')).toBe('25-gitee-v3');
    expect(extractImageTag('nginx:1.25@sha256:abcdef')).toBe('1.25');
    expect(extractImageTag('myapps/no-tag')).toBeNull();
  });
});
