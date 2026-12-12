/**
 * B35-I02 单测：成员管理（邀请/移除/降权/角色变更）。
 *
 * 本机没有 PG，也没有 pnpm（`node_modules` 缺席），所以**池是假池**；但除此之外整条链路都是真的：
 * `FakeMembersPool`（实现 `PgPoolLike`，按 SQL 前缀在内存表上增删改查）→ `PgOrgMembersStore`（真 SQL 文本）
 * → `OrgMembersService`（真业务判定）→ `MembersController`（真 HTTP 形状）。
 *
 * 这样「移除后下一请求 403」这条收敛用例是**真跑 service 层**跑出来的：`DELETE` 把内存行删掉后，
 * `authorizeMember()` 会重新发一条 `SELECT`（用例里断言 SQL 条数），读到 0 行 → 403。
 * 没有任何一处是"在测试里自己把结果写死"。
 *
 * **不经 Nest DI**（2026-12-12 裁定）：`ORG_MEMBERS_SERVICE` 槽位的接线归 B35-I11，本条只交实现，
 * 所以这里全部是 `new OrgMembersService(...)` / `new MembersController(...)` / `createOrgMembersService(...)`
 * 直接实例化；本文件不 import `@nestjs/testing`，也不 import `org.module.ts`。
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AuditEventInput } from '../audit/audit.types.js';
import type { PgPoolLike } from '../session/session-binding.js';
import {
  MembersController,
  matchMembersPath,
  parseMemberInviteBody,
  parseMemberRoleBody,
  staticMembersTokenAuth,
  type MembersServicePort,
  type MembersSubject,
} from './members.controller.js';
import {
  MembersService,
  OrgMembersError,
  OrgMembersService,
  PgOrgMembersStore,
  createOrgMembersService,
  type OrgMembersAuditPort,
} from './members.service.js';

/* ───────────────────────────── 假池 ───────────────────────────── */

interface FakeRow {
  role: string;
  createdAt: string;
}

const ROLE_RANK: Record<string, number> = { owner: 0, admin: 1, member: 2 };

/** 内存版 `org_membership`：只认 `members.service.ts` 里那 6 条语句。 */
class FakeMembersPool implements PgPoolLike {
  readonly calls: { text: string; params?: unknown[] }[] = [];
  private readonly tables = new Map<string, Map<string, FakeRow>>();
  /** 下一次（或持续）fail 的错误：让存储层炸掉，验证 fail-closed 行为。 */
  failWith: Error | null = null;

  seed(orgId: string, uid: string, role: string, createdAt = '2026-12-12T00:00:00.000Z'): this {
    this.table(orgId).set(uid, { role, createdAt });
    return this;
  }

  rowsOf(orgId: string): [string, FakeRow][] {
    return [...this.table(orgId).entries()];
  }

  /** 只看读语句（判权用的 SELECT）——用来证明"每次查表"。 */
  selectCalls(): { text: string; params?: unknown[] }[] {
    return this.calls.filter((call) => call.text.trim().toUpperCase().startsWith('SELECT'));
  }

