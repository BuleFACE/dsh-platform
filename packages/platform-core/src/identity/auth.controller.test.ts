import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import path from 'node:path';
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
  type OrgMembershipEntry,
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

/* ───────────────────────────── 假端口 ───────────────────────────── */

/**
 * 固定返回的端口（既有用例用）。
 * 入参是「该 uid 在 `org_membership` 里的行」——注意形状不是 `{orgId, members[]}`：
 * B35-I12 起读侧按 `user_id` 收窄，每一行都已经是这个 uid 自己的。
 */
function membershipsOf(...entries: OrgMembershipEntry[]): OrgMembershipPort {
  return { listMembershipsByUid: async () => entries.map((entry) => ({ ...entry })) };
}

/**
 * 可变的内存 `org_membership`（`user_id → orgId → role`）。
 * 每个方法都真在这里增删改，`listMembershipsByUid` 每次调用都**现读**这张表——
 * 「移除后下一次 exchange 立即 403」「角色变更后 scope 跟随」这两条就是这么跑出来的，
 * 没有任何一处把结果写死在测试里。
 */
class FakeMemberships implements OrgMembershipPort {
  private readonly rows = new Map<string, Map<string, string>>();
  /** 端口被调用的次数（证明「每次都查表」，没有进程内缓存）。 */
  calls = 0;

  seed(uid: string, orgId: string, role: string): this {
    const table = this.rows.get(uid) ?? new Map<string, string>();
    table.set(orgId, role);
    this.rows.set(uid, table);
    return this;
  }

  /** 物理删行（与 `PgOrgMembersStore.delete` 同语义：没有软删）。 */
  remove(uid: string, orgId: string): void {
    this.rows.get(uid)?.delete(orgId);
  }

  setRole(uid: string, orgId: string, role: string): void {
    const table = this.rows.get(uid);
    if (table === undefined || !table.has(orgId)) throw new Error(`FakeMemberships：${uid} 不在 ${orgId}`);
    table.set(orgId, role);
  }

  async listMembershipsByUid(uid: string): Promise<OrgMembershipEntry[]> {
    this.calls += 1;
    const table = this.rows.get(uid);
    if (table === undefined) return [];
    return [...table.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([orgId, role]) => ({ orgId, role }));
  }
}

interface Harness {
  controller: AuthExchangeController;
  tokenService: TokenService;
  verify(token: string): VerifiedToken;
}

