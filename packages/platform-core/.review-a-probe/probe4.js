"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
Object.defineProperty(exports, "__esModule", { value: true });
// 评审 A 探针 4（TS）：审计落库失败仍返回 accepted=条数；session.open 适配器抛错时无 failure 审计（I-13/I-14/I-17）。
require("reflect-metadata");
const http = require("node:http");
const common_1 = require("@nestjs/common");
const core_1 = require("@nestjs/core");
const config_module_js_1 = require("../dist/config/config.module.js");
const engine_module_js_1 = require("../dist/engine/engine.module.js");
const audit_service_js_1 = require("../dist/audit/audit.service.js");
const audit_service_js_2 = require("../dist/audit/audit.service.js");
const session_service_js_1 = require("../dist/session/session.service.js");
const facade_controller_js_1 = require("../dist/facade/facade.controller.js");
const audit_controller_js_1 = require("../dist/audit/audit.controller.js");
const shared_1 = require("@dsh/shared");
const FACADE_KEY = 'review-a-facade-key';
const INGEST_KEY = 'review-a-ingest';
const config = {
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
    async openSession() { throw new shared_1.EngineError('ENGINE_UNAVAILABLE', 'stub: openSession down', false); }
    async closeSession() { }
    async *streamTurn() { yield { type: 'stream.delta', text: 'x' }; }
}
// 失败池：INSERT/SELECT 一律拒绝
const failingPool = { query: async () => { throw new Error('ECONNREFUSED: pg 127.0.0.1:5432 down'); }, end: async () => { } };
class RecAudit extends audit_service_js_2.AuditService {
    records = [];
    async record(input) { this.records.push(input); return super.record(input); }
}
const audit = new RecAudit(failingPool, config);
const adapter = new OpenFailAdapter();
let ProbeModule = class ProbeModule {
};
ProbeModule = __decorate([
    (0, common_1.Module)({
        providers: [
            { provide: config_module_js_1.PLATFORM_CONFIG, useValue: config },
            { provide: audit_service_js_1.AUDIT_POOL, useValue: failingPool },
            { provide: engine_module_js_1.ENGINE_ADAPTER, useValue: adapter },
            { provide: audit_service_js_2.AuditService, useValue: audit },
            { provide: session_service_js_1.SessionService, useFactory: (a, s) => new session_service_js_1.SessionService(a, s), inject: [engine_module_js_1.ENGINE_ADAPTER, audit_service_js_2.AuditService] },
        ],
        controllers: [facade_controller_js_1.FacadeController, audit_controller_js_1.AuditController],
    })
], ProbeModule);
function httpReq(method, pathname, opts = {}) {
    return new Promise((resolve) => {
        const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
        const h = { ...(opts.headers || {}) };
        if (payload !== undefined)
            h['content-type'] = 'application/json';
        const r = http.request({ host: '127.0.0.1', port: 39125, path: pathname, method, headers: h, agent: false }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('close', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8').slice(0, 200) }));
            res.on('error', () => resolve({ status: res.statusCode || -1, body: 'err' }));
        });
        r.on('error', (e) => resolve({ status: -1, body: String(e) }));
        if (payload !== undefined)
            r.write(payload);
        r.end();
    });
}
(async () => {
    const app = await core_1.NestFactory.create(ProbeModule, { logger: false });
    app.setGlobalPrefix(config.facade.basePath, {
        exclude: ['healthz', { path: 'internal/(.*)', method: common_1.RequestMethod.ALL }, { path: 'admin/(.*)', method: common_1.RequestMethod.ALL }],
    });
    await app.listen(39125, '127.0.0.1');
    await new Promise((r) => setTimeout(r, 200));
    const out = {};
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
