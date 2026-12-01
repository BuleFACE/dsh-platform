"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
var __param = (this && this.__param) || function (paramIndex, decorator) {
    return function (target, key) { decorator(target, key, paramIndex); }
};
Object.defineProperty(exports, "__esModule", { value: true });
// 评审 A 探针 3（TS，真实装饰器元数据）：观测 Nest/Express5 下 req/socket 断连事件；
// facade 断连后适配器 signal 是否被中止、上游是否继续吐字。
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
const session_controller_js_1 = require("../dist/session/session.controller.js");
const audit_controller_js_1 = require("../dist/audit/audit.controller.js");
const shared_1 = require("@dsh/shared");
const FACADE_KEY = 'review-a-facade-key';
const config = {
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
class RecAdapter extends shared_1.MockEngineAdapter {
    signals = [];
    deltas = 0;
    snaps = [];
    constructor() { super({ delayMs: 200, tokens: ['一', '二', '三', '四', '五'], withToolCall: false }); }
    async *streamTurn(handle, turn, signal) {
        this.signals.push(signal);
        const snap = { entryAborted: signal ? signal.aborted : null };
        setTimeout(() => { snap.after250 = signal ? signal.aborted : null; }, 250);
        this.snaps.push(snap);
        for await (const ev of super.streamTurn(handle, turn, signal)) {
            this.deltas += 1;
            yield ev;
        }
    }
}
class RecAudit extends audit_service_js_2.AuditService {
    records = [];
    async record(input) { this.records.push(input); return super.record(input); }
}
const adapter = new RecAdapter();
const audit = new RecAudit(null, config);
const debugEvents = [];
const mirror = { aborted: false, listeners: [] };
let DebugController = class DebugController {
    debug(req, res) {
        const t0 = Date.now();
        const rec = { at: {}, hasSignal: 'signal' in req };
        // 复刻 facade.controller.ts:100-103 的 AbortController 订阅
        const controller = new AbortController();
        mirror.aborted = false;
        const onAbort = () => { mirror.aborted = true; rec.at['mirror-abort'] = Date.now() - t0; };
        req.on('close', onAbort);
        req.on('aborted', onAbort);
        mirror.listeners = ['close', 'aborted'];
        for (const ev of ['close', 'aborted', 'error', 'end', 'data'])
            req.on(ev, () => (rec.at['req:' + ev] = Date.now() - t0));
        for (const ev of ['close', 'error'])
            res.on(ev, () => (rec.at['res:' + ev] = Date.now() - t0));
        const sock = req.socket;
        for (const ev of ['close', 'error', 'end'])
            sock.on(ev, () => (rec.at['sock:' + ev] = Date.now() - t0));
        res.setHeader('content-type', 'text/event-stream');
        res.write('data: {"t":"first"}\n\n');
        req.on('close', () => { rec.final = { aborted: req.aborted, destroyed: sock.destroyed, mirrorAborted: mirror.aborted }; debugEvents.push(rec); });
    }
    state(res) { res.json({ debugEvents, mirror }); }
};
__decorate([
    (0, common_1.Post)(),
    __param(0, (0, common_1.Req)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, Object]),
    __metadata("design:returntype", void 0)
], DebugController.prototype, "debug", null);
__decorate([
    (0, common_1.Get)('state'),
    __param(0, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object]),
    __metadata("design:returntype", void 0)
], DebugController.prototype, "state", null);
DebugController = __decorate([
    (0, common_1.Controller)('debug')
], DebugController);
let ProbeModule = class ProbeModule {
};
ProbeModule = __decorate([
    (0, common_1.Module)({
        providers: [
            { provide: config_module_js_1.PLATFORM_CONFIG, useValue: config },
            { provide: audit_service_js_1.AUDIT_POOL, useValue: null },
            { provide: engine_module_js_1.ENGINE_ADAPTER, useValue: adapter },
            { provide: audit_service_js_2.AuditService, useValue: audit },
            { provide: session_service_js_1.SessionService, useFactory: (a, s) => new session_service_js_1.SessionService(a, s), inject: [engine_module_js_1.ENGINE_ADAPTER, audit_service_js_2.AuditService] },
        ],
        controllers: [facade_controller_js_1.FacadeController, session_controller_js_1.SessionController, audit_controller_js_1.AuditController, DebugController],
    })
], ProbeModule);
function httpReq(method, pathname, opts = {}) {
    return new Promise((resolve) => {
        const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
        const h = { ...(opts.headers || {}) };
        if (payload !== undefined)
            h['content-type'] = 'application/json';
        h['connection'] = 'close';
        const r = http.request({ host: '127.0.0.1', port: 39118, path: pathname, method, headers: h, agent: false }, (res) => {
            const chunks = [];
            res.on('data', (c) => { chunks.push(c); if (opts.destroyAfterMs)
                setTimeout(() => r.destroy(), opts.destroyAfterMs); });
            res.on('close', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8').slice(0, 140), closed: true }));
            res.on('error', () => resolve({ status: res.statusCode || -1, body: 'err', closed: true }));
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
    await app.listen(39118, '127.0.0.1');
    await new Promise((r) => setTimeout(r, 200));
    const out = {};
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