function harness(orgs: OrgMembershipPort, extra: { epochs?: EpochPort } = {}): Harness {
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

function req(token: string | undefined, path_ = '/v1/auth/exchange', method = 'POST'): AuthHttpRequest {
  return {
    method,
    path: path_,
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  };
}

function bodyOf(response: AuthHttpResponse): Record<string, unknown> {
  return JSON.parse(response.body) as Record<string, unknown>;
}

describe('I14 · /v1/auth/exchange 正常路径', () => {
  it('单组织 owner：签发 user 档令牌，响应形状与契约 A1 对齐', async () => {
    const h = harness(membershipsOf({ orgId: 'org-a', role: 'owner' }));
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
    const h = harness(membershipsOf({ orgId: 'org-a', role: 'member' }));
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

    const h = harness(membershipsOf({ orgId: 'org-a', role: 'admin' }));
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
    const h = harness(membershipsOf({ orgId: 'org-a', role: 'owner' }));
    const res = await h.controller.handleHttp(req(undefined));
    expect(res.status).toBe(401);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
  });

  it('签名不符（另一把 secret）→ 401', async () => {
    const h = harness(membershipsOf({ orgId: 'org-a', role: 'owner' }));
    const res = await h.controller.handleHttp(req(portalToken({}, { secret: 'wrong-secret' })));
    expect(res.status).toBe(401);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
  });

  it('算法不是 HS256 → 401', async () => {
    const h = harness(membershipsOf({ orgId: 'org-a', role: 'owner' }));
    const res = await h.controller.handleHttp(req(portalToken({}, { alg: 'none' })));
    expect(res.status).toBe(401);
  });

  it('门户 exp 已过 → 401', async () => {
    const h = harness(membershipsOf({ orgId: 'org-a', role: 'owner' }));
    const res = await h.controller.handleHttp(req(portalToken({}, { expire: true })));
    expect(res.status).toBe(401);
  });

  it('iat 超过 maxTokenAgeSeconds（300s）→ 401，且不外泄"太旧/过期"的区别', async () => {
    const h = harness(membershipsOf({ orgId: 'org-a', role: 'owner' }));
    const res = await h.controller.handleHttp(req(portalToken({ issuedAtMs: NOW_MS - 301_000 })));
    expect(res.status).toBe(401);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
    // 299s 仍新鲜
    const ok = await h.controller.handleHttp(req(portalToken({ issuedAtMs: NOW_MS - 299_000 })));
    expect(ok.status).toBe(200);
  });

  it('装配方忘了传 maxTokenAgeSeconds 也按契约 300s 卡（适配器默认 900s 不生效）', async () => {
    // 门户适配器自己只卡 900s：700s 前签的令牌它能过，控制器必须拦下。
    const h = harness(membershipsOf({ orgId: 'org-a', role: 'owner' }));
    const res = await h.controller.handleHttp(req(portalToken({ issuedAtMs: NOW_MS - 700_000 })));
    expect(res.status).toBe(401);
  });
});

describe('I14 · 组织归属（不猜）', () => {
  it('不在任何 org 成员里 → 403 ORG_MISMATCH', async () => {
    // 别人（u-other）在 org-a 是 owner，与 u-1 无关
    const h = harness(new FakeMemberships().seed('u-other', 'org-a', 'owner'));
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(403);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'ORG_MISMATCH' } });
  });

  it('零命中（端口返回空）→ 403 ORG_MISMATCH', async () => {
    const h = harness(membershipsOf());
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(403);
  });

  it('命中多组织且未指定 → 409 ORG_AMBIGUOUS（带 candidates）', async () => {
    const h = harness(
      membershipsOf({ orgId: 'org-a', role: 'owner' }, { orgId: 'org-b', role: 'member' }),
    );
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(409);
    const body = bodyOf(res);
    expect(body).toMatchObject({ error: { code: 'ORG_AMBIGUOUS' } });
    expect((body.error as { details: { candidates: string[] } }).details.candidates).toEqual(['org-a', 'org-b']);
  });

  it('命中多组织 + ?org=org-b → 取该组织与其角色', async () => {
    const h = harness(
      membershipsOf({ orgId: 'org-a', role: 'owner' }, { orgId: 'org-b', role: 'member' }),
    );
    const res = await h.controller.handleHttp(req(portalToken(), '/v1/auth/exchange?org=org-b'));
    expect(res.status).toBe(200);
    const body = bodyOf(res);
    expect(body.orgId).toBe('org-b');
    expect(body.roles).toEqual(['member']);
  });

  it('?org= 不在命中里 → 403 ORG_MISMATCH（不是 404，不泄露组织存在性）', async () => {
    const h = harness(membershipsOf({ orgId: 'org-a', role: 'owner' }));
    const res = await h.controller.handleHttp(req(portalToken(), '/v1/auth/exchange?org=org-z'));
    expect(res.status).toBe(403);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'ORG_MISMATCH' } });
  });

  it('?org= 形状非法 → 400 INVALID_ARGUMENT', async () => {
    const h = harness(membershipsOf({ orgId: 'org-a', role: 'owner' }));
    for (const bad of ['org.a', 'org%20a']) {
      const res = await h.controller.handleHttp(req(portalToken(), `/v1/auth/exchange?org=${bad}`));
      expect(res.status).toBe(400);
      expect(bodyOf(res)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    }
  });
});

