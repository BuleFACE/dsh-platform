// 评审 A 探针 4（TS）：审计落库失败仍返回 accepted=条数；session.open 适配器抛错时无 failure 审计（I-13/I-14/I-17）。
import 'reflect-metadata';
import http = require('node:http');
import { Controller, Post, Req, Res, Module, Inject, RequestMethod, UnauthorizedException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { PLATFORM_CONFIG } from '../dist/config/config.module.js';
import { ENGINE_ADAPTER } from '../dist/engine/engine.module.js';
import { AUDIT_POOL } from '../dist/audit/audit.service.js';
import { AuditService } from '../dist/audit/audit.service.js';
import { SessionService } from '../dist/session/session.service.js';
import { FacadeController } from '../dist/facade/facade.controller.js';
import { AuditController } from '../dist/audit/audit.controller.js';
import { EngineError } from '@dsh/shared';

const FACADE_KEY = 'review-a-facade-key';
const INGEST_KEY = 'review-a-ingest';
const config: any = {
  app: { env: 'local', name: 'dsh-platform' },
  server: { host: '127.0.0.1', port: 39125, basePath: '/v1' },
  logging: { level: 'warn' },
  engine: { adapter: 'stub', resolver: 'static', baseUrl: 'http://127.0.0.1:8100', schedulerUrl: 'http://127.0.0.1:8200', schedulerToken: '', timeoutMs: 30000, stream: { heartbeatMs: 0, idleTimeoutMs: 120000 }, session: { reusePolicy: 'warm-pool' }, workspaceRoot: '/workspace', paths: { openSession: '/v1/sessions', stream: '/v1/sessions/:id/turns', closeSession: '/v1/sessions/:id' } },
  facade: { basePath: '/v1', models: [{ id: 'dsh-default', displayName: 'd', contextLength: 32768 }], toolCallMode: 'passthrough', apiKey: FACADE_KEY, warnings: [] },
  scheduler: { warmPool: { min: 0, max: 8 }, sessionPod: { idleTtlSeconds: 900 } },
  storage: { mongo: { uri: 'mongodb://127.0.0.1:27017/dsh', dbName: 'dsh' } },
  gateway: { mnemon: { endpoint: '', timeoutMs: 3000 }, mem0: { endpoint: '', apiKeyRef: '', timeoutMs: 3000 }, context: { maxMemory: 20, maxKnowledge: 10, maxRules: 20, maxValueChars: 2000 }, warnings: [] },
  mcp: { fragment: { hmacSecret: 'x' }, endpointWhitelist: ['mcp-hub'], tokenRefNamespaceWhitelist: ['mcp:hub:'], derivedTokenTtlMs: 1800000, warnings: [] },
  archive: { store: { type: 'local', localPath: './.archive-store', endpoint: '', bucket: '', accessKey: '', secretKey: '', secretRef: '', region: 'us-east-1', prefix: '' }, maxArchiveBytes: 209715200, retainedGenerations: 10, workspaceRoot: '/workspace', stateRoot: '/root/.dsh', internalToken: 'x', restoreRetryIntervalMs: 500, restoreMaxAttempts: 20, warnings: [] },
  audit: { pg: { enabled: true, url: 'postgres://127.0.0.1:5432/dsh', poolMax: 5 }, ingestToken: INGEST_KEY, adminToken: 'review-a-admin', allowNoAuth: false, warnings: [] },
};

// 适配器：openSession 一律抛 ENGINE_UNAVAILABLE，复现 open 失败路径
class OpenFailAdapter {
  async openSession(): Promise<never> { throw new EngineError('ENGINE_UNAVAILABLE', 'stub: openSession down', false); }
  async closeSession() {}
  async *streamTurn() { yield { type: 'stream.delta', text: 'x' }; }
}

// 失败池：INSERT/SELECT 一律拒绝
const failingPool: any = { query: async () => { throw new Error('ECONNREFUSED: pg 127.0.0.1:5432 down'); }, end: async () => {} };

class RecAudit extends AuditService {
  records: any[] = [];
  async record(input: any) { this.records.push(input); return super.record(input); }
}
const audit = new RecAudit(failingPool, config);
const adapter = new OpenFailAdapter();

@Module({
  providers: [
    { provide: PLATFORM_CONFIG, useValue: config },
    { provide: AUDIT_POOL, useValue: failingPool },
    { provide: ENGINE_ADAPTER, useValue: adapter },
    { provide: AuditService, useValue: audit },
    { provide: SessionService, useFactory: (a: any, s: any) => new SessionService(a, s), inject: [ENGINE_ADAPTER, AuditService] },
  ],
  controllers: [FacadeController, AuditController],
})
class ProbeModule {}

function httpReq(method: string, pathname: string, opts: { headers?: any; body?: any } = {}) {
  return new Promise((resolve) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const h: any = { ...(opts.headers || {}) };
    if (payload !== undefined) h['content-type'] = 'application/json';
    const r = http.request({ host: '127.0.0.1', port: 39125, path: pathname, method, headers: h, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('close', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8').slice(0, 200) }));
      res.on('error', () => resolve({ status: res.statusCode || -1, body: 'err' }));
    });
    r.on('error', (e: any) => resolve({ status: -1, body: String(e) }));
    if (payload !== undefined) r.write(payload);
    r.end();
  });
}

(async () => {
  const app = await NestFactory.create(ProbeModule, { logger: false });
  app.setGlobalPrefix(config.facade.basePath, {
    exclude: ['healthz', { path: 'internal/(.*)', method: RequestMethod.ALL }, { path: 'admin/(.*)', method: RequestMethod.ALL }],
  });
  await app.listen(39125, '127.0.0.1');
  await new Promise((r) => setTimeout(r, 200));

  const out: any = {};
  // D1：审计落库失败， ingest 仍返回 accepted=2
  out.D1_ingestFailingPool = await httpReq('POST', '/internal/audit/events', {
    headers: { 'x-audit-token': INGEST_KEY },
    body: { events: [{ actor: 'u1', scope: 'user', action: 'a1', status: 'success' }, { actor: 'u2', scope: 'user', action: 'a2', status: 'failure' }] },
  });
  await new Promise((r) => setTimeout(r, 200));
  out.D1_poolCallCount = 'pool.query 被调用次数无法从外部读取；记录均经 record() catch 降级';

  // D2：open 失败（适配器抛错）
  out.D2_openFailure = await httpReq('POST', '/v1/chat/completions', {
    headers: { authorization: `Bearer ${FACADE_KEY}` },
    body: { model: 'dsh-default', messages: [{ role: 'user', content: 'hi' }] },
  });
  await new Promise((r) => setTimeout(r, 200));
  out.D2_auditActions = audit.records.map((x) => ({ action: x.action, status: x.status, actor: x.actor }));

  console.log(JSON.stringify(out, null, 2));
  await app.close();
  process.exit(0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
