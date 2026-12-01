// 评审 A 探针 3（TS，真实装饰器元数据）：观测 Nest/Express5 下 req/socket 断连事件；
// facade 断连后适配器 signal 是否被中止、上游是否继续吐字。
import 'reflect-metadata';
import http = require('node:http');
import { Controller, Post, Get, Req, Res, Module, Inject, RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { PLATFORM_CONFIG } from '../dist/config/config.module.js';
import { ENGINE_ADAPTER } from '../dist/engine/engine.module.js';
import { AUDIT_POOL } from '../dist/audit/audit.service.js';
import { AuditService } from '../dist/audit/audit.service.js';
import { SessionService } from '../dist/session/session.service.js';
import { FacadeController } from '../dist/facade/facade.controller.js';
import { SessionController } from '../dist/session/session.controller.js';
import { AuditController } from '../dist/audit/audit.controller.js';
import { MockEngineAdapter } from '@dsh/shared';

const FACADE_KEY = 'review-a-facade-key';
const config: any = {
  app: { env: 'local', name: 'dsh-platform' },
  server: { host: '127.0.0.1', port: 39118, basePath: '/v1' },
  logging: { level: 'warn' },
  engine: { adapter: 'mock', resolver: 'static', baseUrl: 'http://127.0.0.1:8100', schedulerUrl: 'http://127.0.0.1:8200', schedulerToken: '', timeoutMs: 30000, stream: { heartbeatMs: 0, idleTimeoutMs: 120000 }, session: { reusePolicy: 'warm-pool' }, workspaceRoot: '/workspace', paths: { openSession: '/v1/sessions', stream: '/v1/sessions/:id/turns', closeSession: '/v1/sessions/:id' } },
  facade: { basePath: '/v1', models: [{ id: 'dsh-default', displayName: 'd', contextLength: 32768 }], toolCallMode: 'passthrough', apiKey: FACADE_KEY, warnings: [] },
  scheduler: { warmPool: { min: 0, max: 8 }, sessionPod: { idleTtlSeconds: 900 } },
  storage: { mongo: { uri: 'mongodb://127.0.0.1:27017/dsh', dbName: 'dsh' } },
  gateway: { mnemon: { endpoint: '', timeoutMs: 3000 }, mem0: { endpoint: '', apiKeyRef: '', timeoutMs: 3000 }, context: { maxMemory: 20, maxKnowledge: 10, maxRules: 20, maxValueChars: 2000 }, warnings: [] },
  mcp: { fragment: { hmacSecret: 'x' }, endpointWhitelist: ['mcp-hub'], tokenRefNamespaceWhitelist: ['mcp:hub:'], derivedTokenTtlMs: 1800000, warnings: [] },
  archive: { store: { type: 'local', localPath: './.archive-store', endpoint: '', bucket: '', accessKey: '', secretKey: '', secretRef: '', region: 'us-east-1', prefix: '' }, maxArchiveBytes: 209715200, retainedGenerations: 10, workspaceRoot: '/workspace', stateRoot: '/root/.dsh', internalToken: 'x', restoreRetryIntervalMs: 500, restoreMaxAttempts: 20, warnings: [] },
  audit: { pg: { enabled: false, url: 'postgres://127.0.0.1:5432/dsh', poolMax: 5 }, ingestToken: 'ing', adminToken: 'adm', allowNoAuth: false, warnings: [] },
};

class RecAdapter extends MockEngineAdapter {
  signals: (AbortSignal | undefined)[] = [];
  deltas = 0;
  snaps: any[] = [];
  constructor() { super({ delayMs: 200, tokens: ['一', '二', '三', '四', '五'], withToolCall: false }); }
  async *streamTurn(handle: any, turn: any, signal?: AbortSignal) {
    this.signals.push(signal);
    const snap: any = { entryAborted: signal ? signal.aborted : null };
    setTimeout(() => { snap.after250 = signal ? signal.aborted : null; }, 250);
    this.snaps.push(snap);
    for await (const ev of super.streamTurn(handle, turn, signal)) {
      this.deltas += 1;
      yield ev;
    }
  }
}
class RecAudit extends AuditService {
  records: any[] = [];
  async record(input: any) { this.records.push(input); return super.record(input); }
}
const adapter = new RecAdapter();
const audit = new RecAudit(null, config);

const debugEvents: any[] = [];
const mirror = { aborted: false, listeners: [] as string[] };
@Controller('debug')
class DebugController {
  @Post()
  debug(@Req() req: any, @Res() res: any) {
    const t0 = Date.now();
    const rec: any = { at: {}, hasSignal: 'signal' in req };
    // 复刻 facade.controller.ts:100-103 的 AbortController 订阅
    const controller = new AbortController();
    mirror.aborted = false;
    const onAbort = () => { mirror.aborted = true; rec.at['mirror-abort'] = Date.now() - t0; };
    req.on('close', onAbort);
    req.on('aborted', onAbort);
    mirror.listeners = ['close', 'aborted'];
    for (const ev of ['close', 'aborted', 'error', 'end', 'data']) req.on(ev, () => (rec.at['req:' + ev] = Date.now() - t0));
    for (const ev of ['close', 'error']) res.on(ev, () => (rec.at['res:' + ev] = Date.now() - t0));
    const sock = req.socket;
    for (const ev of ['close', 'error', 'end']) sock.on(ev, () => (rec.at['sock:' + ev] = Date.now() - t0));
    res.setHeader('content-type', 'text/event-stream');
    res.write('data: {"t":"first"}\n\n');
    req.on('close', () => { rec.final = { aborted: req.aborted, destroyed: sock.destroyed, mirrorAborted: mirror.aborted }; debugEvents.push(rec); });
  }
  @Get('state')
  state(@Res() res: any) { res.json({ debugEvents, mirror }); }
}

@Module({
  providers: [
    { provide: PLATFORM_CONFIG, useValue: config },
    { provide: AUDIT_POOL, useValue: null },
    { provide: ENGINE_ADAPTER, useValue: adapter },
    { provide: AuditService, useValue: audit },
    { provide: SessionService, useFactory: (a: any, s: any) => new SessionService(a, s), inject: [ENGINE_ADAPTER, AuditService] },
  ],
  controllers: [FacadeController, SessionController, AuditController, DebugController],
})
class ProbeModule {}

function httpReq(method: string, pathname: string, opts: { headers?: any; body?: any; destroyAfterMs?: number } = {}) {
  return new Promise((resolve) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const h: any = { ...(opts.headers || {}) };
    if (payload !== undefined) h['content-type'] = 'application/json';
    h['connection'] = 'close';
    const r = http.request({ host: '127.0.0.1', port: 39118, path: pathname, method, headers: h, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => { chunks.push(c); if (opts.destroyAfterMs) setTimeout(() => r.destroy(), opts.destroyAfterMs); });
      res.on('close', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8').slice(0, 140), closed: true }));
      res.on('error', () => resolve({ status: res.statusCode || -1, body: 'err', closed: true }));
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
  await app.listen(39118, '127.0.0.1');
  await new Promise((r) => setTimeout(r, 200));

  const out: any = {};
  out.debugHit = await httpReq('POST', '/v1/debug', { destroyAfterMs: 20 });
  await new Promise((r) => setTimeout(r, 600));
  out.debugState = await httpReq('GET', '/v1/debug/state');

  out.facadeDisc = await httpReq('POST', '/v1/chat/completions', {
    headers: { authorization: `Bearer ${FACADE_KEY}` },
    body: { model: 'dsh-default', messages: [{ role: 'user', content: 'x' }] },
    destroyAfterMs: 20,
  });
  await new Promise((r) => setTimeout(r, 1200));
  out.signalAborted = adapter.signals.map((s) => (s ? s.aborted : null));
  out.signalCount = adapter.signals.length;
  out.deltasAfterDisc = adapter.deltas;
  out.signalSnaps = adapter.snaps;
  out.auditTail = audit.records.slice(-4).map((x) => ({ action: x.action, status: x.status, payload: x.payload }));

  console.log(JSON.stringify(out, null, 2));
  await app.close();
  process.exit(0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
