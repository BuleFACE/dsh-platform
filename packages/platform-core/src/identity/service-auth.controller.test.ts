import { describe, expect, it } from 'vitest';
import {
  AuthTokenController,
  SCOPE_VOCABULARY,
  agentCredentialServicePort,
  parseRequestedScope,
  type AgentCredentialRepositoryPort,
  type AuthHttpResponse,
  type ServiceCredentialPort,
  type ServiceEpochPort,
} from './service-auth.controller.js';
import { TokenService, generateEs256KeyPair, type VerifiedToken } from './token.service.js';

const NOW_MS = Date.UTC(2026, 11, 4, 12, 0, 0);
const CLIENT = 'svc-portal';
const SECRET = 'client-secret-value';

function credentialsReturning(result: { ok: true; orgId: string } | { ok: false }): ServiceCredentialPort {
  return { verify: async () => result };
}

interface Harness {
  controller: AuthTokenController;
  verify(token: string): VerifiedToken;
}

function harness(
  options: {
    credentials?: ServiceCredentialPort;
    clientScopes?: Record<string, readonly string[]>;
    epochs?: ServiceEpochPort;
    adminToken?: string;
  } = {},
): Harness {
  const keys = generateEs256KeyPair();
  const tokenService = new TokenService({
    privateKeyPem: keys.privateKeyPem,
    publicKeyPem: keys.publicKeyPem,
    kid: 'kidservice',
    now: () => NOW_MS,
  });
  const controller = new AuthTokenController({
    credentials: options.credentials ?? credentialsReturning({ ok: true, orgId: 'org-a' }),
    tokens: tokenService,
    clientScopes: options.clientScopes ?? { [CLIENT]: ['event:write', 'task:rw'] },
    ...(options.epochs === undefined ? {} : { epochs: options.epochs }),
    ...(options.adminToken === undefined ? {} : { adminToken: options.adminToken }),
    now: () => NOW_MS,
  });
  return { controller, verify: (token: string) => tokenService.verify(token) };
}

