/**
 * B29-I21 单测：`GET|PUT /v1/orgs/:orgId/config`（契约 §3.2-B1）。
 *
 * 重点在「契约把它钉死、而最容易写歪」的四处：
 *   ① `If-Match` 缺失 → 428，不符 → 409 + `details.current`；② 跨 org → 403（不是 404）；
 *   ③ `members` 只收 `{uid, role}` 且 role 只有 owner/member（`displayName`、`admin` 一律 400）；
 *   ④ 时间出参是毫秒 ISO（仓储给的是 `Date.toString()`）。
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  ORG_CONFIG_MAX_BODY_BYTES,
  type OrgConfigControllerOptions,
  OrgConfigController,
  type OrgConfigHttpRequest,
  createOrgConfigNodeHandler,
  matchOrgConfigPath,
  parseOrgConfigBody,
  staticOrgConfigTokenAuth,
  toIso,
  toOrgConfigView,
} from './org-config.controller.js';
import type { OrgConfig } from './org-config.repository.js';

const TOKEN = 'v1-org-config-token';
const ORG = 'org-a';
/** pg 的 `timestamptz` 在运行时就是 `Date`，`String()` 之后是 `Date.toString()` —— 这正是 I36 踩过的形态。 */
const UPDATED = new Date('2026-12-04T09:30:00.000Z');

function row(over: Partial<OrgConfig> = {}): OrgConfig {
  return {
    orgId: ORG,
    name: '战略部',
    parentOrgId: null,
    responsibilities: '季度规划',
    members: [{ uid: 'u-1234', role: 'owner' }],
    subscriptions: ['business.project-risk'],
    schedules: ['sch_01'],
    createdAt: UPDATED.toString(),
    updatedAt: UPDATED.toString(),
    ...over,
  };
}

function makeController(
  options: {
    rows?: OrgConfig | null;
    token?: string;
    subject?: { uid: string; orgId?: string; scopes: string[]; typ: 'user' | 'service' | 'agent' };
    onGet?: (orgId: string) => OrgConfig | null;
    onUpsert?: (input: unknown) => OrgConfig;
  } = {},
) {
  const calls: string[] = [];
  const upserts: unknown[] = [];
  const deps: OrgConfigControllerOptions = {
    auth: staticOrgConfigTokenAuth({
      token: options.token ?? TOKEN,
      subject: options.subject ?? { uid: 'u-1234', orgId: ORG, scopes: ['org:read', 'org:write'], typ: 'user' },
    }),
    repository: {
      async get(orgId: string) {
        calls.push(`get:${orgId}`);
        if (options.onGet) return options.onGet(orgId);
        return options.rows === undefined ? row() : options.rows;
      },
      async upsert(input) {
        upserts.push(input);
        if (options.onUpsert) return options.onUpsert(input);
        return row({ updatedAt: new Date('2026-12-04T10:00:00.000Z').toString() });
      },
    },
    onError: (error, context) => calls.push(`err:${context.phase}:${error.message}`),
  };
  return { controller: new OrgConfigController(deps), calls, upserts };
}

function req(over: Partial<OrgConfigHttpRequest> = {}): OrgConfigHttpRequest {
  return {
    method: 'GET',
    path: `/v1/orgs/${ORG}/config`,
    headers: { authorization: `Bearer ${TOKEN}` },
    ...over,
  };
}

describe('matchOrgConfigPath', () => {
  it('只认 /v1/orgs/<orgId>/config，带查询串与尾斜杠都归一', () => {
    expect(matchOrgConfigPath('/v1/orgs/org-a/config')).toEqual({ orgId: 'org-a' });
    expect(matchOrgConfigPath('/v1/orgs/org-a/config/?x=1')).toEqual({ orgId: 'org-a' });
    expect(matchOrgConfigPath('/v1/orgs/org-a/config')).toEqual({ orgId: 'org-a' });
  });

  it('别的形状一律 null（含多层路径、缺段）', () => {
    expect(matchOrgConfigPath('/v1/orgs/config')).toBeNull();
    expect(matchOrgConfigPath('/v1/orgs/a/b/config')).toBeNull();
    expect(matchOrgConfigPath('/v1/tasks/tsk_1')).toBeNull();
    expect(matchOrgConfigPath('/v1/orgs//config')).toBeNull();
  });
});