  async query(text: string, params: unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ text, params });
    if (this.failWith !== null) throw this.failWith;
    const sql = text.replace(/\s+/g, ' ').trim();
    const upper = sql.toUpperCase();

    if (upper.startsWith('INSERT INTO ORG_MEMBERSHIP')) {
      const [orgId, uid, role] = params as [string, string, string];
      const table = this.table(orgId);
      if (table.has(uid)) return { rows: [] }; // ON CONFLICT DO NOTHING
      table.set(uid, { role, createdAt: '2026-12-12T00:00:00.000Z' });
      return { rows: [this.toRow(orgId, uid)] };
    }

    if (upper.startsWith('UPDATE ORG_MEMBERSHIP')) {
      const [orgId, uid, role] = params as [string, string, string];
      const row = this.table(orgId).get(uid);
      if (row === undefined) return { rows: [] };
      row.role = role;
      return { rows: [this.toRow(orgId, uid)] };
    }

    if (upper.startsWith('DELETE FROM ORG_MEMBERSHIP')) {
      const [orgId, uid] = params as [string, string];
      const table = this.table(orgId);
      if (!table.has(uid)) return { rows: [] };
      const snapshot = this.toRow(orgId, uid);
      table.delete(uid);
      return { rows: [snapshot] };
    }

    if (upper.includes('COUNT(*)::INT')) {
      const [orgId] = params as [string];
      const owners = [...this.table(orgId).values()].filter((row) => row.role === 'owner').length;
      return { rows: [{ n: owners }] };
    }

    // B35-I12：按 user_id 反查（exchange 的 uid → orgs）。必须排在「含 ORDER BY 的 SELECT」之前，
    // 否则会被当成 list(orgId) 分派走（两者都带 ORDER BY）。
    if (upper.startsWith('SELECT') && upper.includes('WHERE USER_ID = $1')) {
      const [uid] = params as [string];
      const out: Record<string, unknown>[] = [];
      for (const [orgId, table] of [...this.tables.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        const row = table.get(uid);
        if (row !== undefined) {
          out.push({ org_id: orgId, user_id: uid, role: row.role, created_at: row.createdAt });
        }
      }
      return { rows: out };
    }

    if (upper.startsWith('SELECT') && upper.includes('ORDER BY')) {
      const [orgId] = params as [string];
      const entries = [...this.table(orgId).entries()]
        .sort(([uidA, a], [uidB, b]) => {
          const rank = (ROLE_RANK[a.role] ?? 2) - (ROLE_RANK[b.role] ?? 2);
          return rank !== 0 ? rank : uidA.localeCompare(uidB);
        })
        .map(([uid]) => this.toRow(orgId, uid));
      return { rows: entries };
    }

    if (upper.startsWith('SELECT') && upper.includes('WHERE ORG_ID = $1 AND USER_ID = $2')) {
      const [orgId, uid] = params as [string, string];
      if (!this.table(orgId).has(uid)) return { rows: [] };
      return { rows: [this.toRow(orgId, uid)] };
    }

    throw new Error(`FakeMembersPool：未识别的 SQL：${sql}`);
  }

  private table(orgId: string): Map<string, FakeRow> {
    const existing = this.tables.get(orgId);
    if (existing !== undefined) return existing;
    const created = new Map<string, FakeRow>();
    this.tables.set(orgId, created);
    return created;
  }

  private toRow(orgId: string, uid: string): Record<string, unknown> {
    const row = this.table(orgId).get(uid);
    if (row === undefined) throw new Error('FakeMembersPool：行已被删除');
    return { org_id: orgId, user_id: uid, role: row.role, created_at: row.createdAt };
  }
}

/* ───────────────────────────── 装配小工具 ───────────────────────────── */

const TOKEN = 'tok-i02';

function subject(overrides: Partial<MembersSubject> = {}): MembersSubject {
  return {
    uid: 'u-owner',
    orgId: 'org-a',
    scopes: ['org:read', 'org:write'],
    typ: 'user',
    ...overrides,
  };
}

interface Harness {
  pool: FakeMembersPool;
  audit: AuditEventInput[];
  auditFailures: Error[];
  service: OrgMembersService;
  controller: MembersController;
  sqls: () => string[];
}

function harness(options: { audit?: boolean; tokens?: Record<string, MembersSubject> } = {}): Harness {
  const pool = new FakeMembersPool();
  const audit: AuditEventInput[] = [];
  const auditFailures: Error[] = [];
  const record: OrgMembersAuditPort = async (input) => {
    audit.push(input);
  };
  const service = new OrgMembersService({
    store: new PgOrgMembersStore(pool),
    ...(options.audit === false ? {} : { audit: record }),
    onAuditError: (error) => auditFailures.push(error),
  });
  const tokens = options.tokens ?? { [TOKEN]: subject() };
  // 每个令牌一个主体：`staticMembersTokenAuth` 只认一个，故按 Bearer 值分派（真实校验器 I14/I15 的活）。
  const servicePort: MembersServicePort = service;
  const controller = new MembersController({
    auth: {
      authorize(headers) {
        const raw = headers.authorization ?? '';
        const token = raw.replace(/^Bearer\s+/i, '');
        const found = tokens[token];
        if (found === undefined) {
          return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
        }
        return { ok: true, subject: found };
      },
    },
    service: servicePort,
  });
  return {
    pool,
    audit,
    auditFailures,
    service,
    controller,
    sqls: () => pool.calls.map((call) => call.text.replace(/\s+/g, ' ').trim()),
  };
}

