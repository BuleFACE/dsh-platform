import { describe, expect, it } from 'vitest';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { MockEngineAdapter, type ChatCompletionRequest, type EngineAdapter } from '@dsh/shared';
import {
  DEFAULT_FACADE_AUTH_MODE,
  FACADE_AUTH_RESULT_HEADER,
  FacadeAuthGuard,
  isFacadeAuthMode,
  legacyPrincipal,
  parseBearerToken,
  resolveFacadeAuthMode,
  tokenPrincipal,
  type FacadeAuthGuardOptions,
} from './facade-auth.guard.js';
import { FacadeController } from './facade.controller.js';
import { SessionService } from '../session/session.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuditEventInput } from '../audit/audit.types.js';
import { TokenService, generateEs256KeyPair, type VerifiedToken } from '../identity/token.service.js';
import type { PlatformConfig } from '../config/config.loader.js';

const API_KEY = 'facade-secret-key';
const ORG = 'org-a';

const keys = generateEs256KeyPair();
const tokens = new TokenService({ privateKeyPem: keys.privateKeyPem, publicKeyPem: keys.publicKeyPem, kid: 'kf1' });

function mint(options: { scope?: string[]; actorType?: 'user' | 'service' | 'agent'; subject?: string; epoch?: number } = {}): string {
  return tokens.issue({
    subject: options.subject ?? 'u-1',
    orgId: ORG,
    actorType: options.actorType ?? 'user',
    epoch: options.epoch ?? 0,
    roles: ['owner'],
    ...(options.scope === undefined ? {} : { scope: options.scope }),
  }).token;
}

interface Harness {
  guard: FacadeAuthGuard;
  logs: string[];
  audits: AuditEventInput[];
}

function makeGuard(options: Partial<FacadeAuthGuardOptions> & { mode?: FacadeAuthGuardOptions['mode'] } = {}): Harness {
  const logs: string[] = [];
  const audits: AuditEventInput[] = [];
  const guard = new FacadeAuthGuard({
    apiKey: API_KEY,
    verifier: { verify: (token: string): VerifiedToken => tokens.verify(token) },
    log: (line) => logs.push(line),
    audit: { record: async (event) => void audits.push(event) },
    ...options,
  });
  return { guard, logs, audits };
}

describe('I17 · 档位解析', () => {
  it('缺省/空串 → shadow（B29 发布值，契约 §6.3）', () => {
    expect(DEFAULT_FACADE_AUTH_MODE).toBe('shadow');
    expect(resolveFacadeAuthMode(undefined)).toBe('shadow');
    expect(resolveFacadeAuthMode(null)).toBe('shadow');
    expect(resolveFacadeAuthMode('   ')).toBe('shadow');
  });

  it('三档字面量可解析，非法值抛错（不静默退回 shadow）', () => {
    expect(['legacy', 'shadow', 'enforce'].every((m) => isFacadeAuthMode(m))).toBe(true);
    expect(resolveFacadeAuthMode('enforce')).toBe('enforce');
    expect(() => resolveFacadeAuthMode('enforc')).toThrow(/facade\.authMode 非法/);
    expect(isFacadeAuthMode('ENFORCE')).toBe(false);
  });

  it('不传 mode 时读 DSH__FACADE__AUTHMODE，缺省 shadow', () => {
    const previous = process.env['DSH__FACADE__AUTHMODE'];
    try {
      delete process.env['DSH__FACADE__AUTHMODE'];
      expect(makeGuard({ apiKey: API_KEY }).guard.mode).toBe('shadow');
      process.env['DSH__FACADE__AUTHMODE'] = 'enforce';
      expect(makeGuard({ apiKey: API_KEY }).guard.mode).toBe('enforce');
    } finally {
      if (previous === undefined) delete process.env['DSH__FACADE__AUTHMODE'];
      else process.env['DSH__FACADE__AUTHMODE'] = previous;
    }
  });
});

