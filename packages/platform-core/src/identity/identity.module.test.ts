import { describe, expect, it } from 'vitest';
import {
  IDENTITY_ROUTES,
  createIdentityRuntime,
  dormantEndpoint,
  parseClientScopes,
  type IdentityHttpEndpoint,
} from './identity.module.js';
import { generateEs256KeyPair } from './token.service.js';

const KEYS = generateEs256KeyPair();

/** 假池：只要装配过程需要 pool，就给一个不会真连的对象。 */
function fakePool(): { query: () => Promise<never>; end: () => Promise<void> } {
  return {
    query: async () => {
      throw new Error('装配守卫不该打库');
    },
    end: async () => undefined,
  };
}

const BASE_ENV = {
  DSH__IDENTITY__PG__URL: 'postgres://fake/dsh',
  DSH__IDENTITY__ES256_PRIVATEKEY: KEYS.privateKeyPem,
  DSH__AUTH__PORTALJWTSECRET: 'p'.repeat(64),
  DSH__IDENTITY__TOKEN: 'static-agent-token',
} as const;

/** 统一的"探一下这个端点现在怎么答"，不关心它背后是哪个控制器。 */
async function probe(endpoint: IdentityHttpEndpoint, path = '/v1/auth/exchange', method = 'POST'): Promise<{ status: number; body: string }> {
  const res = await endpoint.handleHttp({ method, path, headers: {}, body: '' });
  return { status: res.status, body: res.body };
}

describe('I18 · 休眠：三个端点仍在，但一律 403', () => {
  it('没 PG + 没私钥 → 整模块休眠，两个原因都记下，三个面全是 403 FORBIDDEN', async () => {
    const runtime = createIdentityRuntime({}, { createPool: () => fakePool() as never });
    expect(runtime.dormant).toBe(true);
    expect(runtime.dormantReasons).toEqual(['no-pg', 'no-es256-key']);
    expect(runtime.pool).toBeUndefined();
    expect(runtime.tokenService).toBeUndefined();
    expect(runtime.repository).toBeUndefined();

    for (const endpoint of [runtime.authController, runtime.serviceAuthController, runtime.agentsController]) {
      const res = await probe(endpoint);
      // 403 而不是 404：挂载点不该靠 if 判断"在不在"，探测也不该被误判成"路由没挂"
      expect(res.status).toBe(403);
      expect(res.body).toContain('FORBIDDEN');
    }
  });

  it('只有 PG、没有私钥 → 仍休眠（签不出令牌等于三个面都不能用）', () => {
    const runtime = createIdentityRuntime({ DSH__IDENTITY__PG__URL: 'postgres://fake/dsh' }, { createPool: () => fakePool() as never });
    expect(runtime.dormant).toBe(true);
    expect(runtime.dormantReasons).toEqual(['no-es256-key']);
    expect(runtime.unavailable.exchange).toContain('ES256');
  });

  it('只有私钥、没有 PG → 仍休眠（归属与凭据都在库里）', () => {
    const runtime = createIdentityRuntime(
      { DSH__IDENTITY__ES256_PRIVATEKEY: KEYS.privateKeyPem },
      { createPool: () => fakePool() as never },
    );
    expect(runtime.dormant).toBe(true);
    expect(runtime.dormantReasons).toEqual(['no-pg']);
  });

  it('dormantEndpoint 的响应体带 endpoint 名，便于定位是哪个面被关', async () => {
    const res = await probe(dormantEndpoint('/v1/agents', '演示期未配'), '/v1/agents', 'GET');
    expect(res.body).toContain('/v1/agents');
    expect(res.body).toContain('演示期未配');
  });
});