function authHeaders(token = TOKEN): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

/* ───────────────────────────── 路由与 body 解析 ───────────────────────────── */

describe('matchMembersPath：只认 /v1/orgs/:orgId/members[/:uid]', () => {
  it('集合与单成员两种形态都命中', () => {
    expect(matchMembersPath('/v1/orgs/org-a/members')).toEqual({ orgId: 'org-a' });
    expect(matchMembersPath('/v1/orgs/org-a/members/u-1')).toEqual({ orgId: 'org-a', uid: 'u-1' });
  });

  it('尾斜杠与 query 被剥掉，别的路径一律不命中', () => {
    expect(matchMembersPath('/v1/orgs/org-a/members/?page=1')).toEqual({ orgId: 'org-a' });
    expect(matchMembersPath('/v1/orgs/org-a/config')).toBeNull();
    expect(matchMembersPath('/v1/orgs/org-a/members/u-1/roles')).toBeNull();
    expect(matchMembersPath('/v1/members')).toBeNull();
  });
});

describe('body 解析：只收契约里的键', () => {
  it('邀请只认 {uid, role}，多键 400', () => {
    expect(parseMemberInviteBody(JSON.stringify({ uid: 'u-1', role: 'member' }))).toEqual({
      ok: true,
      uid: 'u-1',
      role: 'member',
    });
    const bad = parseMemberInviteBody(JSON.stringify({ uid: 'u-1', role: 'member', displayName: '张三' }));
    expect(bad.ok).toBe(false);
  });

  it('改角色只认 {role}：body 里带 uid 直接拒（换人 = 移除 + 邀请）', () => {
    expect(parseMemberRoleBody(JSON.stringify({ role: 'admin' }))).toEqual({ ok: true, role: 'admin' });
    const bad = parseMemberRoleBody(JSON.stringify({ uid: 'u-2', role: 'admin' }));
    expect(bad.ok).toBe(false);
  });

  it('role 必须落在 owner|admin|member', () => {
    expect(parseMemberRoleBody(JSON.stringify({ role: 'Owner' })).ok).toBe(false);
    expect(parseMemberInviteBody(JSON.stringify({ uid: 'u-1', role: 'superman' })).ok).toBe(false);
  });
});

/* ───────────────────────────── 三类操作 ───────────────────────────── */

describe('POST / DELETE / PATCH /v1/orgs/:orgId/members', () => {
  it('POST 邀请 → 201，DB 里真的多了一行', async () => {
    const h = harness();
    const res = await h.controller.handleHttp({
      method: 'POST',
      path: '/v1/orgs/org-a/members',
      headers: authHeaders(),
      body: JSON.stringify({ uid: 'u-bob', role: 'member' }),
    });
    expect(res.status).toBe(201);
    expect(JSON.parse(res.body)).toMatchObject({ orgId: 'org-a', uid: 'u-bob', role: 'member' });
    expect(h.pool.rowsOf('org-a')).toEqual([['u-bob', expect.objectContaining({ role: 'member' })]]);
  });

  it('重复邀请 → 409 CONFLICT（不悄悄改角色）', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-bob', 'member');
    const res = await h.controller.handleHttp({
      method: 'POST',
      path: '/v1/orgs/org-a/members',
      headers: authHeaders(),
      body: JSON.stringify({ uid: 'u-bob', role: 'owner' }),
    });
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).error).toMatchObject({ code: 'CONFLICT', details: { reason: 'MEMBER_EXISTS' } });
    // 角色没被覆盖
    expect(h.pool.rowsOf('org-a')[0]?.[1].role).toBe('member');
  });

  it('PATCH 降权 owner → member → 200，且确实写了库', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-owner', 'owner').seed('org-a', 'u-owner2', 'owner');
    const res = await h.controller.handleHttp({
      method: 'PATCH',
      path: '/v1/orgs/org-a/members/u-owner',
      headers: authHeaders(),
      body: JSON.stringify({ role: 'member' }),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ uid: 'u-owner', role: 'member' });
    expect(h.pool.rowsOf('org-a').find(([uid]) => uid === 'u-owner')?.[1].role).toBe('member');
  });

  it('GET 列表 → 200，owner 排在前面', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-bob', 'member').seed('org-a', 'u-alice', 'owner');
    const res = await h.controller.handleHttp({
      method: 'GET',
      path: '/v1/orgs/org-a/members',
      headers: authHeaders(),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).members.map((m: { uid: string }) => m.uid)).toEqual(['u-alice', 'u-bob']);
  });

  it('DELETE 移除 → 204，且是物理删行（不是软删）', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-bob', 'member');
    const res = await h.controller.handleHttp({
      method: 'DELETE',
      path: '/v1/orgs/org-a/members/u-bob',
      headers: authHeaders(),
    });
    expect(res.status).toBe(204);
    expect(res.body).toBe('');
    expect(h.pool.rowsOf('org-a')).toEqual([]);
  });

  it('移除不存在的成员 → 404 NOT_FOUND', async () => {
    const h = harness();
    const res = await h.controller.handleHttp({
      method: 'DELETE',
      path: '/v1/orgs/org-a/members/u-ghost',
      headers: authHeaders(),
    });
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body).error.code).toBe('NOT_FOUND');
  });
});