describe('I17 · legacy 档：只看 apiKey，行为与 I-11 逐位一致', () => {
  it('apiKey 对上 → 放行，principal 是 key 短标识，不写判定头', async () => {
    const { guard } = makeGuard({ mode: 'legacy' });
    const outcome = await guard.evaluate({ authorization: `Bearer ${API_KEY}`, endpoint: 'models' });
    expect(outcome.allowed).toBe(true);
    expect(outcome.principal).toBe(legacyPrincipal(API_KEY));
    expect(outcome.principal).toBe(`key:${createHash('sha256').update(API_KEY).digest('hex').slice(0, 12)}`);
    expect(outcome.resultHeader).toBeUndefined();
    expect(outcome.mismatch).toBe(false);
  });

  it('apiKey 错 / 无头 / 格式错 → 拒绝，且完全不验平台令牌', async () => {
    const { guard } = makeGuard({ mode: 'legacy' });
    expect((await guard.evaluate({ authorization: 'Bearer wrong', endpoint: 'models' })).allowed).toBe(false);
    expect((await guard.evaluate({ authorization: undefined, endpoint: 'models' })).allowed).toBe(false);
    expect((await guard.evaluate({ authorization: `Basic ${API_KEY}`, endpoint: 'models' })).allowed).toBe(false);

    // 合法平台令牌也不算数：legacy 不认它
    const withToken = await guard.evaluate({ authorization: `Bearer ${mint({ scope: ['session:read'] })}`, endpoint: 'models' });
    expect(withToken.allowed).toBe(false);
    expect(withToken.tokenOk).toBe(false);
  });
});

describe('I17 · shadow 档：apiKey 必过，平台令牌只判不拦', () => {
  it('同一个头里放 apiKey → 放行，但令牌判不过，header=deny（这是 shadow 的常态，见回执 §五-1）', async () => {
    const { guard, audits } = makeGuard({ mode: 'shadow' });
    const outcome = await guard.evaluate({
      authorization: `Bearer ${API_KEY}`,
      requiredScopes: ['session:read'],
      endpoint: 'models',
    });
    expect(outcome.allowed).toBe(true);
    expect(outcome.legacyOk).toBe(true);
    expect(outcome.tokenOk).toBe(false);
    expect(outcome.resultHeader).toBe('deny');
    expect(outcome.mismatch).toBe(true);
    // 一个头不可能既是 apiKey 又是 JWT：这类请求的 tokenDenyReason 一律是 token-invalid
    expect(outcome.tokenDenyReason).toBe('token-invalid');
    expect(audits).toHaveLength(1);
    expect(audits[0]?.action).toBe('facade.auth.shadow');
    expect(audits[0]?.status).toBe('failure');
    expect(audits[0]?.payload).toMatchObject({ mode: 'shadow', legacyOk: true, tokenOk: false });
  });

  it('同一个头里放平台令牌 → 令牌过、apiKey 不过，仍然**拒绝**（apiKey 必过），header=allow', async () => {
    const { guard, audits } = makeGuard({ mode: 'shadow' });
    const outcome = await guard.evaluate({
      authorization: `Bearer ${mint({ scope: ['session:read'] })}`,
      requiredScopes: ['session:read'],
      endpoint: 'models',
    });
    expect(outcome.legacyOk).toBe(false);
    expect(outcome.tokenOk).toBe(true);
    expect(outcome.allowed).toBe(false);
    expect(outcome.resultHeader).toBe('allow');
    expect(outcome.mismatch).toBe(true);
    expect(outcome.claims?.subject).toBe('u-1');
    expect(audits).toHaveLength(1);
  });

  it('shadow 永不拦「apiKey 正确」的请求：令牌是垃圾串/根本没令牌都照样放行', async () => {
    const { guard } = makeGuard({ mode: 'shadow' });
    expect((await guard.evaluate({ authorization: `Bearer ${API_KEY}`, endpoint: 'chat.completions' })).allowed).toBe(true);
    expect((await guard.evaluate({ authorization: `Bearer ${API_KEY}`, requiredScopes: ['ticker:fire'], endpoint: 'chat.completions' })).allowed).toBe(true);
  });

  it('审计落库抛错不影响判定（不把观测变成拦截）', async () => {
    const { guard } = makeGuard({
      mode: 'shadow',
      audit: {
        record: async () => {
          throw new Error('pg down');
        },
      },
    });
    const outcome = await guard.evaluate({ authorization: `Bearer ${API_KEY}`, endpoint: 'models' });
    expect(outcome.allowed).toBe(true);
  });
});