describe('toIso / toOrgConfigView', () => {
  it('Date.toString() 也能归一成毫秒 ISO（I36 的坑不许漏到 REST）', () => {
    expect(toIso(UPDATED.toString(), 'updatedAt')).toBe('2026-12-04T09:30:00.000Z');
    expect(toIso(UPDATED, 'updatedAt')).toBe('2026-12-04T09:30:00.000Z');
    expect(toIso('2026-12-04T09:30:00.000Z', 'updatedAt')).toBe('2026-12-04T09:30:00.000Z');
    expect(() => toIso('不是时刻', 'updatedAt')).toThrow(/不是合法时刻/);
    expect(() => toIso(null, 'updatedAt')).toThrow(/为空/);
  });

  it('响应形状与契约逐字一致：不回 createdAt、members 只有 {uid, role}', () => {
    const view = toOrgConfigView(row({ members: [{ uid: 'u-1', role: 'owner' }] }));
    expect(Object.keys(view).sort()).toEqual(
      ['members', 'name', 'orgId', 'parentOrgId', 'responsibilities', 'schedules', 'subscriptions', 'updatedAt'].sort(),
    );
    expect(view.members).toEqual([{ uid: 'u-1', role: 'owner' }]);
    expect(view.updatedAt).toBe('2026-12-04T09:30:00.000Z');
    expect(JSON.stringify(view)).not.toContain('GMT');
  });

  it('库里历史脏角色 admin 降级成 member（契约只认两值）', () => {
    const view = toOrgConfigView(row({ members: [{ uid: 'u-9', role: 'admin' }] }));
    expect(view.members).toEqual([{ uid: 'u-9', role: 'member' }]);
  });
});

describe('parseOrgConfigBody', () => {
  it('全量替换：缺省字段按空、name 必填', () => {
    const parsed = parseOrgConfigBody(JSON.stringify({ name: '战略部' }));
    expect(parsed).toEqual({
      ok: true,
      body: {
        name: '战略部',
        parentOrgId: null,
        responsibilities: '',
        members: [],
        subscriptions: [],
        schedules: [],
      },
    });
  });

  it('拒 displayName（§7.4 明令禁止的小路）与契约外键', () => {
    const parsed = parseOrgConfigBody(
      JSON.stringify({ name: 'x', members: [{ uid: 'u-1', role: 'owner', displayName: '张三' }] }),
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toMatch(/只接受 \{uid, role\}/);
  });

  it('拒 admin（平台侧只有 owner/member）', () => {
    const parsed = parseOrgConfigBody(JSON.stringify({ name: 'x', members: [{ uid: 'u-1', role: 'admin' }] }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toMatch(/owner\/member/);
  });

  it('members 重复 uid / 空数组 / 非字符串都拒', () => {
    expect(parseOrgConfigBody(JSON.stringify({ name: 'x', members: [{ uid: 'u', role: 'member' }, { uid: 'u', role: 'member' }] })).ok).toBe(false);
    expect(parseOrgConfigBody(JSON.stringify({ name: 'x', members: ['u-1'] })).ok).toBe(false);
    expect(parseOrgConfigBody(JSON.stringify({ name: 'x', subscriptions: [1] })).ok).toBe(false);
    expect(parseOrgConfigBody(JSON.stringify({ name: '  ' })).ok).toBe(false);
    expect(parseOrgConfigBody('').ok).toBe(false);
    expect(parseOrgConfigBody('[]').ok).toBe(false);
  });

  it('订阅/排程去重保序', () => {
    const parsed = parseOrgConfigBody(
      JSON.stringify({ name: 'x', subscriptions: ['a', 'b', 'a'], schedules: ['sch_1'] }),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.body.subscriptions).toEqual(['a', 'b']);
      expect(parsed.body.schedules).toEqual(['sch_1']);
    }
  });

  it('parentOrgId 含点号/空白拒（要拼进 subject 的那类 id 一律收紧）', () => {
    expect(parseOrgConfigBody(JSON.stringify({ name: 'x', parentOrgId: 'org.a' })).ok).toBe(false);
    expect(parseOrgConfigBody(JSON.stringify({ name: 'x', parentOrgId: ' ' })).ok).toBe(false);
    expect(parseOrgConfigBody(JSON.stringify({ name: 'x', parentOrgId: null })).ok).toBe(true);
  });
});

describe('OrgConfigController · GET', () => {
  it('200 + 契约形状（真 Date.toString 进 → ISO 出）', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(req());
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/json; charset=utf-8');
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body.orgId).toBe(ORG);
    expect(body.updatedAt).toBe('2026-12-04T09:30:00.000Z');
    expect(res.body).not.toContain('createdAt');
    expect(res.body).not.toContain('GMT');
  });

  it('缺令牌 / 错令牌 → 401（fail-closed，未配置也 401）', async () => {
    const { controller } = makeController();
    expect((await controller.handleHttp(req({ headers: {} }))).status).toBe(401);
    expect((await controller.handleHttp(req({ headers: { authorization: 'Bearer nope' } }))).status).toBe(401);
    const unconfigured = makeController({ token: '' }).controller;
    expect((await unconfigured.handleHttp(req())).status).toBe(401);
  });

  it('跨 org → 403 ORG_MISMATCH（不是 404）', async () => {
    const { controller } = makeController({ subject: { uid: 'u-1', orgId: 'org-b', scopes: ['org:read'], typ: 'user' } });
    const res = await controller.handleHttp(req());
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('ORG_MISMATCH');
  });

  it('同 org 但库里没有 → 也 403（不泄露 org 是否存在）', async () => {
    const { controller } = makeController({ rows: null });
    const res = await controller.handleHttp(req());
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('ORG_MISMATCH');
  });

  it('缺 org:read scope → 403 TOKEN_SCOPE_MISMATCH', async () => {
    const { controller } = makeController({ subject: { uid: 'u-1', orgId: ORG, scopes: ['task:rw'], typ: 'user' } });
    const res = await controller.handleHttp(req());
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('TOKEN_SCOPE_MISMATCH');
  });

  it('库错 → 503 UPSTREAM_UNAVAILABLE，且不回显内部细节', async () => {
    const { controller } = makeController({
      onGet: () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
      },
    });
    const res = await controller.handleHttp(req());
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body).error.code).toBe('UPSTREAM_UNAVAILABLE');
    expect(res.body).not.toContain('ECONNREFUSED');
  });

  it('脏时间（库被改坏）→ 503，不漏 Date.toString', async () => {
    const { controller } = makeController({ rows: row({ updatedAt: '不是时刻' }) });
    const res = await controller.handleHttp(req());
    expect(res.status).toBe(503);
    expect(res.body).not.toContain('不是时刻');
  });

  it('别的 method / 别的路径 → 404（契约 §5 无 405）', async () => {
    const { controller } = makeController();
    expect((await controller.handleHttp(req({ method: 'DELETE' }))).status).toBe(404);
    expect((await controller.handleHttp(req({ path: '/v1/orgs' }))).status).toBe(404);
  });
});

