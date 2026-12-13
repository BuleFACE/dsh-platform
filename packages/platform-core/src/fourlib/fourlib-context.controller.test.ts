/**
 * B37-I06 · `GET /v1/fourlib/context` 单测。
 *
 * 覆盖 issue #446 判据 1–6：
 *   1. 令牌：未配置 / 错 / Bearer 与 X-Dsh-Service-Token 两种写法（走**真** TokenService，经 createMountRuntime 接线）；
 *   2. 身份：无 org claim ⇒ 400 ORG_REQUIRED；头与 claims 冲突 ⇒ 403 ORG_MISMATCH；绝不回退默认组织；
 *   3. 响应形状逐块（含 `{}` 空视图）；用**真**插件 `parseView` 在独立 harness 里另证（见回执证据）；
 *   4. 租户隔离：org-a 数据不出现在 org-b 响应；
 *   5. 审计 1 条 `fourlib.context.serve`，payload 无 value 正文；
 *   6. 超限截断且标注、不抛错。
 *
 * 本机跑不了 vitest（node v22 / engines>=24，豁免），验收由 CI 承担。
 */

import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { TokenService } from '../identity/token.service.js';
import { FourLibService } from './fourlib.service.js';
import { MemoryFourLibProvider } from './memory-provider.js';
import type { ResourceInput } from './fourlib.types.js';
import {
  FourLibContextController,
  FOURLIB_CONTEXT_AUDIT_ACTION,
  type FourLibContextAuthPort,
  type FourLibContextControllerOptions,
} from './fourlib-context.controller.js';
import { createMountRuntime } from '../mount/mount.runtime.js';
import { authorizePlatformRequest } from '../mount/platform-subject.js';
import type { AuditEventInput } from '../audit/audit.types.js';

const NOW = Date.parse('2026-12-04T00:00:00.000Z');

/* ───────────────────────────── 夹具 ───────────────────────────── */

function seed(provider: MemoryFourLibProvider, input: ResourceInput): Promise<unknown> {
  return provider.upsert(input);
}

function okAuth(claims: {
  orgId: string;
  actorType: 'user' | 'service' | 'agent';
  subject: string;
  userId?: string;
  assistantId?: string;
}): FourLibContextAuthPort {
  return { authorize: () => ({ ok: true, claims }) };
}