describe('I17 · enforce 档：只认平台令牌 + scope', () => {
  it('合法令牌 + scope 齐 → 放行，principal=<act>:<sub>，不写判定头', async () => {
    const { guard } = makeGuard({ mode: 'enforce' });
    const outcome = await guard.evaluate({
      authorization: `Bearer ${mint({ scope: ['session:read'] })}`,
      requiredScopes: ['session:read'],
      endpoint: 'models',
    });
    expect(outcome.allowed).toBe(true);
    expect(outcome.principal).toBe('user:u-1');
    expect(outcome.resultHeader).toBeUndefined();
    expect(outcome.claims).toMatchObject({ actorType: 'user', subject: 'u-1', orgId: ORG });
  });

  it('服务令牌同样可过（act=service），principal=service:<clientId>', async () => {
    const { guard } = makeGuard({ mode: 'enforce' });
    const outcome = await guard.evaluate({
      authorization: `Bearer ${mint({ actorType: 'service', subject: 'svc-portal', scope: ['session:read'] })}`,
      requiredScopes: ['session:read'],
      endpoint: 'models',
    });
    expect(outcome.allowed).toBe(true);
    expect(outcome.principal).toBe('service:svc-portal');
  });

  it('apiKey 在 enforce 下不算数 → 401（tokenDenyReason=no-token）', async () => {
    const { guard } = makeGuard({ mode: 'enforce' });
    const outcome = await guard.evaluate({ authorization: `Bearer ${API_KEY}`, endpoint: 'models' });
    expect(outcome.allowed).toBe(false);
    expect(outcome.legacyOk).toBe(true);
    expect(outcome.tokenDenyReason).toBe('token-invalid');
  });

  it('签名不对 / 篡改 → token-invalid', async () => {
    const { guard } = makeGuard({ mode: 'enforce' });
    const good = mint({ scope: ['session:read'] });
    const forged = `${good.slice(0, -4)}AAAA`;
    const outcome = await guard.evaluate({ authorization: `Bearer ${forged}`, requiredScopes: ['session:read'], endpoint: 'models' });
    expect(outcome.allowed).toBe(false);
    expect(outcome.tokenDenyReason).toBe('token-invalid');
  });

  it('令牌无 scope 而端点标了要求 → scope-missing，并指名缺哪个词', async () => {
    const { guard } = makeGuard({ mode: 'enforce' });
    const outcome = await guard.evaluate({
      authorization: `Bearer ${mint({ scope: ['task:rw'] })}`,
      requiredScopes: ['session:read'],
      endpoint: 'models',
    });
    expect(outcome.allowed).toBe(false);
    expect(outcome.tokenDenyReason).toBe('scope-missing');
    expect(outcome.missingScopes).toEqual(['session:read']);
  });

  it('完全不带 scope 的令牌 → 同样 scope-missing（不按 act 推导默认 scope）', async () => {
    const { guard } = makeGuard({ mode: 'enforce' });
    const outcome = await guard.evaluate({
      authorization: `Bearer ${mint()}`,
      requiredScopes: ['session:read'],
      endpoint: 'models',
    });
    expect(outcome.tokenDenyReason).toBe('scope-missing');
  });

  it('没装验签端口 → fail-closed（enforce 下全拒）', async () => {
    const { guard } = makeGuard({ mode: 'enforce', verifier: undefined });
    const outcome = await guard.evaluate({ authorization: `Bearer ${mint({ scope: ['session:read'] })}`, endpoint: 'models' });
    expect(outcome.allowed).toBe(false);
    expect(outcome.tokenDenyReason).toBe('token-invalid');
  });

  it('enforce 拒绝时落审计（facade.auth.deny）', async () => {
    const { guard, audits } = makeGuard({ mode: 'enforce' });
    await guard.evaluate({ authorization: undefined, endpoint: 'models' });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.action).toBe('facade.auth.deny');
    expect(audits[0]?.status).toBe('failure');
  });
});