/* ───────────────────────────── 收敛：移除后下一请求 403 ───────────────────────────── */

describe('即时收敛（删行 + 每次查表，不缓存）', () => {
  it('移除后下一请求 403：DELETE → authorizeMember() 就是 403 ORG_MISMATCH', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-bob', 'member');

    // 移除前：该成员能进
    const before = await h.controller.authorizeMember('org-a', 'u-bob');
    expect(before).toEqual({ allowed: true, role: 'member' });

    const removed = await h.controller.handleHttp({
      method: 'DELETE',
      path: '/v1/orgs/org-a/members/u-bob',
      headers: authHeaders(),
    });
    expect(removed.status).toBe(204);

    // 移除后的**下一次**判权：不是"重启进程后"，不是"TTL 到期后"
    const after = await h.controller.authorizeMember('org-a', 'u-bob');
    expect(after.allowed).toBe(false);
    expect(after).toMatchObject({ status: 403, code: 'ORG_MISMATCH' });
  });

  it('每次判权都发一条 SELECT：两次调用 = 两条读语句（无缓存层）', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-bob', 'member');
    const selectsBefore = h.pool.selectCalls().length;
    await h.controller.authorizeMember('org-a', 'u-bob');
    await h.controller.authorizeMember('org-a', 'u-bob');
    expect(h.pool.selectCalls().length - selectsBefore).toBe(2);
  });

  it('库不可用时判权 503 且**不放行**（fail-closed，不 fail-open）', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-bob', 'member');
    h.pool.failWith = new Error('connection terminated');
    const decision = await h.controller.authorizeMember('org-a', 'u-bob');
    expect(decision.allowed).toBe(false);
    expect(decision).toMatchObject({ status: 503, code: 'UPSTREAM_UNAVAILABLE' });
  });

  it('SQL 里没有 status / revoked_at，删除就是 DELETE（P3-2：不扩 schema）', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-bob', 'member').seed('org-a', 'u-owner', 'owner');
    await h.controller.handleHttp({
      method: 'POST',
      path: '/v1/orgs/org-a/members',
      headers: authHeaders(),
      body: JSON.stringify({ uid: 'u-new', role: 'member' }),
    });
    await h.controller.handleHttp({
      method: 'PATCH',
      path: '/v1/orgs/org-a/members/u-new',
      headers: authHeaders(),
      body: JSON.stringify({ role: 'admin' }),
    });
    await h.controller.handleHttp({
      method: 'DELETE',
      path: '/v1/orgs/org-a/members/u-bob',
      headers: authHeaders(),
    });
    await h.controller.authorizeMember('org-a', 'u-owner');

    const all = h.sqls();
    expect(all.length).toBeGreaterThan(0);
    for (const sql of all) {
      expect(sql).not.toMatch(/\bstatus\b/i);
      expect(sql).not.toMatch(/\brevoked_at\b/i);
      expect(sql).not.toMatch(/\bdeleted_at\b/i);
    }
    expect(all.some((sql) => sql.startsWith('DELETE FROM org_membership'))).toBe(true);
    expect(all.some((sql) => /ON CONFLICT \(org_id, user_id\) DO NOTHING/.test(sql))).toBe(true);
  });
});