function failAuth(): FourLibContextAuthPort {
  return { authorize: () => ({ ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少服务令牌' }) };
}

interface AuditSpy {
  port: (input: AuditEventInput) => Promise<void>;
  events: AuditEventInput[];
}

function auditSpy(throwOnWrite = false): AuditSpy {
  const events: AuditEventInput[] = [];
  return {
    events,
    port: async (input) => {
      if (throwOnWrite) throw new Error('audit down');
      events.push(input);
    },
  };
}

function makeController(opts: {
  provider: MemoryFourLibProvider;
  auth: FourLibContextAuthPort;
  audit?: (input: AuditEventInput) => Promise<void>;
  limits?: FourLibContextControllerOptions['limits'];
}): FourLibContextController {
  return new FourLibContextController({
    auth: opts.auth,
    service: new FourLibService(opts.provider),
    ...(opts.audit === undefined ? {} : { audit: opts.audit }),
    ...(opts.limits === undefined ? {} : { limits: opts.limits }),
  });
}

function get(headers: Record<string, string | undefined> = {}) {
  return { method: 'GET', path: '/v1/fourlib/context', headers };
}

function bodyOf(res: { body: string }): Record<string, unknown> {
  return JSON.parse(res.body) as Record<string, unknown>;
}

/* ───────────────────────────── 判据 3 / 4：形状与租户 ───────────────────────────── */

describe('FourLibContextController · 形状 / 租户（判据 3/4）', () => {
  async function seeded(): Promise<MemoryFourLibProvider> {
    const p = new MemoryFourLibProvider();
    await seed(p, { resourceType: 'memory', scope: 'platform', key: 'm-1', value: '记忆一', orgId: 'org-a' });
    await seed(p, { resourceType: 'knowledge', scope: 'platform', key: 'kb-1', value: '知识一', orgId: 'org-a' });
    await seed(p, { resourceType: 'rule', scope: 'platform', key: 'r-1', value: '规则一', orgId: 'org-a' });
    await seed(p, { resourceType: 'param', scope: 'platform', key: 'p-1', value: '4096', orgId: 'org-a' });
    // 冲突对：platform 与 user 层同 key 不同值（user 层只有 user 令牌才能看到）
    await seed(p, { resourceType: 'knowledge', scope: 'platform', key: 'kb-c', value: '公共版', orgId: 'org-a' });
    await seed(p, { resourceType: 'knowledge', scope: 'user', scopeId: 'u-1', key: 'kb-c', value: '个人版', orgId: 'org-a' });
    await seed(p, { resourceType: 'knowledge', scope: 'user', scopeId: 'u-1', key: 'kb-u', value: '个人知识', orgId: 'org-a' });
    // 另一组织的数据
    await seed(p, { resourceType: 'knowledge', scope: 'platform', key: 'kb-b', value: 'B 组织知识', orgId: 'org-b' });
    return p;
  }

  it('五个块名齐全、字段对齐插件 parseView（memory/params 标量，knowledge/rules 带 status+scopes，conflicts 带 scopes）', async () => {
    const provider = await seeded();
    const audit = auditSpy();
    const controller = makeController({
      provider,
      auth: okAuth({ orgId: 'org-a', actorType: 'service', subject: 'svc-1' }),
      audit: audit.port,
    });

    const res = await controller.handleHttp(get());
    expect(res.status).toBe(200);
    const body = bodyOf(res);

    // service 令牌 = 只有 platform 层：user 层知识不可见，kb-c 无冲突
    expect(body.memory).toEqual([{ key: 'm-1', value: '记忆一' }]);
    expect(body.params).toEqual([{ key: 'p-1', value: '4096' }]);
    expect(body.rules).toEqual([{ key: 'r-1', value: '规则一', status: 'unique', scopes: ['platform'] }]);
    const knowledge = body.knowledge as Array<Record<string, unknown>>;
    const kbKeys = knowledge.map((e) => e.key);
    expect(kbKeys).toEqual(['kb-1', 'kb-c']); // 码位序、只 platform 层
    expect(knowledge.every((e) => e.status === 'unique' && Array.isArray(e.scopes))).toBe(true);
    expect(body.conflicts).toEqual([]);

    // 租户隔离：org-b 的 kb-b 一条都不许出现（判据 4）
    expect(kbKeys).not.toContain('kb-b');
  });

  it('user 令牌（act=user）额外下放 user 层：个人知识出现、kb-c 标 conflict', async () => {
    const provider = await seeded();
    const controller = makeController({
      provider,
      auth: okAuth({ orgId: 'org-a', actorType: 'user', subject: 'u-1', userId: 'u-1' }),
    });

    const body = bodyOf(await controller.handleHttp(get()));
    const knowledge = body.knowledge as Array<Record<string, unknown>>;
    const kbKeys = knowledge.map((e) => e.key);
    expect(kbKeys).toContain('kb-u');

    const conflictEntry = knowledge.find((e) => e.key === 'kb-c');
    expect(conflictEntry?.status).toBe('conflict');
    expect(conflictEntry?.scopes).toEqual(['user', 'platform']);
    expect(body.conflicts).toEqual([{ key: 'kb-c', scopes: ['user', 'platform'] }]);
  });

  it('org-b 令牌只看到 org-b 的数据（判据 4 反向）', async () => {
    const provider = await seeded();
    const controller = makeController({
      provider,
      auth: okAuth({ orgId: 'org-b', actorType: 'service', subject: 'svc-b' }),
    });
    const body = bodyOf(await controller.handleHttp(get()));
    const kbKeys = (body.knowledge as Array<Record<string, unknown>>).map((e) => e.key);
    expect(kbKeys).toEqual(['kb-b']);
    expect(kbKeys).not.toContain('kb-1');
    expect(body.memory).toEqual([]);
  });

  it('空视图返回合法 `{}`（插件按"本轮无上下文"处理，不记降级）', async () => {
    const controller = makeController({
      provider: new MemoryFourLibProvider(),
      auth: okAuth({ orgId: 'org-a', actorType: 'service', subject: 'svc-1' }),
    });
    const res = await controller.handleHttp(get());
    expect(res.status).toBe(200);
    expect(bodyOf(res)).toEqual({});
  });

  it('非 GET/HEAD ⇒ 404；错路径 ⇒ 404', async () => {
    const controller = makeController({
      provider: new MemoryFourLibProvider(),
      auth: okAuth({ orgId: 'org-a', actorType: 'service', subject: 'svc-1' }),
    });
    expect((await controller.handleHttp({ method: 'POST', path: '/v1/fourlib/context', headers: {} })).status).toBe(404);
    expect((await controller.handleHttp({ method: 'GET', path: '/v1/fourlib/contextX', headers: {} })).status).toBe(404);
  });
});

/* ───────────────────────────── 判据 2：身份 ───────────────────────────── */

describe('FourLibContextController · 身份（判据 2）', () => {
  it('无 org claim ⇒ 400 ORG_REQUIRED（绝不回退默认组织）', async () => {
    const controller = makeController({
      provider: new MemoryFourLibProvider(),
      auth: okAuth({ orgId: '', actorType: 'service', subject: 'svc-1' }),
    });
    const res = await controller.handleHttp(get());
    expect(res.status).toBe(400);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'ORG_REQUIRED' } });
  });

  it('X-Dsh-Org-Id 与 claims 冲突 ⇒ 403 ORG_MISMATCH；一致则放行', async () => {
    const provider = new MemoryFourLibProvider();
    await seed(provider, { resourceType: 'param', scope: 'platform', key: 'p', value: 'v', orgId: 'org-a' });
    const controller = makeController({
      provider,
      auth: okAuth({ orgId: 'org-a', actorType: 'service', subject: 'svc-1' }),
    });

    const mismatch = await controller.handleHttp(get({ 'x-dsh-org-id': 'org-b' }));
    expect(mismatch.status).toBe(403);
    expect(bodyOf(mismatch)).toMatchObject({ error: { code: 'ORG_MISMATCH' } });

    const same = await controller.handleHttp(get({ 'x-dsh-org-id': 'org-a' }));
    expect(same.status).toBe(200);
  });

  it('鉴权失败 ⇒ 401（原样透出 auth 端口的 status/code）', async () => {
    const controller = makeController({ provider: new MemoryFourLibProvider(), auth: failAuth() });
    const res = await controller.handleHttp(get());
    expect(res.status).toBe(401);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
  });
});