describe('I17 · epoch 严判（契约 §2.2：严格相等才放行）', () => {
  it('令牌 epoch < 表值 → epoch-stale；相等 → 放行', async () => {
    const stale = makeGuard({ mode: 'enforce', epochs: { epochOf: async () => 3 } });
    const denied = await stale.guard.evaluate({
      authorization: `Bearer ${mint({ scope: ['session:read'], epoch: 2 })}`,
      requiredScopes: ['session:read'],
      endpoint: 'chat.completions',
    });
    expect(denied.allowed).toBe(false);
    expect(denied.tokenDenyReason).toBe('epoch-stale');

    const same = await stale.guard.evaluate({
      authorization: `Bearer ${mint({ scope: ['session:read'], epoch: 3 })}`,
      requiredScopes: ['session:read'],
      endpoint: 'chat.completions',
    });
    expect(same.allowed).toBe(true);
  });

  it('epoch 端口抛错 → fail-closed（当不过），不把异常抛给调用方', async () => {
    const { guard } = makeGuard({
      mode: 'enforce',
      epochs: {
        epochOf: async () => {
          throw new Error('pg down');
        },
      },
    });
    const outcome = await guard.evaluate({
      authorization: `Bearer ${mint({ scope: ['session:read'] })}`,
      requiredScopes: ['session:read'],
      endpoint: 'chat.completions',
    });
    expect(outcome.allowed).toBe(false);
  });

  it('shadow 下 epoch 判失败只影响响应头，不影响放行', async () => {
    const { guard } = makeGuard({ mode: 'shadow', epochs: { epochOf: async () => 9 } });
    const outcome = await guard.evaluate({ authorization: `Bearer ${API_KEY}`, endpoint: 'chat.completions' });
    expect(outcome.allowed).toBe(true);
  });

  it('evaluateSync 跳过 epoch（GET /models 的已知缺口，回执 §五-1）', () => {
    const { guard } = makeGuard({ mode: 'enforce', epochs: { epochOf: async () => 9 } });
    const outcome = guard.evaluateSync({
      authorization: `Bearer ${mint({ scope: ['session:read'], epoch: 0 })}`,
      requiredScopes: ['session:read'],
      endpoint: 'models',
    });
    expect(outcome.allowed).toBe(true);
  });
});

describe('I17 · 纯函数', () => {
  it('parseBearerToken：scheme 不敏感、必须两段、不二次 trim', () => {
    expect(parseBearerToken(`bearer ${API_KEY}`)).toBe(API_KEY);
    expect(parseBearerToken(`BEARER ${API_KEY}`)).toBe(API_KEY);
    expect(parseBearerToken(`Basic ${API_KEY}`)).toBeUndefined();
    expect(parseBearerToken('Bearer')).toBeUndefined();
    expect(parseBearerToken(`Bearer ${API_KEY} extra`)).toBeUndefined();
    expect(parseBearerToken(undefined)).toBeUndefined();
  });

  it('principal 派生：旧口径 key:<sha12> / 空 key=anonymous；新口径 <act>:<sub>', () => {
    expect(legacyPrincipal('')).toBe('anonymous');
    expect(legacyPrincipal('k').startsWith('key:')).toBe(true);
    expect(legacyPrincipal('k')).toHaveLength(16);
    expect(tokenPrincipal({ actorType: 'agent', subject: 'agt_1' })).toBe('agent:agt_1');
  });
});

/* ───────────────────── 控制器接线（guard 传进去后的行为） ───────────────────── */