/* ───────────────────────────── 跨组织 ───────────────────────────── */

describe('跨组织默认拒绝', () => {
  it('主体绑 org-a、路径写 org-b → 403 ORG_MISMATCH（不 404，不泄露 org 是否存在）', async () => {
    const h = harness();
    const res = await h.controller.handleHttp({
      method: 'DELETE',
      path: '/v1/orgs/org-b/members/u-bob',
      headers: authHeaders(),
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('ORG_MISMATCH');
  });

  it('拿 org-b 的路径动 org-a 的成员：同样 403，且 org-a 的行没被碰', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-bob', 'member');
    const res = await h.controller.handleHttp({
      method: 'DELETE',
      path: '/v1/orgs/org-b/members/u-bob',
      headers: authHeaders(),
    });
    expect(res.status).toBe(403);
    expect(h.pool.rowsOf('org-a')).toHaveLength(1);
  });

  it('服务主体的判权也按 org 收窄：org-a 的成员在 org-b 里不是成员', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-bob', 'member');
    expect(await h.service.resolveAccess('org-a', 'u-bob')).toEqual({ allowed: true, role: 'member' });
    expect(await h.service.resolveAccess('org-b', 'u-bob')).toEqual({ allowed: false, reason: 'NOT_A_MEMBER' });
  });
});

/* ───────────────────────────── B35-I12：uid 反查口 ───────────────────────────── */

describe('B35-I12 · listMembershipsByUid（exchange 的 uid → orgs 唯一反查口）', () => {
  it('跨组织列出该 uid 的所有归属行，按 org_id 排序', async () => {
    const h = harness();
    h.pool.seed('org-b', 'u-bob', 'admin');
    h.pool.seed('org-a', 'u-bob', 'member');
    h.pool.seed('org-a', 'u-alice', 'owner');

    const rows = await h.service.listMembershipsByUid('u-bob');
    expect(rows.map((row) => [row.orgId, row.uid, row.role])).toEqual([
      ['org-a', 'u-bob', 'member'],
      ['org-b', 'u-bob', 'admin'],
    ]);
  });

  it('每次都查表：调两次就是两条 SELECT（没有进程内缓存）', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-bob', 'member');
    await h.service.listMembershipsByUid('u-bob');
    const first = h.pool.selectCalls().length;
    await h.service.listMembershipsByUid('u-bob');
    expect(h.pool.selectCalls().length).toBe(first + 1);
  });

  it('删行后同一调用立刻查不到（移除 → 下一请求收敛）', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-bob', 'member');
    expect(await h.service.listMembershipsByUid('u-bob')).toHaveLength(1);
    await h.service.remove({ orgId: 'org-a', uid: 'u-bob', actor: 'u-owner' });
    expect(await h.service.listMembershipsByUid('u-bob')).toEqual([]);
  });

  it('空 uid → INVALID_ARGUMENT（不当成"所有人都匹配"）', async () => {
    const h = harness();
    await expect(h.service.listMembershipsByUid('  ')).rejects.toBeInstanceOf(OrgMembersError);
  });

  it('池挂了 → 抛错，不返回空数组冒充"不是成员"', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-bob', 'member');
    h.pool.failWith = new Error('ECONNREFUSED');
    await expect(h.service.listMembershipsByUid('u-bob')).rejects.toThrow(/ECONNREFUSED/);
  });
});

/* ───────────────────────────── 角色不变量 ───────────────────────────── */