describe('I18 · 激活：三个面各就各位', () => {
  it('PG + 私钥 + 门户密钥 + 静态令牌齐 → 三个面都是真的控制器', () => {
    const runtime = createIdentityRuntime({ ...BASE_ENV }, { createPool: () => fakePool() as never });
    expect(runtime.dormant).toBe(false);
    expect(runtime.dormantReasons).toEqual([]);
    expect(runtime.unavailable).toEqual({});
    expect(runtime.pool).toBeDefined();
    expect(runtime.repository).toBeDefined();
    expect(runtime.tokenService?.kid).toBe('dsh-1');
    expect(runtime.revocationService).toBeDefined();
    expect(runtime.portalAdapter).toBeDefined();
    expect(IDENTITY_ROUTES).toEqual(['/v1/auth/exchange', '/v1/auth/token', '/v1/agents', '/v1/agents/:id/credentials']);
  });

  it('激活态下 /v1/agents 命中未带令牌 → 401（不是 403 休眠、也不是 404）', async () => {
    const runtime = createIdentityRuntime({ ...BASE_ENV }, { createPool: () => fakePool() as never });
    const res = await probe(runtime.agentsController, '/v1/agents', 'GET');
    expect(res.status).toBe(401);
  });

  it('/v1/auth/token 在激活态可用（缺 clientId → 400，说明真控制器在判）', async () => {
    const runtime = createIdentityRuntime({ ...BASE_ENV }, { createPool: () => fakePool() as never });
    const res = await runtime.serviceAuthController.handleHttp({
      method: 'POST',
      path: '/v1/auth/token',
      headers: {},
      body: JSON.stringify({ clientSecret: 'x' }),
    });
    expect(res.status).toBe(400);
    expect(res.body).toContain('clientId');
  });

  it('缺门户密钥 → 只关 exchange 这一面，另两面照常', async () => {
    const env = { ...BASE_ENV } as Record<string, string>;
    delete env.DSH__AUTH__PORTALJWTSECRET;
    const runtime = createIdentityRuntime(env, { createPool: () => fakePool() as never });
    expect(runtime.dormant).toBe(false);
    expect(runtime.unavailable.exchange).toContain('门户密钥');
    expect(runtime.unavailable.agents).toBeUndefined();
    expect((await probe(runtime.authController)).status).toBe(403);
    expect((await probe(runtime.agentsController, '/v1/agents', 'GET')).status).toBe(401);
  });

  it('缺静态令牌 → 只关 agents 这一面', async () => {
    const env = { ...BASE_ENV } as Record<string, string>;
    delete env.DSH__IDENTITY__TOKEN;
    const runtime = createIdentityRuntime(env, { createPool: () => fakePool() as never });
    expect(runtime.unavailable.agents).toContain('静态令牌');
    expect((await probe(runtime.agentsController, '/v1/agents')).status).toBe(403);
    expect((await probe(runtime.serviceAuthController, '/v1/auth/token')).status).toBe(400);
  });

  it('连接串回落：只有 DSH__SESSION__PG__URL 也能激活', () => {
    const env = {
      DSH__SESSION__PG__URL: 'postgres://fake/dsh',
      DSH__IDENTITY__ES256_PRIVATEKEY: KEYS.privateKeyPem,
    } as Record<string, string>;
    const runtime = createIdentityRuntime(env, { createPool: () => fakePool() as never });
    expect(runtime.dormant).toBe(false);
  });

  it('PEM 被 Secret 存成字面 `\\n` 也能装配（两种形态都吃）', () => {
    const escaped = KEYS.privateKeyPem.replace(/\n/g, '\\n');
    expect(escaped).toContain('\\n');
    const runtime = createIdentityRuntime(
      { DSH__IDENTITY__PG__URL: 'postgres://fake/dsh', DSH__IDENTITY__ES256_PRIVATEKEY: escaped },
      { createPool: () => fakePool() as never },
    );
    expect(runtime.dormant).toBe(false);
    // 真签一枚，证明私钥确实被正确还原（不是"字符串塞进去了但解析失败"）
    const issued = runtime.tokenService?.issue({ subject: 'u-1', orgId: 'org-a', actorType: 'user', epoch: 0 });
    expect(issued?.token.split('.')).toHaveLength(3);
  });

  it('kid 可配；未配时是 dsh-1', () => {
    const custom = createIdentityRuntime(
      { ...BASE_ENV, DSH__IDENTITY__ES256_KID: 'dsh-2' } as Record<string, string>,
      { createPool: () => fakePool() as never },
    );
    expect(custom.tokenService?.kid).toBe('dsh-2');
  });
});

describe('I18 · 装配期输入校验', () => {
  it('CLIENTSCOPES：空串 = 空白名单；合法 JSON 原样进 I15', () => {
    expect(parseClientScopes('')).toEqual({});
    expect(parseClientScopes('  ')).toEqual({});
    expect(parseClientScopes('{"agt_1":["event:write","task:rw"]}')).toEqual({ agt_1: ['event:write', 'task:rw'] });
  });

  it('CLIENTSCOPES 形状错 → 抛错（装配错就启动失败，不静默成空白名单）', () => {
    expect(() => parseClientScopes('{oops')).toThrow(/不是合法 JSON/);
    expect(() => parseClientScopes('[]')).toThrow(/必须是对象/);
    expect(() => parseClientScopes('{"a":"event:write"}')).toThrow(/必须是字符串数组/);
    expect(() => parseClientScopes('{"a":[1]}')).toThrow(/必须是字符串数组/);
  });

  it('CLIENTSCOPES 里出现词表外的词 → I15 装配期就抛（不是等到请求）', () => {
    expect(() =>
      createIdentityRuntime(
        { ...BASE_ENV, DSH__IDENTITY__CLIENTSCOPES: '{"agt_1":["task:read"]}' } as Record<string, string>,
        { createPool: () => fakePool() as never },
      ),
    ).toThrow(/词表/);
  });
});