function makeConfig(): PlatformConfig {
  return {
    app: { env: 'local', name: 'dsh-platform' },
    server: { host: '127.0.0.1', port: 3100, basePath: '' },
    logging: { level: 'info' },
    engine: {
      adapter: 'mock',
      resolver: 'static',
      baseUrl: 'http://127.0.0.1:8100',
      schedulerUrl: 'http://127.0.0.1:8200',
      schedulerToken: '',
      timeoutMs: 30000,
      stream: { heartbeatMs: 15000, idleTimeoutMs: 120000 },
      session: { reusePolicy: 'warm-pool' },
      workspaceRoot: '/workspace',
      paths: { openSession: '/v1/sessions', stream: '/v1/sessions/:id/turns', closeSession: '/v1/sessions/:id' },
    },
    facade: {
      basePath: '/v1',
      apiKey: API_KEY,
      toolCallMode: 'passthrough',
      models: [{ id: 'dsh-default', displayName: 'DSH 默认', contextLength: 32768 }],
      warnings: [],
    },
    scheduler: {
      warmPool: { min: 0, max: 8, size: 8 },
      sessionPod: { idleTtlSeconds: 900, maxSessionsPerUser: 4, globalMaxSessions: 8, queueMax: 8 },
    },
    storage: { mongo: { uri: 'mongodb://127.0.0.1:27017/dsh', dbName: 'dsh' } },
    audit: {
      pg: { enabled: false, url: 'postgres://127.0.0.1:5432/dsh', poolMax: 5 },
      ingestToken: '',
      adminToken: '',
      allowNoAuth: false,
      warnings: [],
    },
  } as unknown as PlatformConfig;
}

function makeController(guard: FacadeAuthGuard, adapter: EngineAdapter = new MockEngineAdapter()) {
  const audit = { record: async () => undefined } as unknown as AuditService;
  const sessions = new SessionService(adapter, audit);
  return new FacadeController(makeConfig(), adapter, sessions, undefined, guard);
}

function headerSink(): { headers: Record<string, string>; setHeader(name: string, value: string): void } {
  const headers: Record<string, string> = {};
  return {
    headers,
    setHeader(name, value) {
      headers[name] = value;
    },
  };
}

describe('I17 · FacadeController 接线', () => {
  it('不传 guard → 仍是 I-11 行为（apiKey 错 401）', () => {
    const audit = { record: async () => undefined } as unknown as AuditService;
    const adapter = new MockEngineAdapter();
    const legacy = new FacadeController(makeConfig(), adapter, new SessionService(adapter, audit));
    expect(() => legacy.listModels(undefined)).toThrow(UnauthorizedException);
    expect(legacy.listModels(`Bearer ${API_KEY}`).data).toHaveLength(1);
  });

  it('shadow：apiKey 对上 → 200，响应头 x-dsh-auth-result=deny（因为头里不是平台令牌）', () => {
    const { guard } = makeGuard({ mode: 'shadow' });
    const controller = makeController(guard);
    const res = headerSink();
    const list = controller.listModels(`Bearer ${API_KEY}`, res);
    expect(list.data[0]?.id).toBe('dsh-default');
    expect(res.headers[FACADE_AUTH_RESULT_HEADER]).toBe('deny');
  });

  it('enforce：缺 scope → 403 FORBIDDEN_POLICY（不是 401）', () => {
    const { guard } = makeGuard({ mode: 'enforce' });
    const controller = makeController(guard);
    let caught: unknown;
    try {
      controller.listModels(`Bearer ${mint({ scope: ['task:rw'] })}`);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ForbiddenException);
    const body = (caught as ForbiddenException).getResponse() as { error: { code: string; details: { missing: string[] } } };
    expect(body.error.code).toBe('FORBIDDEN_POLICY');
    expect(body.error.details.missing).toEqual(['session:read']);
  });

  it('enforce：epoch 落后 → 401 EPOCH_STALE', () => {
    const { guard } = makeGuard({ mode: 'enforce', epochs: { epochOf: async () => 5 } });
    const controller = makeController(guard);
    // chat/completions 走异步判定（会查 epoch）；这里只看拒绝码
    const req = { body: { model: 'dsh-default', messages: [] } as ChatCompletionRequest, headers: { authorization: `Bearer ${mint({ scope: ['session:read'], epoch: 1 })}` }, on: () => undefined };
    const res = { setHeader: () => undefined, write: () => true, end: () => undefined, on: () => undefined } as never;
    return controller.chatCompletions(req as never, res).then(
      () => {
        throw new Error('应当被拒绝');
      },
      (error: unknown) => {
        expect(error).toBeInstanceOf(UnauthorizedException);
        expect(((error as UnauthorizedException).getResponse() as { error: { code: string } }).error.code).toBe('EPOCH_STALE');
      },
    );
  });
});