describe('最后一个 owner 不能移除/降权', () => {
  it('移除唯一 owner → 409 CONFLICT（reason=LAST_OWNER），行还在', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-owner', 'owner');
    const res = await h.controller.handleHttp({
      method: 'DELETE',
      path: '/v1/orgs/org-a/members/u-owner',
      headers: authHeaders(),
    });
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).error).toMatchObject({ code: 'CONFLICT', details: { reason: 'LAST_OWNER' } });
    expect(h.pool.rowsOf('org-a')).toHaveLength(1);
  });

  it('把唯一 owner 降权 → 409；有两个 owner 时放行', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-owner', 'owner');
    const denied = await h.controller.handleHttp({
      method: 'PATCH',
      path: '/v1/orgs/org-a/members/u-owner',
      headers: authHeaders(),
      body: JSON.stringify({ role: 'member' }),
    });
    expect(denied.status).toBe(409);

    h.pool.seed('org-a', 'u-owner2', 'owner');
    const ok = await h.controller.handleHttp({
      method: 'PATCH',
      path: '/v1/orgs/org-a/members/u-owner',
      headers: authHeaders(),
      body: JSON.stringify({ role: 'member' }),
    });
    expect(ok.status).toBe(200);
  });

  it('同角色重放是幂等的，且不写审计', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-bob', 'member');
    const result = await h.service.changeRole({ orgId: 'org-a', uid: 'u-bob', role: 'member', actor: 'u-owner' });
    expect(result.before).toEqual(result.after);
    expect(h.audit).toHaveLength(0);
  });
});

/* ───────────────────────────── 审计 ───────────────────────────── */

describe('角色变更写审计（actor / org / action / resource）', () => {
  it('PATCH 后审计事件带齐四要素与 from/to', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-owner', 'owner').seed('org-a', 'u-bob', 'member');
    await h.controller.handleHttp({
      method: 'PATCH',
      path: '/v1/orgs/org-a/members/u-bob',
      headers: authHeaders(),
      body: JSON.stringify({ role: 'owner' }),
    });
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0]).toMatchObject({
      actor: 'u-owner',
      scope: 'platform',
      // B35-I05：`audit_events.org_id` 只认顶层 `orgId`（服务端不从 payload 反推）
      orgId: 'org-a',
      action: 'org.member.role_change',
      resourceType: 'org_member',
      resourceId: 'org-a/u-bob',
      status: 'success',
      payload: { orgId: 'org-a', targetUid: 'u-bob', fromRole: 'member', toRole: 'owner' },
    });
    // 顶层与 payload 两处都在（不互斥）：顶层落 `org_id` 列，payload 供 JSONB 查询/老读法
    expect(h.audit[0]?.orgId).toBe('org-a');
    expect((h.audit[0]?.payload as Record<string, unknown> | undefined)?.orgId).toBe('org-a');
  });

  it('邀请与移除也各写一条（同一条审计链路，action 可区分），顶层 orgId 都为目标组织', async () => {
    const h = harness();
    h.pool.seed('org-a', 'u-bob', 'member');
    await h.controller.handleHttp({
      method: 'POST',
      path: '/v1/orgs/org-a/members',
      headers: authHeaders(),
      body: JSON.stringify({ uid: 'u-new', role: 'member' }),
    });
    await h.controller.handleHttp({
      method: 'DELETE',
      path: '/v1/orgs/org-a/members/u-bob',
      headers: authHeaders(),
    });
    expect(h.audit.map((event) => event.action)).toEqual(['org.member.invite', 'org.member.remove']);
    expect(h.audit[1]?.resourceId).toBe('org-a/u-bob');
    // 三条写路径（invite / role_change / remove）顶层 orgId 都得是目标组织，否则按组织查审计恒空
    for (const event of h.audit) {
      expect(event.orgId).toBe('org-a');
      expect((event.payload as Record<string, unknown> | undefined)?.orgId).toBe('org-a');
      expect(event.scope).toBe('platform');
    }
  });

  it('跨组织写入时顶层 orgId 跟随目标组织（不是主体的 org）', async () => {
    const pool = new FakeMembersPool();
    const events: AuditEventInput[] = [];
    // 服务主体语义（orgId 未绑）才能对 org-b 操作：主体绑定时的 403 由 controller 拦
    const service = new OrgMembersService({
      store: new PgOrgMembersStore(pool),
      audit: async (event) => {
        events.push(event);
      },
    });
    pool.seed('org-b', 'u-bob', 'member').seed('org-b', 'u-owner', 'owner');
    await service.changeRole({ orgId: 'org-b', uid: 'u-bob', role: 'admin', actor: 'svc:platform' });
    expect(events[0]?.orgId).toBe('org-b');
    expect(events[0]?.resourceId).toBe('org-b/u-bob');
  });

  it('审计写失败不回滚业务，也不伪装成功', async () => {
    const pool = new FakeMembersPool();
    const failures: Error[] = [];
    const service = new OrgMembersService({
      store: new PgOrgMembersStore(pool),
      audit: async () => {
        throw new Error('audit down');
      },
      onAuditError: (error) => failures.push(error),
    });
    pool.seed('org-a', 'u-bob', 'member').seed('org-a', 'u-owner', 'owner');
    const changed = await service.changeRole({ orgId: 'org-a', uid: 'u-bob', role: 'admin', actor: 'u-owner' });
    expect(changed.after.role).toBe('admin');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.message).toBe('audit down');
  });
});