function call(
  h: Harness,
  body: unknown,
  path = '/v1/auth/token',
  method = 'POST',
  headers: Record<string, string | undefined> = {},
): Promise<AuthHttpResponse> {
  return h.controller.handleHttp({
    method,
    path,
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function bodyOf(response: AuthHttpResponse): Record<string, unknown> {
  return JSON.parse(response.body) as Record<string, unknown>;
}

describe('I15 · /v1/auth/token 正常路径', () => {
  it('凭据正确 + scope 在白名单内 → service 档 1800s，roles 为空', async () => {
    const h = harness();
    const res = await call(h, { clientId: CLIENT, clientSecret: SECRET, scope: ['event:write'] });
    expect(res.status).toBe(200);
    const body = bodyOf(res);
    expect(body.tokenType).toBe('Bearer');
    expect(body.expiresIn).toBe(1800);
    expect(body.orgId).toBe('org-a');
    expect(body.roles).toEqual([]);
    expect(body.scope).toEqual(['event:write']);

    const verified = h.verify(String(body.accessToken));
    expect(verified.actorType).toBe('service');
    expect(verified.subject).toBe(CLIENT);
    expect(verified.orgId).toBe('org-a');
    expect(verified.roles).toEqual([]);
    expect(verified.scope).toEqual(['event:write']);
    expect(verified.expiresAt - verified.issuedAt).toBe(1800);
  });

  it('不带 scope → 令牌里没有 scope claim，响应 scope 为空数组', async () => {
    const h = harness();
    const res = await call(h, { clientId: CLIENT, clientSecret: SECRET });
    expect(res.status).toBe(200);
    expect(bodyOf(res).scope).toEqual([]);
    expect(h.verify(String(bodyOf(res).accessToken)).scope).toEqual([]);
  });

  it('请求多个词且全在白名单 → 原样透传（顺序不变）', async () => {
    const h = harness();
    const res = await call(h, { clientId: CLIENT, clientSecret: SECRET, scope: ['task:rw', 'event:write'] });
    expect(bodyOf(res).scope).toEqual(['task:rw', 'event:write']);
  });

  it('响应与错误消息里都不出现 clientSecret / clientId', async () => {
    const h = harness();
    const ok = await call(h, { clientId: CLIENT, clientSecret: SECRET, scope: ['event:write'] });
    expect(ok.body).not.toContain(SECRET);
    const fail = await call(h, { clientId: CLIENT, clientSecret: 'wrong-secret' });
    expect(fail.body).not.toContain('wrong-secret');
    expect(fail.body).not.toContain(CLIENT);
  });

  it('词表闸门：必须是契约 8 词的字面量', () => {
    expect([...SCOPE_VOCABULARY]).toEqual([
      'org:read',
      'org:write',
      'preset:rw',
      'task:rw',
      'agent:rw',
      'event:write',
      'session:read',
      'ticker:fire',
    ]);
  });
});

describe('I15 · 凭据与 scope 边界（fail-closed）', () => {
  it('凭据错 → 401 UNAUTHORIZED（不区分主体不存在）', async () => {
    const h = harness({ credentials: credentialsReturning({ ok: false }) });
    const res = await call(h, { clientId: CLIENT, clientSecret: 'nope' });
    expect(res.status).toBe(401);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
  });

  it('缺 clientId / clientSecret → 400 INVALID_ARGUMENT', async () => {
    const h = harness();
    expect((await call(h, { clientSecret: SECRET })).status).toBe(400);
    expect((await call(h, { clientId: CLIENT })).status).toBe(400);
    expect((await call(h, { clientId: '  ', clientSecret: SECRET })).status).toBe(400);
  });

  it('clientId 含点号/空白 → 400', async () => {
    const h = harness();
    expect((await call(h, { clientId: 'svc.portal', clientSecret: SECRET })).status).toBe(400);
    expect((await call(h, { clientId: 'svc portal', clientSecret: SECRET })).status).toBe(400);
  });

  it('请求 scope 超出白名单 → 403 TOKEN_SCOPE_MISMATCH，且不裁剪', async () => {
    const h = harness();
    const res = await call(h, { clientId: CLIENT, clientSecret: SECRET, scope: ['event:write', 'org:write'] });
    expect(res.status).toBe(403);
    const body = bodyOf(res);
    expect(body).toMatchObject({ error: { code: 'TOKEN_SCOPE_MISMATCH' } });
    const details = (body.error as { details: { beyond: string[] } }).details;
    expect(details.beyond).toEqual(['org:write']);
    expect(res.body).not.toContain('accessToken');
  });

  it('白名单为空的 client → 任何 scope 都 403；不带 scope 仍可拿令牌', async () => {
    const h = harness({ clientScopes: {} });
    expect((await call(h, { clientId: CLIENT, clientSecret: SECRET, scope: ['event:write'] })).status).toBe(403);
    expect((await call(h, { clientId: CLIENT, clientSecret: SECRET })).status).toBe(200);
  });

  it('scope 形状非法 → 400（非数组 / 空数组 / 含空项 / 非字符串 / 重复 / 词表外）', async () => {
    const h = harness();
    for (const scope of ['event:write', [], [''], [1], ['event:write', 'event:write'], ['task:read']]) {
      const res = await call(h, { clientId: CLIENT, clientSecret: SECRET, scope });
      expect(res.status).toBe(400);
      expect(bodyOf(res)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    }
  });

  it('装配时白名单含词表外的词 → 构造即抛（启动期失败，别等运行期）', () => {
    expect(
      () =>
        new AuthTokenController({
          credentials: credentialsReturning({ ok: true, orgId: 'org-a' }),
          tokens: {
            issue: () => {
              throw new Error('不应被调用');
            },
          },
          clientScopes: { [CLIENT]: ['task:read'] },
        }),
    ).toThrow(/词表/);
  });

  it('body 不是 JSON / 不是对象 → 400；非 POST / 未知路径 → 404', async () => {
    const h = harness();
    expect((await call(h, '{oops')).status).toBe(400);
    expect((await call(h, '[]')).status).toBe(400);
    expect((await call(h, { clientId: CLIENT, clientSecret: SECRET }, '/v1/auth/token', 'GET')).status).toBe(404);
    expect((await call(h, { clientId: CLIENT, clientSecret: SECRET }, '/v1/auth/other')).status).toBe(404);
  });

  it('凭据端口抛错 → 503（不降级成 401，避免"库挂了"被当成"凭据错"）', async () => {
    const h = harness({
      credentials: {
        verify: async () => {
          throw new Error('pg down');
        },
      },
    });
    const res = await call(h, { clientId: CLIENT, clientSecret: SECRET });
    expect(res.status).toBe(503);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'UPSTREAM_UNAVAILABLE' } });
  });

  it('epoch 端口：拿到就写进令牌，抛错则 503 不签发', async () => {
    const ok = harness({ epochs: { epochOf: async () => 7 } });
    const res = await call(ok, { clientId: CLIENT, clientSecret: SECRET });
    expect(ok.verify(String(bodyOf(res).accessToken)).epoch).toBe(7);

    const broken = harness({
      epochs: {
        epochOf: async () => {
          throw new Error('revocation down');
        },
      },
    });
    expect((await call(broken, { clientId: CLIENT, clientSecret: SECRET })).status).toBe(503);
  });
});

describe('I15 · I10 凭据仓储适配（scrypt 哈希比对，明文不落库）', () => {
  it('verifyCredential 成功 → 端口回 orgId；任何失败原因都压成 ok:false', async () => {
    const calls: Array<{ agentId: string; secret: string }> = [];
    const repository: AgentCredentialRepositoryPort = {
      verifyCredential: async (input) => {
        calls.push({ agentId: input.agentId, secret: input.secret });
        if (input.secret === SECRET) return { ok: true, agent: { orgId: 'org-a', status: 'active' }, credential: {} };
        return { ok: false, reason: 'mismatch' };
      },
    };
    const port = agentCredentialServicePort(repository);
    await expect(port.verify({ clientId: CLIENT, clientSecret: SECRET })).resolves.toEqual({ ok: true, orgId: 'org-a' });
    await expect(port.verify({ clientId: CLIENT, clientSecret: 'bad' })).resolves.toEqual({ ok: false });
    expect(calls).toHaveLength(2);
  });

  it('仓储抛错也归一成 ok:false（上层只回 401，不泄露库状态）', async () => {
    const port = agentCredentialServicePort({
      verifyCredential: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    await expect(port.verify({ clientId: CLIENT, clientSecret: SECRET })).resolves.toEqual({ ok: false });
  });
});

describe('I15 · scope 解析纯函数', () => {
  it('缺省 / null 视为"不要范围"，其余逐项校验', () => {
    expect(parseRequestedScope(undefined)).toEqual({ kind: 'ok', scope: [] });
    expect(parseRequestedScope(null)).toEqual({ kind: 'ok', scope: [] });
    expect(parseRequestedScope(['ticker:fire'])).toEqual({ kind: 'ok', scope: ['ticker:fire'] });
    expect(parseRequestedScope('ticker:fire').kind).toBe('bad');
  });
});

/* ─────────────────────── B37-I08 · 长效档 serviceLong（判据 4：只管理面可签） ─────────────────────── */

const ADMIN = 'admin-token-value-1';

describe('B37-I08 · 长效档 serviceLong：只管理面可签（fail-closed）', () => {
  it('管理凭据正确 + ttlClass=long ⇒ 200，expiresIn=2592000，act 仍是 service、ttlClass=long', async () => {
    const h = harness({ adminToken: ADMIN });
    const res = await call(
      h,
      { clientId: CLIENT, clientSecret: SECRET, ttlClass: 'long', scope: ['event:write'] },
      '/v1/auth/token',
      'POST',
      { 'x-admin-token': ADMIN },
    );
    expect(res.status).toBe(200);
    const body = bodyOf(res);
    // 按实际签出的档回显（不是写死 1800）
    expect(body.expiresIn).toBe(2592000);
    expect(body.orgId).toBe('org-a');
    expect(body.scope).toEqual(['event:write']);

    const verified = h.verify(String(body.accessToken));
    expect(verified.actorType).toBe('service');
    expect(verified.ttlClass).toBe('long');
    expect(verified.expiresAt - verified.issuedAt).toBe(2592000);
  });

  it('【必红证据】缺 X-Admin-Token ⇒ 403 TOKEN_LONG_TTL_FORBIDDEN，且**不降级成 1800s 静默签**', async () => {
    const h = harness({ adminToken: ADMIN });
    const res = await call(h, { clientId: CLIENT, clientSecret: SECRET, ttlClass: 'long' });
    expect(res.status).toBe(403);
    const body = bodyOf(res);
    expect(body).toMatchObject({ error: { code: 'TOKEN_LONG_TTL_FORBIDDEN', details: { field: 'ttlClass' } } });
    // 关键：没有任何令牌被签出来（降级签 1800s 会让调用方以为拿到了 30 天）
    expect(body.accessToken).toBeUndefined();
  });

  it('【必红证据】普通 client 凭据 + ttlClass=long（无管理凭据）⇒ 403：客户端凭据/普通 agent 不可自签长效', async () => {
    // 凭据完全正确、白名单也够，但就是没有管理面凭据 —— 一律不许签长效
    const h = harness({
      adminToken: ADMIN,
      credentials: credentialsReturning({ ok: true, orgId: 'org-a' }),
      clientScopes: { [CLIENT]: ['org:read', 'event:write'] },
    });
    const res = await call(h, { clientId: CLIENT, clientSecret: SECRET, ttlClass: 'long', scope: ['org:read'] });
    expect(res.status).toBe(403);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'TOKEN_LONG_TTL_FORBIDDEN' } });
  });

  it('错 X-Admin-Token ⇒ 403（常量时间比较，不因"前缀对"而放行）', async () => {
    const h = harness({ adminToken: ADMIN });
    const res = await call(
      h,
      { clientId: CLIENT, clientSecret: SECRET, ttlClass: 'long' },
      '/v1/auth/token',
      'POST',
      { 'x-admin-token': `${ADMIN}-wrong` },
    );
    expect(res.status).toBe(403);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'TOKEN_LONG_TTL_FORBIDDEN' } });
  });

  it('未配置管理凭据（装配缺失）⇒ 一律 403：空配置 fail-closed，不是"谁都放行"', async () => {
    const h = harness(); // 不传 adminToken
    for (const headers of [{}, { 'x-admin-token': '' }, { 'x-admin-token': 'anything' }]) {
      const res = await call(
        h,
        { clientId: CLIENT, clientSecret: SECRET, ttlClass: 'long' },
        '/v1/auth/token',
        'POST',
        headers,
      );
      expect(res.status).toBe(403);
      expect(bodyOf(res)).toMatchObject({ error: { code: 'TOKEN_LONG_TTL_FORBIDDEN' } });
    }
  });

  it('不带 ttlClass ⇒ 老行为逐字不变：1800s、无管理凭据也照发', async () => {
    const h = harness({ adminToken: ADMIN });
    const res = await call(h, { clientId: CLIENT, clientSecret: SECRET });
    expect(res.status).toBe(200);
    expect(bodyOf(res).expiresIn).toBe(1800);
    const verified = h.verify(String(bodyOf(res).accessToken));
    expect(verified.ttlClass).toBeUndefined();
    expect(verified.expiresAt - verified.issuedAt).toBe(1800);
  });

  it('ttlClass 闭集外的值 ⇒ 400 INVALID_ARGUMENT（不静默忽略、不降级）', async () => {
    const h = harness({ adminToken: ADMIN });
    for (const bad of ['short', '', 'LONG', 1, true, {}]) {
      const res = await call(
        h,
        { clientId: CLIENT, clientSecret: SECRET, ttlClass: bad },
        '/v1/auth/token',
        'POST',
        { 'x-admin-token': ADMIN },
      );
      expect(res.status).toBe(400);
      expect(bodyOf(res)).toMatchObject({ error: { code: 'INVALID_ARGUMENT', details: { field: 'ttlClass' } } });
    }
  });

  it('判据 5：long 签发走**同一条** epoch 路径 —— epochOf 被调用、令牌带该值', async () => {
    let calls = 0;
    const epochs: ServiceEpochPort = {
      epochOf: async (principalId: string) => {
        calls += 1;
        expect(principalId).toBe(CLIENT);
        return 4;
      },
    };
    const h = harness({ adminToken: ADMIN, epochs });
    const res = await call(
      h,
      { clientId: CLIENT, clientSecret: SECRET, ttlClass: 'long' },
      '/v1/auth/token',
      'POST',
      { 'x-admin-token': ADMIN },
    );
    expect(res.status).toBe(200);
    expect(calls).toBe(1);
    expect(h.verify(String(bodyOf(res).accessToken)).epoch).toBe(4);
  });

  it('判据 5：epoch 不可用 ⇒ 503（long 与既有档同样 fail-closed，不签名不出来的令牌）', async () => {
    const epochs: ServiceEpochPort = {
      epochOf: async () => {
        throw new Error('pg down');
      },
    };
    const h = harness({ adminToken: ADMIN, epochs });
    const res = await call(
      h,
      { clientId: CLIENT, clientSecret: SECRET, ttlClass: 'long' },
      '/v1/auth/token',
      'POST',
      { 'x-admin-token': ADMIN },
    );
    expect(res.status).toBe(503);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'UPSTREAM_UNAVAILABLE' } });
  });

  it('scope 收敛对 long 同样生效：越界 ⇒ 403 TOKEN_SCOPE_MISMATCH（不因长效放宽）', async () => {
    const h = harness({ adminToken: ADMIN });
    const res = await call(
      h,
      { clientId: CLIENT, clientSecret: SECRET, ttlClass: 'long', scope: ['org:read'] },
      '/v1/auth/token',
      'POST',
      { 'x-admin-token': ADMIN },
    );
    expect(res.status).toBe(403);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'TOKEN_SCOPE_MISMATCH' } });
  });

  it('凭据错 + 管理凭据对 ⇒ 仍 401（长效不是"绕过客户端凭据"的后门）', async () => {
    const h = harness({ adminToken: ADMIN, credentials: credentialsReturning({ ok: false }) });
    const res = await call(
      h,
      { clientId: CLIENT, clientSecret: 'wrong', ttlClass: 'long' },
      '/v1/auth/token',
      'POST',
      { 'x-admin-token': ADMIN },
    );
    expect(res.status).toBe(401);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
  });

  /*
   * B37-I08 安全补丁：`/v1/auth/token` 是 selfAuth（无前置鉴权），所以「长效闸」必须排在服务凭据
   * 校验**之后**。否则无凭据者发 `ttlClass:'long'`，就能把 `X-Admin-Token` 的对错读成
   * 「头对 ⇒ 401 / 头错 ⇒ 403」，把共享管理密钥（`DSH__AUDIT__ADMINTOKEN`）当成有效性 oracle 试探。
   * 下面两条锁死：**无凭据者恒 401，且响应与头对错无关**。
   */

  it('无凭据（客户端凭据错）+ 正确的 X-Admin-Token + ttlClass=long ⇒ 401，**不得** 403', async () => {
    const h = harness({ adminToken: ADMIN, credentials: credentialsReturning({ ok: false }) });
    const res = await call(
      h,
      { clientId: CLIENT, clientSecret: 'wrong', ttlClass: 'long' },
      '/v1/auth/token',
      'POST',
      { 'x-admin-token': ADMIN },
    );
    expect(res.status).toBe(401);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
    // 管理密钥正确与否都不能在响应里留下任何痕迹
    expect(res.body).not.toContain('TOKEN_LONG_TTL_FORBIDDEN');
    expect(res.body).not.toContain('x-admin-token');
  });

  it('无凭据 + 缺失/错误/含空白的 X-Admin-Token + ttlClass=long ⇒ 与「头正确」逐字同 401（不可区分）', async () => {
    const h = harness({ adminToken: ADMIN, credentials: credentialsReturning({ ok: false }) });
    const headerVariants: Array<Record<string, string | undefined>> = [
      {},
      { 'x-admin-token': '' },
      { 'x-admin-token': `${ADMIN}-wrong` },
      { 'x-admin-token': ` ${ADMIN}` },
    ];
    for (const headers of headerVariants) {
      const res = await call(h, { clientId: CLIENT, clientSecret: 'wrong', ttlClass: 'long' }, '/v1/auth/token', 'POST', headers);
      expect(res.status).toBe(401);
      expect(bodyOf(res)).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
    }
  });

  it('管理凭据含空白 ⇒ 403（照抄 internal-preset 守卫的「不许含空白」，不是 trim 后放行）', async () => {
    const h = harness({ adminToken: ADMIN });
    for (const provided of [`${ADMIN} `, ` ${ADMIN}`, `${ADMIN}\t`]) {
      const res = await call(
        h,
        { clientId: CLIENT, clientSecret: SECRET, ttlClass: 'long' },
        '/v1/auth/token',
        'POST',
        { 'x-admin-token': provided },
      );
      expect(res.status).toBe(403);
      expect(bodyOf(res)).toMatchObject({ error: { code: 'TOKEN_LONG_TTL_FORBIDDEN' } });
    }
  });
});
