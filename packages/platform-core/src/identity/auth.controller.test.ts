import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PortalAuthAdapter } from './portal-auth.adapter.js';
import {
  AuthExchangeController,
  SCOPE_VOCABULARY,
  USER_SCOPE_BY_ROLE,
  toPlatformRole,
  type AuthHttpRequest,
  type AuthHttpResponse,
  type EpochPort,
  type OrgMembershipPort,
} from './auth.controller.js';
import { TokenService, generateEs256KeyPair, type VerifiedToken } from './token.service.js';

const SECRET = 'portal-jwt-secret-for-test';
const NOW_MS = Date.UTC(2026, 11, 4, 12, 0, 0);

function b64(input: string): string {
  return Buffer.from(input, 'utf8').toString('base64url');
}

/** 造一个门户形状的 HS256 令牌（claims 与 LibreChat 一致：id/username/provider/email/issuedAtMs）。 */
function portalToken(
  overrides: Record<string, unknown> = {},
  options: { secret?: string; alg?: string; expire?: boolean } = {},
): string {
  const issuedAtMs = (overrides.issuedAtMs as number | undefined) ?? NOW_MS - 1_000;
  const payload: Record<string, unknown> = {
    id: 'u-1',
    username: 'alice',
    provider: 'local',
    email: 'alice@example.test',
    issuedAtMs,
    ...overrides,
  };
  if (options.expire === true) payload.exp = Math.floor(NOW_MS / 1000) - 10;
  const header = { alg: options.alg ?? 'HS256', typ: 'JWT' };
  const signing = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(payload))}`;
  const signature = createHmac('sha256', options.secret ?? SECRET).update(signing).digest('base64url');
  return `${signing}.${signature}`;
}

function org(id: string, members: Array<{ uid: string; role: string }>) {
  return { orgId: id, members };
}

function orgsReturning(...hits: Array<ReturnType<typeof org>>): OrgMembershipPort {
  return { findByMemberUid: async () => hits };
}

interface Harness {
  controller: AuthExchangeController;
  tokenService: TokenService;
  verify(token: string): VerifiedToken;
}

function harness(
  orgs: OrgMembershipPort,
  extra: { epochs?: EpochPort } = {},
): Harness {
  const keys = generateEs256KeyPair();
  const tokenService = new TokenService({
    privateKeyPem: keys.privateKeyPem,
    publicKeyPem: keys.publicKeyPem,
    kid: 'kidsmoke',
    now: () => NOW_MS,
  });
  const portal = new PortalAuthAdapter({
    baseUrl: 'http://portal.test:3080',
    jwtSecret: SECRET,
    now: () => NOW_MS,
  });
  const controller = new AuthExchangeController({
    portal,
    orgs,
    tokens: tokenService,
    now: () => NOW_MS,
    ...(extra.epochs === undefined ? {} : { epochs: extra.epochs }),
  });
  return { controller, tokenService, verify: (token: string) => tokenService.verify(token) };
}

function req(token: string | undefined, path = '/v1/auth/exchange', method = 'POST'): AuthHttpRequest {
  return {
    method,
    path,
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  };
}

function bodyOf(response: AuthHttpResponse): Record<string, unknown> {
  return JSON.parse(response.body) as Record<string, unknown>;
}

describe('I14 · /v1/auth/exchange 正常路径', () => {
  it('单组织 owner：签发 user 档令牌，响应形状与契约 A1 对齐', async () => {
    const h = harness(orgsReturning(org('org-a', [{ uid: 'u-1', role: 'owner' }])));
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(200);
    const body = bodyOf(res);
    expect(body.tokenType).toBe('Bearer');
    expect(body.expiresIn).toBe(3600);
    expect(body.orgId).toBe('org-a');
    expect(body.roles).toEqual(['owner']);
    expect(body.scope).toEqual([...SCOPE_VOCABULARY]);

    const verified = h.verify(String(body.accessToken));
    expect(verified.actorType).toBe('user');
    expect(verified.subject).toBe('u-1');
    expect(verified.orgId).toBe('org-a');
    expect(verified.roles).toEqual(['owner']);
    expect(verified.scope).toEqual([...SCOPE_VOCABULARY]);
    expect(verified.expiresAt - verified.issuedAt).toBe(3600);
  });

  it('member：拿 6 词，不含 org:write 与 ticker:fire', async () => {
    const h = harness(orgsReturning(org('org-a', [{ uid: 'u-1', role: 'member' }])));
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(200);
    const body = bodyOf(res);
    expect(body.roles).toEqual(['member']);
    expect(body.scope).toEqual(['org:read', 'preset:rw', 'task:rw', 'agent:rw', 'event:write', 'session:read']);
    const verified = h.verify(String(body.accessToken));
    expect(verified.scope).not.toContain('org:write');
    expect(verified.scope).not.toContain('ticker:fire');
  });

  it('门户 admin → 平台 owner（§2.4 映射）', async () => {
    expect(toPlatformRole('admin')).toBe('owner');
    expect(toPlatformRole('ADMIN')).toBe('owner');
    expect(toPlatformRole('user')).toBe('member');
    expect(toPlatformRole(undefined)).toBe('member');

    const h = harness(orgsReturning(org('org-a', [{ uid: 'u-1', role: 'admin' }])));
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(bodyOf(res).roles).toEqual(['owner']);
  });

  it('scope 表：基础 8 词逐字保留，B32-I09 增补三词（词表漂移闸门）', () => {
    expect([...SCOPE_VOCABULARY]).toEqual([
      'org:read',
      'org:write',
      'preset:rw',
      'task:rw',
      'agent:rw',
      'event:write',
      'session:read',
      'ticker:fire',
      'session:rw',
      'plugin:rw',
      'mcp:rw',
    ]);
    expect([...USER_SCOPE_BY_ROLE.owner]).toEqual([...SCOPE_VOCABULARY]);
    for (const word of USER_SCOPE_BY_ROLE.member) {
      expect(SCOPE_VOCABULARY).toContain(word);
    }
  });

  it('B32-I09 三新词在词表内，且 owner 令牌带上；member 仍只拿日常 6 词', () => {
    for (const word of ['session:rw', 'plugin:rw', 'mcp:rw']) {
      expect(SCOPE_VOCABULARY).toContain(word);
      expect(USER_SCOPE_BY_ROLE.owner).toContain(word);
    }
    for (const word of ['session:rw', 'plugin:rw', 'mcp:rw']) {
      expect(USER_SCOPE_BY_ROLE.member).not.toContain(word);
    }
  });
});

describe('I14 · 门户令牌校验（fail-closed）', () => {
  it('缺 Authorization → 401 UNAUTHORIZED', async () => {
    const h = harness(orgsReturning(org('org-a', [{ uid: 'u-1', role: 'owner' }])));
    const res = await h.controller.handleHttp(req(undefined));
    expect(res.status).toBe(401);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
  });

  it('签名不符（另一把 secret）→ 401', async () => {
    const h = harness(orgsReturning(org('org-a', [{ uid: 'u-1', role: 'owner' }])));
    const res = await h.controller.handleHttp(req(portalToken({}, { secret: 'wrong-secret' })));
    expect(res.status).toBe(401);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
  });

  it('算法不是 HS256 → 401', async () => {
    const h = harness(orgsReturning(org('org-a', [{ uid: 'u-1', role: 'owner' }])));
    const res = await h.controller.handleHttp(req(portalToken({}, { alg: 'none' })));
    expect(res.status).toBe(401);
  });

  it('门户 exp 已过 → 401', async () => {
    const h = harness(orgsReturning(org('org-a', [{ uid: 'u-1', role: 'owner' }])));
    const res = await h.controller.handleHttp(req(portalToken({}, { expire: true })));
    expect(res.status).toBe(401);
  });

  it('iat 超过 maxTokenAgeSeconds（300s）→ 401，且不外泄"太旧/过期"的区别', async () => {
    const h = harness(orgsReturning(org('org-a', [{ uid: 'u-1', role: 'owner' }])));
    const res = await h.controller.handleHttp(req(portalToken({ issuedAtMs: NOW_MS - 301_000 })));
    expect(res.status).toBe(401);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
    // 299s 仍新鲜
    const ok = await h.controller.handleHttp(req(portalToken({ issuedAtMs: NOW_MS - 299_000 })));
    expect(ok.status).toBe(200);
  });

  it('装配方忘了传 maxTokenAgeSeconds 也按契约 300s 卡（适配器默认 900s 不生效）', async () => {
    // 门户适配器自己只卡 900s：700s 前签的令牌它能过，控制器必须拦下。
    const h = harness(orgsReturning(org('org-a', [{ uid: 'u-1', role: 'owner' }])));
    const res = await h.controller.handleHttp(req(portalToken({ issuedAtMs: NOW_MS - 700_000 })));
    expect(res.status).toBe(401);
  });
});

describe('I14 · 组织归属（不猜）', () => {
  it('不在任何 org 成员里 → 403 ORG_MISMATCH', async () => {
    const h = harness(orgsReturning(org('org-a', [{ uid: 'u-other', role: 'owner' }])));
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(403);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'ORG_MISMATCH' } });
  });

  it('零命中（仓储返回空）→ 403 ORG_MISMATCH', async () => {
    const h = harness(orgsReturning());
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(403);
  });

  it('命中多组织且未指定 → 409 ORG_AMBIGUOUS（带 candidates）', async () => {
    const h = harness(
      orgsReturning(org('org-a', [{ uid: 'u-1', role: 'owner' }]), org('org-b', [{ uid: 'u-1', role: 'member' }])),
    );
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(409);
    const body = bodyOf(res);
    expect(body).toMatchObject({ error: { code: 'ORG_AMBIGUOUS' } });
    expect((body.error as { details: { candidates: string[] } }).details.candidates).toEqual(['org-a', 'org-b']);
  });

  it('命中多组织 + ?org=org-b → 取该组织与其角色', async () => {
    const h = harness(
      orgsReturning(org('org-a', [{ uid: 'u-1', role: 'owner' }]), org('org-b', [{ uid: 'u-1', role: 'member' }])),
    );
    const res = await h.controller.handleHttp(req(portalToken(), '/v1/auth/exchange?org=org-b'));
    expect(res.status).toBe(200);
    const body = bodyOf(res);
    expect(body.orgId).toBe('org-b');
    expect(body.roles).toEqual(['member']);
  });

  it('?org= 不在命中里 → 403 ORG_MISMATCH（不是 404，不泄露组织存在性）', async () => {
    const h = harness(orgsReturning(org('org-a', [{ uid: 'u-1', role: 'owner' }])));
    const res = await h.controller.handleHttp(req(portalToken(), '/v1/auth/exchange?org=org-z'));
    expect(res.status).toBe(403);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'ORG_MISMATCH' } });
  });

  it('?org= 形状非法 → 400 INVALID_ARGUMENT', async () => {
    const h = harness(orgsReturning(org('org-a', [{ uid: 'u-1', role: 'owner' }])));
    for (const bad of ['org.a', 'org%20a']) {
      const res = await h.controller.handleHttp(req(portalToken(), `/v1/auth/exchange?org=${bad}`));
      expect(res.status).toBe(400);
      expect(bodyOf(res)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    }
  });
});

describe('I14 · 吊销代数与错误兜底', () => {
  it('epoch 端口给 3 → 令牌 epoch=3', async () => {
    const h = harness(orgsReturning(org('org-a', [{ uid: 'u-1', role: 'owner' }])), {
      epochs: { epochOf: async () => 3 },
    });
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(200);
    expect(h.verify(String(bodyOf(res).accessToken)).epoch).toBe(3);
  });

  it('epoch 查不到（抛错）→ 503，不签发', async () => {
    const h = harness(orgsReturning(org('org-a', [{ uid: 'u-1', role: 'owner' }])), {
      epochs: {
        epochOf: async () => {
          throw new Error('pg down');
        },
      },
    });
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(503);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'UPSTREAM_UNAVAILABLE' } });
  });

  it('org 查询抛错 → 503', async () => {
    const h = harness({
      findByMemberUid: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(503);
  });

  it('非 POST 与未知路径 → 404 NOT_FOUND（§5 无 405）', async () => {
    const h = harness(orgsReturning(org('org-a', [{ uid: 'u-1', role: 'owner' }])));
    expect((await h.controller.handleHttp(req(portalToken(), '/v1/auth/exchange', 'GET'))).status).toBe(404);
    expect((await h.controller.handleHttp(req(portalToken(), '/v1/auth/other'))).status).toBe(404);
  });
});