/* ───────────────────────────── 判据 5：审计 ───────────────────────────── */

describe('FourLibContextController · 审计（判据 5）', () => {
  it('落 1 条 fourlib.context.serve；payload 只有计数、无 value 正文', async () => {
    const provider = new MemoryFourLibProvider();
    await seed(provider, { resourceType: 'knowledge', scope: 'platform', key: 'kb-1', value: '机密正文', orgId: 'org-a' });
    const audit = auditSpy();
    const controller = makeController({
      provider,
      auth: okAuth({ orgId: 'org-a', actorType: 'service', subject: 'svc-1' }),
      audit: audit.port,
    });

    await controller.handleHttp(get());
    expect(audit.events).toHaveLength(1);
    const event = audit.events[0];
    if (event === undefined) throw new Error('期望 1 条审计事件');
    expect(event.action).toBe(FOURLIB_CONTEXT_AUDIT_ACTION);
    expect(event.orgId).toBe('org-a');
    // payload 键集固定；绝不含 value 正文
    expect(Object.keys(event.payload ?? {}).sort()).toEqual(['counts', 'scope', 'scope_absent', 'total', 'truncated']);
    // 桩 auth 未给 scope ⇒ 分级放行走"无 scope 放行"分支，审计标 scope_absent=true
    expect((event.payload as { scope_absent?: boolean }).scope_absent).toBe(true);
    expect(JSON.stringify(event.payload)).not.toContain('机密正文');
    const counts = (event.payload as { counts: Record<string, number> }).counts;
    expect(counts.knowledge).toBe(1);
  });

  it('审计抛错只降级、不影响响应（旁路）', async () => {
    const provider = new MemoryFourLibProvider();
    await seed(provider, { resourceType: 'param', scope: 'platform', key: 'p', value: 'v', orgId: 'org-a' });
    const controller = makeController({
      provider,
      auth: okAuth({ orgId: 'org-a', actorType: 'service', subject: 'svc-1' }),
      audit: auditSpy(true).port,
    });
    const res = await controller.handleHttp(get());
    expect(res.status).toBe(200);
  });
});