/* ───────────────────────────── 鉴权 / scope ───────────────────────────── */

describe('鉴权与 scope', () => {
  it('无令牌 → 401，什么都没有的时候连库都不查', async () => {
    const h = harness();
    const res = await h.controller.handleHttp({ method: 'GET', path: '/v1/orgs/org-a/members', headers: {} });
    expect(res.status).toBe(401);
    expect(h.pool.calls).toHaveLength(0);
  });

  it('只读令牌写 → 403 TOKEN_SCOPE_MISMATCH', async () => {
    const h = harness({ tokens: { 'tok-ro': subject({ scopes: ['org:read'] }) } });
    const res = await h.controller.handleHttp({
      method: 'POST',
      path: '/v1/orgs/org-a/members',
      headers: authHeaders('tok-ro'),
      body: JSON.stringify({ uid: 'u-1', role: 'member' }),
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('TOKEN_SCOPE_MISMATCH');
  });

  it('staticMembersTokenAuth：令牌未配置 → fail-closed 401；配了则认这一枚', () => {
    const denied = staticMembersTokenAuth({ token: undefined, subject: subject() });
    expect(denied.authorize({ authorization: 'Bearer anything' }).ok).toBe(false);
    const ok = staticMembersTokenAuth({ token: TOKEN, subject: subject() });
    expect(ok.authorize({ authorization: `Bearer ${TOKEN}` }).ok).toBe(true);
    expect(ok.authorize({ authorization: 'Bearer wrong-token' }).ok).toBe(false);
    expect(ok.authorize({}).ok).toBe(false);
  });

  it('不支持的方法 → 404（契约 §5 无 405，与 I21 同口径）', async () => {
    const h = harness();
    const res = await h.controller.handleHttp({
      method: 'PUT',
      path: '/v1/orgs/org-a/members',
      headers: authHeaders(),
      body: '{}',
    });
    expect(res.status).toBe(404);
  });
});

/* ───────────────────────────── 服务层参数校验 ───────────────────────────── */

describe('服务层参数校验', () => {
  it('orgId 含空白/点号 → INVALID_ARGUMENT', async () => {
    const h = harness();
    await expect(h.service.list('org a')).rejects.toBeInstanceOf(OrgMembersError);
    await expect(h.service.list('org.a')).rejects.toBeInstanceOf(OrgMembersError);
  });

  it('uid 为空 → INVALID_ARGUMENT', async () => {
    const h = harness();
    await expect(h.service.invite({ orgId: 'org-a', uid: '  ', role: 'member', actor: 'u-owner' })).rejects.toMatchObject({
      failure: 'INVALID_ARGUMENT',
    });
  });
});

/* ───────────────────────────── 装配出口（不经 Nest DI） ───────────────────────────── */

describe('装配出口：直接实例化，不经 Nest DI（DI 归 I11）', () => {
  it('MembersService 与 OrgMembersService 是同一个类（别名，不是复制的一份实现）', () => {
    expect(MembersService).toBe(OrgMembersService);
  });

  it('createOrgMembersService({pool}) 一行通电：邀请 → 判权 → 移除 → 判权被拒', async () => {
    const pool = new FakeMembersPool();
    pool.seed('org-a', 'u-owner', 'owner');
    // 不传 audit：审计静默跳过（未接线时不 fake 一条假审计）
    const service = createOrgMembersService({ pool });

    const invited = await service.invite({ orgId: 'org-a', uid: 'u-bob', role: 'member', actor: 'u-owner' });
    expect(invited).toMatchObject({ orgId: 'org-a', uid: 'u-bob', role: 'member' });
    expect(await service.resolveAccess('org-a', 'u-bob')).toEqual({ allowed: true, role: 'member' });

    await service.remove({ orgId: 'org-a', uid: 'u-bob', actor: 'u-owner' });
    expect(await service.resolveAccess('org-a', 'u-bob')).toEqual({ allowed: false, reason: 'NOT_A_MEMBER' });
  });

  it('members.service.ts 不 import @nestjs（装配面不归本条）', () => {
    const nestImport = /from\s+['"]@nestjs/;
    const raw = readFileSync(path.join(__dirname, 'members.service.ts'), 'utf8');
    expect(raw).not.toMatch(nestImport);
    const controller = readFileSync(path.join(__dirname, 'members.controller.ts'), 'utf8');
    expect(controller).not.toMatch(nestImport);
  });
});

/* ───────────────────────────── 009 迁移文件口径 ───────────────────────────── */

describe('009_migrate_org_members：把 org_config.members 灌进 org_membership', () => {
  const upRaw = readFileSync(path.join(__dirname, 'migrations', '009_migrate_org_members.up.sql'), 'utf8');
  const downRaw = readFileSync(path.join(__dirname, 'migrations', '009_migrate_org_members.down.sql'), 'utf8');
  const up = upRaw.replace(/\r\n/g, '\n');
  const down = downRaw.replace(/\r\n/g, '\n');
  /** 去掉注释行再看"有没有做某事"——注释里写着"**不** DROP TABLE"，不能把它当成 DROP。 */
  const sqlOnly = (text: string): string =>
    text
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

  it('从 org_config.members 展开 JSONB 数组，字段是 uid/role', () => {
    expect(up).toContain('INSERT INTO org_membership (org_id, user_id, role)');
    expect(up).toMatch(/FROM org_config c/);
    expect(up).toContain('jsonb_array_elements');
    expect(up).toContain("->> 'uid'");
    expect(up).toContain("->> 'role'");
  });

  it('幂等：ON CONFLICT DO NOTHING（重跑不覆盖已存在的行）', () => {
    expect(up).toContain('ON CONFLICT (org_id, user_id) DO NOTHING');
  });

  it('表可能还没建（20-org 先于 30-session）：有 to_regclass 守卫，不在 = 跳过', () => {
    expect(up).toContain("to_regclass('org_membership') IS NULL");
    expect(up).toContain('RETURN;');
  });

  it('脏 role 落在 owner|admin|member 内（未知一律 member，不升格成 owner）', () => {
    expect(up).toContain("WHEN 'owner' THEN 'owner'");
    expect(up).toContain("WHEN 'admin' THEN 'admin'");
    expect(up).toContain("ELSE 'member'");
  });

  it('空 uid 的元素跳过（user_id 有 CHECK <> 空串）', () => {
    expect(up).toContain("btrim(COALESCE(m.value ->> 'uid', '')) <> ''");
  });

  it('只搬 org_node 里有的组织（org_membership.org_id 有外键，孤儿会撞 FK）', () => {
    expect(up).toContain('JOIN org_node n ON n.org_id = c.org_id');
  });

  it('不删 org_config.members（只做加法）', () => {
    const sql = sqlOnly(up);
    expect(sql).not.toMatch(/UPDATE\s+org_config/i);
    expect(sql).not.toMatch(/DELETE\s+FROM\s+org_config/i);
    expect(sql).not.toMatch(/ALTER\s+TABLE\s+org_config/i);
  });

  it('不加 status / revoked_at / deleted_at 列（P3-2）', () => {
    for (const text of [up, down]) {
      const sql = sqlOnly(text);
      expect(sql).not.toMatch(/ADD\s+COLUMN/i);
      expect(sql).not.toMatch(/\brevoked_at\b/i);
      expect(sql).not.toMatch(/\bdeleted_at\b/i);
      expect(sql).not.toMatch(/\bstatus\b/i);
    }
  });

  it('down 不 DROP TABLE（表归 I01b 的 session/migrations/002），且只删迁移产物', () => {
    expect(sqlOnly(down)).not.toMatch(/DROP\s+TABLE/i);
    expect(sqlOnly(down)).toContain('DELETE FROM org_membership om');
    expect(sqlOnly(down)).toContain('WHERE EXISTS');
    expect(down).toContain("to_regclass('org_membership') IS NULL");
  });
});