describe('I14 · 吊销代数与错误兜底', () => {
  it('epoch 端口给 3 → 令牌 epoch=3', async () => {
    const h = harness(membershipsOf({ orgId: 'org-a', role: 'owner' }), {
      epochs: { epochOf: async () => 3 },
    });
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(200);
    expect(h.verify(String(bodyOf(res).accessToken)).epoch).toBe(3);
  });

  it('epoch 查不到（抛错）→ 503，不签发', async () => {
    const h = harness(membershipsOf({ orgId: 'org-a', role: 'owner' }), {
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
      listMembershipsByUid: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(503);
  });

  it('非 POST 与未知路径 → 404 NOT_FOUND（§5 无 405）', async () => {
    const h = harness(membershipsOf({ orgId: 'org-a', role: 'owner' }));
    expect((await h.controller.handleHttp(req(portalToken(), '/v1/auth/exchange', 'GET'))).status).toBe(404);
    expect((await h.controller.handleHttp(req(portalToken(), '/v1/auth/other'))).status).toBe(404);
  });
});

/* ───────────────── B35-I12：读侧切到 org_membership（消除双读分叉） ───────────────── */

describe('B35-I12 · exchange 只读 org_membership', () => {
  it('判据 1：源码闸门——identity 内不再读旧的 org_config 成员列，也不持有成员 SQL', () => {
    const source = readFileSync(path.join(__dirname, 'auth.controller.ts'), 'utf8');
    // 旧的 uid → org 反查与旧成员列彻底消失（连注释里都不留，防止"注释里还写着旧口径"）
    expect(source).not.toContain('org_config.members');
    expect(source).not.toContain('findByMemberUid');
    // 读侧切到新表端口
    expect(source).toContain('listMembershipsByUid');
    expect(source).toContain('org_membership');
    // 成员 SQL 的唯一出处必须是 org/members.service.ts：本域不许出现语句
    expect(source).not.toMatch(/FROM\s+org_membership/i);
    expect(source).not.toMatch(/INSERT\s+INTO/i);
    expect(source).not.toMatch(/DELETE\s+FROM/i);
  });

  it('判据 2：新邀请的成员（只存在于 org_membership）能拿到 org 与 role', async () => {
    // 典型时序：管理员刚 invite 进 org_membership，org_config 的旧成员列里没有这个人
    const table = new FakeMemberships().seed('u-1', 'org-new', 'member');
    const h = harness(table);
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(200);
    const body = bodyOf(res);
    expect(body.orgId).toBe('org-new');
    expect(body.roles).toEqual(['member']);
    expect(h.verify(String(body.accessToken)).orgId).toBe('org-new');
    expect(table.calls).toBe(1);
  });

  it('判据 3：移除后**下一个** exchange 立即 403（每次真查表，无缓存）', async () => {
    const table = new FakeMemberships().seed('u-1', 'org-a', 'owner');
    const h = harness(table);

    const first = await h.controller.handleHttp(req(portalToken()));
    expect(first.status).toBe(200);

    table.remove('u-1', 'org-a');

    const second = await h.controller.handleHttp(req(portalToken()));
    expect(second.status).toBe(403);
    expect(bodyOf(second)).toMatchObject({ error: { code: 'ORG_MISMATCH' } });
    // 两次 exchange 就是两次查表：中间没有任何进程内快照
    expect(table.calls).toBe(2);
  });

  it('判据 4：角色变更后 scope 立即跟随（owner → member → admin）', async () => {
    const table = new FakeMemberships().seed('u-1', 'org-a', 'owner');
    const h = harness(table);

    const owner = bodyOf(await h.controller.handleHttp(req(portalToken())));
    expect(owner.roles).toEqual(['owner']);
    expect(owner.scope).toEqual([...SCOPE_VOCABULARY]);

    table.setRole('u-1', 'org-a', 'member');
    const member = bodyOf(await h.controller.handleHttp(req(portalToken())));
    expect(member.roles).toEqual(['member']);
    expect(member.scope).not.toContain('org:write');
    expect(h.verify(String(member.accessToken)).scope).not.toContain('ticker:fire');

    table.setRole('u-1', 'org-a', 'admin');
    const admin = bodyOf(await h.controller.handleHttp(req(portalToken())));
    expect(admin.roles).toEqual(['owner']); // 库里的 admin 折叠成 owner（§2.4）
    expect(admin.scope).toEqual([...SCOPE_VOCABULARY]);
  });

  it('判据 1：归属查询抛错 → 503 fail-closed，且**只查一次、不回退旧数据源**', async () => {
    let calls = 0;
    const h = harness({
      listMembershipsByUid: async () => {
        calls += 1;
        throw new Error('pg down');
      },
    });
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(503);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'UPSTREAM_UNAVAILABLE' } });
    // 只有一次调用：没有"失败后再去读旧表"的第二次尝试（端口类型里也没有旧表端口）
    expect(calls).toBe(1);
  });

  it('脏行丢弃：orgId 空 / 含点号不算命中（脏数据只许导致少放行）', async () => {
    const h = harness(membershipsOf({ orgId: '', role: 'owner' }, { orgId: 'org.a', role: 'owner' }));
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(403);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'ORG_MISMATCH' } });
  });

  it('未知角色（非 owner/admin/member）折成 member，绝不折成 owner', async () => {
    const h = harness(membershipsOf({ orgId: 'org-a', role: 'GUEST' }));
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(200);
    expect(bodyOf(res).roles).toEqual(['member']);
    expect(bodyOf(res).scope).not.toContain('org:write');
  });

  it('同一组织的重复行去重，不会因重复行误判 409', async () => {
    const h = harness(membershipsOf({ orgId: 'org-a', role: 'owner' }, { orgId: 'org-a', role: 'member' }));
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(200);
    expect(bodyOf(res).orgId).toBe('org-a');
    expect(bodyOf(res).roles).toEqual(['owner']); // 先到先得，重复行不会放大成多组织
  });

  it('跨组织：别人有行不关我事（端口只给本 uid 的行，控制器不做跨用户推断）', async () => {
    const table = new FakeMemberships().seed('u-1', 'org-a', 'member').seed('u-other', 'org-b', 'owner');
    const h = harness(table);
    const res = await h.controller.handleHttp(req(portalToken()));
    expect(res.status).toBe(200);
    expect(bodyOf(res).orgId).toBe('org-a');
    expect(bodyOf(res).roles).toEqual(['member']);
  });
});