/* ───────────────────────────── 判据 6：截断 ───────────────────────────── */

describe('FourLibContextController · 截断（判据 6）', () => {
  it('超条数上限 ⇒ 每块截断 + body.truncated=true，不抛错', async () => {
    const provider = new MemoryFourLibProvider();
    for (const key of ['a', 'b', 'c']) {
      await seed(provider, { resourceType: 'knowledge', scope: 'platform', key, value: key, orgId: 'org-a' });
    }
    const controller = makeController({
      provider,
      auth: okAuth({ orgId: 'org-a', actorType: 'service', subject: 'svc-1' }),
      limits: { maxItemsPerBlock: 1, maxBytes: 64 * 1024 },
    });
    const body = bodyOf(await controller.handleHttp(get()));
    expect((body.knowledge as unknown[]).length).toBe(1);
    expect(body.truncated).toBe(true);
  });

  it('超字节上限 ⇒ 仍返回合法 JSON、带 truncated、不抛错', async () => {
    const provider = new MemoryFourLibProvider();
    await seed(provider, { resourceType: 'rule', scope: 'platform', key: 'r-1', value: 'x'.repeat(500), orgId: 'org-a' });
    const controller = makeController({
      provider,
      auth: okAuth({ orgId: 'org-a', actorType: 'service', subject: 'svc-1' }),
      limits: { maxItemsPerBlock: 10, maxBytes: 60 },
    });
    const res = await controller.handleHttp(get());
    expect(res.status).toBe(200);
    const body = bodyOf(res);
    expect(body.truncated).toBe(true);
  });
});

/* ───────────────────────────── 判据 1：真令牌链路（经 createMountRuntime） ───────────────────────────── */