/**
 * B37-I08：`AuthTokenController.adminToken` 的**装配**（不是控制器自身逻辑——那部分在
 * `service-auth.controller.test.ts` 已覆盖）。
 *
 * 口径变更（安全补丁：先验服务凭据、再判长效闸）：无凭据者的请求恒 `401`，**管理头对错在行为上
 * 不可观测**——这正是目的（不许把共享密钥当有效性 oracle）。故这里退成两层断言：
 *   1. 行为层：管理头 对/错/缺失/空串 四种组合一律 `401`，且响应体**逐字相同**；
 *   2. 装配层：字段级证明 `DSH__AUDIT__ADMINTOKEN` 有值才真传进 `adminToken`，缺/空串 ⇒ 空串
 *      （控制器内 fail-closed）。
 */
describe('B37-I08 · 装配：管理凭据（DSH__AUDIT__ADMINTOKEN）注入长效档闸', () => {
  const ADMIN = 'adm-装配-凭据';
  const LONG_BODY = JSON.stringify({ clientId: 'svc-fourlib', clientSecret: 'x', ttlClass: 'long' });

  async function askLong(
    runtime: ReturnType<typeof createIdentityRuntime>,
    headers: Record<string, string | undefined>,
  ): Promise<{ status: number; body: string }> {
    const res = await runtime.serviceAuthController.handleHttp({
      method: 'POST',
      path: '/v1/auth/token',
      headers,
      body: LONG_BODY,
    });
    return { status: res.status, body: res.body };
  }

  /** 装配层读私有字段：控制器逻辑已由行为用例覆盖，这里只证明「有没有真传进去」。 */
  function adminTokenOf(runtime: ReturnType<typeof createIdentityRuntime>): unknown {
    return (runtime.serviceAuthController as unknown as { adminToken?: unknown }).adminToken;
  }

  it('无凭据 + 管理头 对/错/缺失/空串/未配置 ⇒ 一律 401，且响应体逐字相同（密钥不可探测）', async () => {
    const withAdmin = createIdentityRuntime(
      { ...BASE_ENV, DSH__AUDIT__ADMINTOKEN: ADMIN } as Record<string, string>,
      { createPool: () => fakePool() as never },
    );
    const withoutAdmin = createIdentityRuntime({ ...BASE_ENV }, { createPool: () => fakePool() as never });
    const cases: Array<[ReturnType<typeof createIdentityRuntime>, Record<string, string | undefined>]> = [
      [withAdmin, { 'x-admin-token': ADMIN }], // 头正确
      [withAdmin, { 'x-admin-token': 'nope' }], // 头错误
      [withAdmin, {}], // 缺头
      [withAdmin, { 'x-admin-token': '' }], // 空头
      [withoutAdmin, { 'x-admin-token': ADMIN }], // 装配没配凭据
    ];
    const bodies: string[] = [];
    for (const [runtime, headers] of cases) {
      const res = await askLong(runtime, headers);
      expect(res.status).toBe(401);
      // 不得因为管理头对错给出 403 —— 那就是可无限试探的 oracle
      expect(res.body).not.toContain('TOKEN_LONG_TTL_FORBIDDEN');
      bodies.push(res.body);
    }
    expect(new Set(bodies).size).toBe(1);
  });

  it('有 DSH__AUDIT__ADMINTOKEN ⇒ 装配真传入 adminToken；缺 / 空串 ⇒ 空串（控制器内 fail-closed）', () => {
    const configured = createIdentityRuntime(
      { ...BASE_ENV, DSH__AUDIT__ADMINTOKEN: ADMIN } as Record<string, string>,
      { createPool: () => fakePool() as never },
    );
    expect(adminTokenOf(configured)).toBe(ADMIN);

    const missing = createIdentityRuntime({ ...BASE_ENV }, { createPool: () => fakePool() as never });
    expect(adminTokenOf(missing)).toBe('');

    const empty = createIdentityRuntime(
      { ...BASE_ENV, DSH__AUDIT__ADMINTOKEN: '' } as Record<string, string>,
      { createPool: () => fakePool() as never },
    );
    expect(adminTokenOf(empty)).toBe('');
  });
});