describe('OrgConfigController · PUT', () => {
  const body = JSON.stringify({
    name: '战略部',
    responsibilities: '季度规划',
    members: [{ uid: 'u-1234', role: 'owner' }],
    subscriptions: ['business.project-risk'],
    schedules: ['sch_01'],
  });

  it('缺 If-Match → 428 PRECONDITION_REQUIRED（写都不写）', async () => {
    const { controller, upserts } = makeController();
    const res = await controller.handleHttp(req({ method: 'PUT', body }));
    expect(res.status).toBe(428);
    expect(JSON.parse(res.body).error.code).toBe('PRECONDITION_REQUIRED');
    expect(upserts).toHaveLength(0);
  });

  it('版本不符 → 409 CONFLICT + details.current（ISO）', async () => {
    const { controller, upserts } = makeController();
    const res = await controller.handleHttp(
      req({ method: 'PUT', body, headers: { authorization: `Bearer ${TOKEN}`, 'if-match': '2026-12-04T00:00:00.000Z' } }),
    );
    expect(res.status).toBe(409);
    const parsed = JSON.parse(res.body) as { error: { code: string; details: { current: string } } };
    expect(parsed.error.code).toBe('CONFLICT');
    expect(parsed.error.details.current).toBe('2026-12-04T09:30:00.000Z');
    expect(upserts).toHaveLength(0);
  });

  it('If-Match 命中（同一时刻的另一种写法也算命中）→ 200 + etag + 全量替换', async () => {
    const { controller, upserts } = makeController();
    const res = await controller.handleHttp(
      req({
        method: 'PUT',
        body,
        headers: { authorization: `Bearer ${TOKEN}`, 'if-match': '2026-12-04T17:30:00+08:00' },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.etag).toBe('"2026-12-04T10:00:00.000Z"');
    expect(upserts).toEqual([
      {
        orgId: ORG,
        name: '战略部',
        parentOrgId: null,
        responsibilities: '季度规划',
        members: [{ uid: 'u-1234', role: 'owner' }],
        subscriptions: ['business.project-risk'],
        schedules: ['sch_01'],
      },
    ]);
  });

  it('org 不存在：If-Match: * 才建（201），否则 409 details.current=null', async () => {
    const created = makeController({ rows: null });
    const res = await created.controller.handleHttp(
      req({ method: 'PUT', body, headers: { authorization: `Bearer ${TOKEN}`, 'if-match': '*' } }),
    );
    expect(res.status).toBe(201);
    expect(created.upserts).toHaveLength(1);

    const blocked = makeController({ rows: null });
    const res2 = await blocked.controller.handleHttp(
      req({ method: 'PUT', body, headers: { authorization: `Bearer ${TOKEN}`, 'if-match': '2026-12-04T09:30:00.000Z' } }),
    );
    expect(res2.status).toBe(409);
    expect(JSON.parse(res2.body).error.details.current).toBeNull();
    expect(blocked.upserts).toHaveLength(0);
  });

  it('body 校验失败 → 400 INVALID_ARGUMENT + field', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(
      req({ method: 'PUT', body: JSON.stringify({ name: '' }), headers: { authorization: `Bearer ${TOKEN}`, 'if-match': '*' } }),
    );
    expect(res.status).toBe(400);
    const parsed = JSON.parse(res.body) as { error: { code: string; details: { field: string } } };
    expect(parsed.error.code).toBe('INVALID_ARGUMENT');
    expect(parsed.error.details.field).toBe('name');
  });

  it('body 超限 → 400（不读进内存）', async () => {
    const { controller } = makeController();
    const huge = JSON.stringify({ name: 'x', responsibilities: 'y'.repeat(ORG_CONFIG_MAX_BODY_BYTES) });
    const res = await controller.handleHttp(
      req({ method: 'PUT', body: huge, headers: { authorization: `Bearer ${TOKEN}`, 'if-match': '*' } }),
    );
    expect(res.status).toBe(400);
  });

  it('缺 org:write scope → 403 TOKEN_SCOPE_MISMATCH', async () => {
    const { controller } = makeController({ subject: { uid: 'u-1', orgId: ORG, scopes: ['org:read'], typ: 'user' } });
    const res = await controller.handleHttp(
      req({ method: 'PUT', body, headers: { authorization: `Bearer ${TOKEN}`, 'if-match': '*' } }),
    );
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('TOKEN_SCOPE_MISMATCH');
  });

  it('仓储抛环检测 → 400（调用方的错），且不回显 SQL', async () => {
    const { controller } = makeController({
      onUpsert: () => {
        throw new Error('org_config：parentOrgId 会形成环（org-a → org-b → … → org-a）');
      },
    });
    const res = await controller.handleHttp(
      req({ method: 'PUT', body, headers: { authorization: `Bearer ${TOKEN}`, 'if-match': '*' } }),
    );
    expect(res.status).toBe(400);
    expect(res.body).not.toContain('SELECT');
  });
});

describe('createOrgConfigNodeHandler（真 HTTP 一把）', () => {
  it('PUT 走真 fetch：428 → 200，GET 回 ISO', async () => {
    const { controller } = makeController();
    const server = createServer(createOrgConfigNodeHandler(controller));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const noMatch = await fetch(`http://127.0.0.1:${String(port)}/v1/orgs/${ORG}/config`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ name: '战略部' }),
      });
      expect(noMatch.status).toBe(428);

      const ok = await fetch(`http://127.0.0.1:${String(port)}/v1/orgs/${ORG}/config`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, 'if-match': '*' },
        body: JSON.stringify({ name: '战略部', members: [{ uid: 'u-1', role: 'member' }] }),
      });
      expect(ok.status).toBe(200);
      expect(ok.headers.get('etag')).toBe('"2026-12-04T10:00:00.000Z"');

      const got = await fetch(`http://127.0.0.1:${String(port)}/v1/orgs/${ORG}/config`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(got.status).toBe(200);
      expect(((await got.json()) as { updatedAt: string }).updatedAt).toBe('2026-12-04T09:30:00.000Z');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