describe('GET /v1/fourlib/context · 真平台令牌链路（判据 1）', () => {
  function keyPem(): string {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  }
  function fakePool() {
    return { query: async () => ({ rows: [] as Record<string, unknown>[] }), end: async () => undefined };
  }
  function ownership() {
    return { registerAssistant: async () => undefined };
  }
  function envWithKey(pem: string): Record<string, string | undefined> {
    return {
      DSH__SESSION__PG__URL: 'postgres://fake/db',
      DSH__FOURLIB__PG__ENABLED: 'true',
      DSH__FOURLIB__PG__URL: 'postgres://fake/fourlib',
      DSH__IDENTITY__ES256_PRIVATEKEY: pem,
      DSH__IDENTITY__ES256_KID: 'dsh-1',
    };
  }
  function runtimeWith(pem: string) {
    const provider = new MemoryFourLibProvider();
    const service = new FourLibService(provider);
    const runtime = createMountRuntime(envWithKey(pem), {
      now: () => NOW,
      createPool: () => fakePool() as never,
      createFourLibService: () => service,
      agentOwnership: ownership(),
    });
    return { runtime, provider };
  }
  function issue(pem: string, orgId: string, actorType: 'service' | 'user' = 'service', subject = 'svc-1'): string {
    const ts = new TokenService({ privateKeyPem: pem, kid: 'dsh-1', now: () => NOW });
    return ts.issue({ subject, orgId, actorType }).token;
  }

  it('缺令牌 ⇒ 401；错令牌 ⇒ 401', async () => {
    const pem = keyPem();
    const { runtime } = runtimeWith(pem);
    const noToken = await runtime.handle({ method: 'GET', url: '/v1/fourlib/context', headers: {} });
    expect(noToken?.status).toBe(401);
    const bad = await runtime.handle({
      method: 'GET',
      url: '/v1/fourlib/context',
      headers: { authorization: 'Bearer not-a-jwt' },
    });
    expect(bad?.status).toBe(401);
  });

  it('Bearer 与 X-Dsh-Service-Token 两种写法都能过（同一枚平台令牌）', async () => {
    const pem = keyPem();
    const { runtime, provider } = runtimeWith(pem);
    await provider.upsert({ resourceType: 'param', scope: 'platform', key: 'p', value: 'v', orgId: 'org-a' });
    const token = issue(pem, 'org-a');

    const viaBearer = await runtime.handle({
      method: 'GET',
      url: '/v1/fourlib/context',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(viaBearer?.status).toBe(200);
    expect(JSON.parse(viaBearer?.body ?? '{}').params).toEqual([{ key: 'p', value: 'v' }]);

    const viaHeader = await runtime.handle({
      method: 'GET',
      url: '/v1/fourlib/context',
      headers: { 'x-dsh-service-token': token },
    });
    expect(viaHeader?.status).toBe(200);
  });

  it('scope 分级放行·第一支：令牌带 org:read ⇒ 200', async () => {
    const pem = keyPem();
    const { runtime, provider } = runtimeWith(pem);
    await provider.upsert({ resourceType: 'param', scope: 'platform', key: 'p', value: 'v', orgId: 'org-a' });
    const ts = new TokenService({ privateKeyPem: pem, kid: 'dsh-1', now: () => NOW });
    const token = ts.issue({ subject: 'svc-1', orgId: 'org-a', actorType: 'service', scope: ['org:read'] }).token;
    const res = await runtime.handle({
      method: 'GET',
      url: '/v1/fourlib/context',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res?.status).toBe(200);
    expect(JSON.parse(res?.body ?? '{}').params).toEqual([{ key: 'p', value: 'v' }]);
  });

  it('scope 分级放行·第二支·A：令牌有 scope 但不含 org:read ⇒ 403 TOKEN_SCOPE_MISMATCH（details required/have）', async () => {
    const pem = keyPem();
    const { runtime } = runtimeWith(pem);
    const ts = new TokenService({ privateKeyPem: pem, kid: 'dsh-1', now: () => NOW });
    const token = ts.issue({ subject: 'svc-1', orgId: 'org-a', actorType: 'service', scope: ['session:read'] }).token;
    const res = await runtime.handle({
      method: 'GET',
      url: '/v1/fourlib/context',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res?.status).toBe(403);
    expect(JSON.parse(res?.body ?? '{}')).toMatchObject({
      error: { code: 'TOKEN_SCOPE_MISMATCH', details: { required: 'org:read', have: ['session:read'] } },
    });
  });

  it('scope 分级放行·第二支·B：令牌无 scope claim ⇒ 200（放行）且审计 scope_absent=true', async () => {
    const pem = keyPem();
    const provider = new MemoryFourLibProvider();
    const service = new FourLibService(provider);
    const auditEvents: AuditEventInput[] = [];
    const runtime = createMountRuntime(envWithKey(pem), {
      now: () => NOW,
      createPool: () => fakePool() as never,
      createFourLibService: () => service,
      agentOwnership: ownership(),
      audit: async (input) => {
        auditEvents.push(input);
      },
    });
    await provider.upsert({ resourceType: 'param', scope: 'platform', key: 'p', value: 'v', orgId: 'org-a' });
    const token = issue(pem, 'org-a'); // 不传 scope ⇒ 载荷无 scope claim
    const res = await runtime.handle({
      method: 'GET',
      url: '/v1/fourlib/context',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res?.status).toBe(200);
    const serve = auditEvents.find((e) => e.action === 'fourlib.context.serve');
    expect(serve?.payload).toMatchObject({ scope_absent: true });
  });

  it('令牌验签器未配置（无 ES256 私钥）⇒ 401（fail-closed，不是免鉴权）', async () => {
    const pem = keyPem();
    const provider = new MemoryFourLibProvider();
    const service = new FourLibService(provider);
    const runtime = createMountRuntime(
      {
        DSH__SESSION__PG__URL: 'postgres://fake/db',
        DSH__FOURLIB__PG__ENABLED: 'true',
        DSH__FOURLIB__PG__URL: 'postgres://fake/fourlib',
        // 故意不给 DSH__IDENTITY__ES256_PRIVATEKEY ⇒ identity 休眠 ⇒ verifier undefined
      },
      {
        now: () => NOW,
        createPool: () => fakePool() as never,
        createFourLibService: () => service,
        agentOwnership: ownership(),
      },
    );
    // 任意串都过不了：验签器没配 ⇒ 一律 401
    const res = await runtime.handle({
      method: 'GET',
      url: '/v1/fourlib/context',
      headers: { authorization: `Bearer ${issue(pem, 'org-a')}` },
    });
    expect(res?.status).toBe(401);
    expect(JSON.parse(res?.body ?? '{}')).toMatchObject({ error: { code: 'TOKEN_MISCONFIGURED' } });
  });
});

/* ─────────────────── B37-I08 · §25.3② 401 WARN + 审计 fourlib.context.unauthorized ─────────────────── */

describe('B37-I08 · 401 WARN + 审计 fourlib.context.unauthorized（§25.3②）', () => {
  interface WarnSpy {
    warns: Array<{ message: string; meta?: Record<string, unknown> }>;
    port: (message: string, meta?: Record<string, unknown>) => void;
  }
  function warnSpy(): WarnSpy {
    const warns: WarnSpy['warns'] = [];
    return {
      warns,
      port: (message, meta) => {
        warns.push(meta === undefined ? { message } : { message, meta });
      },
    };
  }

  function controllerWith(auth: FourLibContextAuthPort, opts: { audit?: (i: AuditEventInput) => Promise<void> } = {}) {
    const warn = warnSpy();
    const controller = new FourLibContextController({
      auth,
      service: new FourLibService(new MemoryFourLibProvider()),
      ...(opts.audit === undefined ? {} : { audit: opts.audit }),
      warn: warn.port,
    });
    return { controller, warn };
  }

  it('鉴权失败（401）⇒ 打 WARN + 落 1 条 fourlib.context.unauthorized，payload 只有 code', async () => {
    const audit = auditSpy();
    const { controller, warn } = controllerWith(failAuth(), { audit: audit.port });

    const res = await controller.handleHttp(get({ authorization: 'Bearer expired-token-should-not-leak' }));

    expect(res.status).toBe(401);
    // WARN 必须真的出去（否则"401 累积不报错"原样保留）
    expect(warn.warns).toHaveLength(1);
    expect(warn.warns[0]?.message).toContain('fourlib-context 401');
    expect(warn.warns[0]?.meta).toMatchObject({
      code: 'UNAUTHORIZED',
      action: 'fourlib.context.unauthorized',
      message: '缺少服务令牌',
    });

    // 审计端口收到的是 401 审计，不是既有的 serve
    expect(audit.events).toHaveLength(1);
    const event = audit.events[0];
    if (event === undefined) throw new Error('期望 1 条 401 审计事件');
    expect(event.action).toBe('fourlib.context.unauthorized');
    expect(event.status).toBe('failure');
    expect(Object.keys(event.payload ?? {})).toEqual(['code']);
    expect(event.orgId).toBeUndefined(); // 未通过鉴权 ⇒ 不臆造组织
    // 令牌 / 请求头 / 正文一个字都不许进审计
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('expired-token-should-not-leak');
    expect(serialized).not.toContain('authorization');
  });

  it('鉴权端口抛错（401 鉴权不可用）⇒ 同样 WARN + 审计', async () => {
    const audit = auditSpy();
    const { controller, warn } = controllerWith(
      {
        authorize: () => {
          throw new Error('verifier exploded');
        },
      },
      { audit: audit.port },
    );
    const res = await controller.handleHttp(get());
    expect(res.status).toBe(401);
    expect(warn.warns).toHaveLength(1);
    expect(audit.events).toHaveLength(1);
    expect(audit.events[0]?.action).toBe('fourlib.context.unauthorized');
  });

  it('挂载侧把 EPOCH_STALE 塌成 UNAUTHORIZED ⇒ 审计只有 code、**区分原因靠 WARN 里的 message**', async () => {
    // 现场形状（mount/mount.runtime.ts:519-521 的 auth 适配器）：code 恒为 UNAUTHORIZED，原因只剩 message
    const audit = auditSpy();
    const { controller, warn } = controllerWith(
      { authorize: () => ({ ok: false, status: 401, code: 'UNAUTHORIZED', message: '令牌已被吊销' }) },
      { audit: audit.port },
    );
    const res = await controller.handleHttp(get({ authorization: 'Bearer revoked-token' }));
    expect(res.status).toBe(401);
    expect(warn.warns[0]?.meta).toMatchObject({ code: 'UNAUTHORIZED', message: '令牌已被吊销' });
    // 审计仍只落 code（不含 message、不含令牌）
    expect(audit.events[0]?.payload).toEqual({ code: 'UNAUTHORIZED' });
    expect(audit.events[0]?.actor).toBe('unknown');
  });

  it('200 成功路径**不**打 401 审计（只有 serve 一条）', async () => {
    const provider = new MemoryFourLibProvider();
    await seed(provider, { resourceType: 'param', scope: 'platform', key: 'p', value: 'v', orgId: 'org-a' });
    const audit = auditSpy();
    const { controller, warn } = controllerWith(okAuth({ orgId: 'org-a', actorType: 'service', subject: 'svc-1' }), {
      audit: audit.port,
    });
    const res = await controller.handleHttp(get());
    expect(res.status).toBe(200);
    expect(warn.warns).toHaveLength(0);
    expect(audit.events.map((e) => e.action)).toEqual(['fourlib.context.serve']);
  });

  it('403（scope 不含 org:read）不是 401 ⇒ 不打 unauthorized 审计（口径只覆盖 401）', async () => {
    const provider = new MemoryFourLibProvider();
    await seed(provider, { resourceType: 'param', scope: 'platform', key: 'p', value: 'v', orgId: 'org-a' });
    const audit = auditSpy();
    const { controller } = controllerWith(
      { authorize: () => ({ ok: true, claims: { orgId: 'org-a', actorType: 'service', subject: 'svc-1', scope: ['session:read'] } }) },
      { audit: audit.port },
    );
    const res = await controller.handleHttp(get());
    expect(res.status).toBe(403);
    expect(audit.events).toEqual([]);
  });

  it('审计端口抛错也不改响应（401 必须先返回）', async () => {
    const { controller } = controllerWith(failAuth(), { audit: auditSpy(true).port });
    const res = await controller.handleHttp(get());
    expect(res.status).toBe(401);
  });
});

/* ─────────────────── B37-I08 · serviceLong 令牌在真链路里可达（判据 0 问②） ─────────────────── */

describe('B37-I08 · serviceLong 令牌走 GET /v1/fourlib/context（真 TokenService + epoch）', () => {
  function keyPem(): string {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  }
  function fakePool() {
    return { query: async () => ({ rows: [] as Record<string, unknown>[] }), end: async () => undefined };
  }
  function ownership() {
    return { registerAssistant: async () => undefined };
  }
  function runtimeWith(pem: string, audit?: (input: AuditEventInput) => Promise<void>) {
    const provider = new MemoryFourLibProvider();
    const runtime = createMountRuntime(
      {
        DSH__SESSION__PG__URL: 'postgres://fake/db',
        DSH__FOURLIB__PG__ENABLED: 'true',
        DSH__FOURLIB__PG__URL: 'postgres://fake/fourlib',
        DSH__IDENTITY__ES256_PRIVATEKEY: pem,
        DSH__IDENTITY__ES256_KID: 'dsh-1',
      },
      {
        now: () => NOW,
        createPool: () => fakePool() as never,
        createFourLibService: () => new FourLibService(provider),
        agentOwnership: ownership(),
        ...(audit === undefined ? {} : { audit }),
      },
    );
    return { runtime, provider };
  }
  function longToken(pem: string, opts: { scope?: string[]; epoch?: number } = {}): string {
    const ts = new TokenService({ privateKeyPem: pem, kid: 'dsh-1', now: () => NOW });
    return ts
      .issue({
        subject: 'svc-fourlib',
        orgId: 'org-a',
        actorType: 'service',
        ttlClass: 'long',
        ...(opts.scope === undefined ? {} : { scope: opts.scope }),
        ...(opts.epoch === undefined ? {} : { epoch: opts.epoch }),
      })
      .token;
  }

  it('long 令牌·无 scope claim ⇒ 200 放行 + 审计 scope_absent=true（I07 可直接用这支）', async () => {
    const pem = keyPem();
    const events: AuditEventInput[] = [];
    const { runtime, provider } = runtimeWith(pem, async (e) => {
      events.push(e);
    });
    await provider.upsert({ resourceType: 'param', scope: 'platform', key: 'p', value: 'v', orgId: 'org-a' });

    const res = await runtime.handle({
      method: 'GET',
      url: '/v1/fourlib/context',
      headers: { authorization: `Bearer ${longToken(pem)}` },
    });
    expect(res?.status).toBe(200);
    expect(JSON.parse(res?.body ?? '{}').params).toEqual([{ key: 'p', value: 'v' }]);
    expect(events.find((e) => e.action === 'fourlib.context.serve')?.payload).toMatchObject({ scope_absent: true });
  });

  it('long 令牌·带 org:read ⇒ 200（正式口径：I07 应让 client 白名单含 org:read）', async () => {
    const pem = keyPem();
    const { runtime, provider } = runtimeWith(pem);
    await provider.upsert({ resourceType: 'param', scope: 'platform', key: 'p', value: 'v', orgId: 'org-a' });
    const res = await runtime.handle({
      method: 'GET',
      url: '/v1/fourlib/context',
      headers: { authorization: `Bearer ${longToken(pem, { scope: ['org:read'] })}` },
    });
    expect(res?.status).toBe(200);
  });

  it('判据 5：long 令牌 epoch 落后 ⇒ 与既有 service 档**同一 code（EPOCH_STALE）**', async () => {
    const pem = keyPem();
    const ts = new TokenService({ privateKeyPem: pem, kid: 'dsh-1', now: () => NOW });
    const verifier = { verify: (t: string) => ts.verify(t) };
    // 吊销库读到的 current = 0（fake pool 无行）；两枚令牌都声明 epoch=5 ⇒ 都落后
    const epochs = { epochOf: async (): Promise<number> => 0 };

    const staleLong = ts.issue({ subject: 'svc-fourlib', orgId: 'org-a', actorType: 'service', epoch: 5, ttlClass: 'long' }).token;
    const stalePlain = ts.issue({ subject: 'svc-fourlib', orgId: 'org-a', actorType: 'service', epoch: 5 }).token;

    const longOutcome = await authorizePlatformRequest({
      authorization: `Bearer ${staleLong}`,
      requiredScope: null,
      verifier,
      epochs,
    });
    const plainOutcome = await authorizePlatformRequest({
      authorization: `Bearer ${stalePlain}`,
      requiredScope: null,
      verifier,
      epochs,
    });

    // 同一个判定函数、同一个 code：30 天档不豁免吊销，也没有第二套吊销语义
    expect(longOutcome).toMatchObject({ ok: false, status: 401, code: 'EPOCH_STALE' });
    expect(plainOutcome).toMatchObject({ ok: false, status: 401, code: 'EPOCH_STALE' });
    expect(longOutcome).toEqual(plainOutcome);
  });

  it('判据 5（真链路补一条）：long 令牌 epoch 落后 ⇒ 端点 401，**body code 被挂载侧塌成 UNAUTHORIZED**（I06 既有口径）', async () => {
    const pem = keyPem();
    const { runtime } = runtimeWith(pem);
    const res = await runtime.handle({
      method: 'GET',
      url: '/v1/fourlib/context',
      headers: { authorization: `Bearer ${longToken(pem, { epoch: 5 })}` },
    });
    // 吊销确实生效（不是"30 天档免检"）
    expect(res?.status).toBe(401);
    // 记录真实形状：`mount.runtime.ts` 的 auth 适配器把所有非 ok 结果统一出口成 UNAUTHORIZED，
    // 只保留 message ⇒ 排障只能靠 message（'令牌已被吊销'），审计里的 code 也只有 UNAUTHORIZED。
    expect(JSON.parse(res?.body ?? '{}')).toMatchObject({
      error: { code: 'UNAUTHORIZED', message: '令牌已被吊销' },
    });
  });
});

