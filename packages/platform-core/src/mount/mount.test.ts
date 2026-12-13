/**
 * B29-`I18-挂载` 单测：路由表 / act↔typ 映射 / scope 翻译 / 异步判定 / 挂载运行时。
 *
 * 不碰真库、不起 Nest、不开端口——`createMountRuntime()` 就是运行时本身，给它假池就能走完整条
 * 「验签 → epoch → scope → 控制器 → 信封」的链路。
 */

import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { TokenService } from '../identity/token.service.js';
import { createMountRuntime } from './mount.runtime.js';
import {
  actToSubjectType,
  matchMountRoute,
  toControllerScopes,
  FOURLIB_PATH_PREFIX,
  MEMBERS_PATH_PREFIX,
  MOUNT_PATHS,
} from './route-table.js';
import { AuditService } from '../audit/audit.service.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { OrgMembersService } from '../org/members.service.js';
import { FourLibService } from '../fourlib/fourlib.service.js';
import { MemoryFourLibProvider } from '../fourlib/memory-provider.js';
import { PgOwnershipRegistry } from '../fourlib/pg-ownership.js';
import type { AgentOwnershipPort } from '../identity/agents.controller.js';
import { createAgentOwnershipPort, createIdentityRuntime } from '../identity/identity.module.js';
import { authorizePlatformRequest, currentSubject, runWithSubject, alsSubjectAuth } from './platform-subject.js';

/* ───────────────────────────── 夹具 ───────────────────────────── */

function keyPair(): { privateKeyPem: string } {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}

const NOW = Date.parse('2026-12-04T00:00:00.000Z');

function tokens(): TokenService {
  return new TokenService({ privateKeyPem: keyPair().privateKeyPem, kid: 'dsh-1', now: () => NOW });
}

const ORG_ROW = {
  org_id: 'org-a',
  name: 'Org A',
  parent_org_id: null,
  responsibilities: '',
  members: [{ uid: 'u-1', role: 'owner' }],
  subscriptions: [],
  schedules: [],
  created_at: '2026-12-04T00:00:00.000Z',
  updated_at: '2026-12-04T00:00:00.000Z',
};

/** 成员行（`org_membership` 的 RETURNING 列序，见 members.service COLUMNS）。 */
const ORG_MEMBER_ROW = {
  org_id: 'org-a',
  user_id: 'u-1',
  role: 'owner',
  created_at: '2026-12-04T00:00:00.000Z',
};

/** 假池：只认少量 SQL 关键字，够把四个面的 happy path 打通。 */
function fakePool(): { query: (text: string) => Promise<{ rows: Record<string, unknown>[] }>; end: () => Promise<void> } {
  return {
    async query(text: string) {
      const sql = text.toLowerCase();
      if (sql.includes('from org_config') && sql.includes('org_id = $1')) return { rows: [ORG_ROW] };
      // B35-I14：成员邀请的 INSERT 要回一行（否则 service.insert 拿不到行 → 抛 MEMBER_EXISTS 409）
      if (sql.includes('insert into org_membership')) return { rows: [ORG_MEMBER_ROW] };
      return { rows: [] };
    },
    async end() {
      return undefined;
    },
  };
}

/** 平台令牌面需要的 env：PG 串 + ES256 私钥（其余留空 = 对应面休眠）。 */
function mountEnv(privateKeyPem: string): Record<string, string | undefined> {
  return {
    DSH__SESSION__PG__URL: 'postgres://fake/db',
    // B36-I16：四库面用**自己的**连接串（与 GatewayModule 同源同键），不再蹭 org/identity 的池
    DSH__FOURLIB__PG__ENABLED: 'true',
    DSH__FOURLIB__PG__URL: 'postgres://fake/dsh_fourlib',
    DSH__IDENTITY__ES256_PRIVATEKEY: privateKeyPem,
    DSH__IDENTITY__ES256_KID: 'dsh-1',
  };
}

/**
 * B36-I11：激活态必须给归属端口（装配期 fail-closed），其余用例只需要"接线存在、调用成功"，
 * 用这个只记调用的桩即可；需要落库/抛错的用例给专门实现。
 */
function ownershipStub(): AgentOwnershipPort & { calls: Array<{ userId: string; assistantId: string; orgId?: string }> } {
  const calls: Array<{ userId: string; assistantId: string; orgId?: string }> = [];
  return {
    calls,
    async registerAssistant(userId: string, assistantId: string, orgId?: string): Promise<void> {
      calls.push({ userId, assistantId, ...(orgId === undefined ? {} : { orgId }) });
    },
  };
}

function bearer(token: string): Record<string, string | undefined> {
  return { authorization: `Bearer ${token}` };
}

/* ───────────────────────────── 路由表 ───────────────────────────── */

describe('matchMountRoute', () => {
  it('六条挂载路径全部命中，且归属正确', () => {
    expect(matchMountRoute('GET', '/v1/orgs/org-a/config')?.route).toBe('orgs');
    expect(matchMountRoute('PUT', '/v1/orgs/org-a/config')?.route).toBe('orgs');
    expect(matchMountRoute('GET', '/v1/presets')?.route).toBe('presets');
    expect(matchMountRoute('POST', '/v1/tasks')?.route).toBe('tasks');
    expect(matchMountRoute('GET', '/v1/agents')?.route).toBe('agents');
    expect(matchMountRoute('POST', '/v1/auth/exchange')?.route).toBe('auth-exchange');
    expect(matchMountRoute('POST', '/v1/auth/token')?.route).toBe('auth-token');
  });

  it('带 query 与尾斜杠都归位（路径按 `/` 之前的段匹配）', () => {
    expect(matchMountRoute('GET', '/v1/presets/')?.route).toBe('presets');
    expect(matchMountRoute('GET', '/v1/tasks/p-1')?.route).toBe('tasks');
  });

  it('org 读要 org:read、写要 org:write；其余面是 rw', () => {
    expect(matchMountRoute('GET', '/v1/orgs/org-a/config')?.requiredScope).toBe('org:read');
    expect(matchMountRoute('PUT', '/v1/orgs/org-a/config')?.requiredScope).toBe('org:write');
    expect(matchMountRoute('GET', '/v1/presets')?.requiredScope).toBe('preset:rw');
    expect(matchMountRoute('POST', '/v1/tasks')?.requiredScope).toBe('task:rw');
    expect(matchMountRoute('GET', '/v1/agents')?.requiredScope).toBe('agent:rw');
  });

  it('发令牌的两个面自己做鉴权，挂载侧不预判 scope', () => {
    expect(matchMountRoute('POST', '/v1/auth/exchange')?.selfAuth).toBe(true);
    expect(matchMountRoute('POST', '/v1/auth/exchange')?.requiredScope).toBeNull();
    expect(matchMountRoute('POST', '/v1/auth/token')?.selfAuth).toBe(true);
  });

  it('别人的路径一律 null（/mcp、/v1/ticker/fire、facade、healthz、近似前缀）', () => {
    for (const path of ['/mcp', '/v1/ticker/fire', '/v1/chat/completions', '/v1/models', '/healthz', '/v1/orgsfoo', '/']) {
      expect(matchMountRoute('GET', path)).toBeNull();
    }
  });
});

describe('act → Subject.typ 与 scope 翻译', () => {
  it('act 三类一一对应，其余（含 system）返回 null', () => {
    expect(actToSubjectType('user')).toBe('user');
    expect(actToSubjectType('service')).toBe('service');
    expect(actToSubjectType('agent')).toBe('agent');
    expect(actToSubjectType('system')).toBeNull();
    expect(actToSubjectType('root')).toBeNull();
  });

  it('preset/task 的 rw 展开成 read + write；agent:rw 原样透传', () => {
    expect(toControllerScopes(['preset:rw']).sort()).toEqual(['preset:read', 'preset:write']);
    expect(toControllerScopes(['task:rw']).sort()).toEqual(['task:read', 'task:write']);
    // I16fix 之后 I16 内部按 8 词判定，agent:rw 不再展开
    expect(toControllerScopes(['agent:rw'])).toEqual(['agent:rw']);
  });

  it('原子词原样透传、`*` 直通、不新增词', () => {
    expect(toControllerScopes(['org:read', 'session:read']).sort()).toEqual(['org:read', 'session:read']);
    expect(toControllerScopes(['*'])).toEqual(['*']);
    expect(toControllerScopes([])).toEqual([]);
  });
});

/* ───────────────────────────── 异步判定 ───────────────────────────── */

describe('authorizePlatformRequest', () => {
  const service = tokens();

  async function run(authorization: string | undefined, requiredScope: string | null, epochs?: { epochOf(id: string): Promise<number> }) {
    return authorizePlatformRequest({
      authorization,
      requiredScope,
      verifier: service,
      ...(epochs === undefined ? {} : { epochs }),
    });
  }

  it('无令牌 / 非 Bearer / 坏令牌 → 401 UNAUTHORIZED', async () => {
    for (const authorization of [undefined, '', 'Basic abc', 'Bearer', 'Bearer not-a-jwt']) {
      const outcome = await run(authorization, 'org:read');
      expect(outcome).toMatchObject({ ok: false, status: 401, code: 'UNAUTHORIZED' });
    }
  });

  it('scope 不覆盖 → 403 TOKEN_SCOPE_MISMATCH 且 details 带 required/have', async () => {
    const token = service.issue({ subject: 'u-1', orgId: 'org-a', actorType: 'user', scope: ['session:read'] }).token;
    const outcome = await run(`Bearer ${token}`, 'org:write');
    expect(outcome).toMatchObject({ ok: false, status: 403, code: 'TOKEN_SCOPE_MISMATCH' });
    if (outcome.ok) throw new Error('unreachable');
    expect(outcome.details).toEqual({ required: 'org:write', have: ['session:read'] });
  });

  it('`*` 覆盖任意 required', async () => {
    const token = service.issue({ subject: 'svc-1', orgId: 'org-a', actorType: 'service', scope: ['*'] }).token;
    const outcome = await run(`Bearer ${token}`, 'task:rw');
    expect(outcome.ok).toBe(true);
  });

  it('epoch 落后 → 401 EPOCH_STALE；epoch 相等 → 放行', async () => {
    const token = service.issue({ subject: 'u-1', orgId: 'org-a', actorType: 'user', scope: ['org:read'] }).token;
    const stale = await run(`Bearer ${token}`, 'org:read', { epochOf: async () => 3 });
    expect(stale).toMatchObject({ ok: false, status: 401, code: 'EPOCH_STALE' });
    const fresh = await run(`Bearer ${token}`, 'org:read', { epochOf: async () => 0 });
    expect(fresh.ok).toBe(true);
  });

  it('epoch 库读不到 → fail-closed 401（不吐内部错误）', async () => {
    const token = service.issue({ subject: 'u-1', orgId: 'org-a', actorType: 'user', scope: ['org:read'] }).token;
    const outcome = await run(`Bearer ${token}`, 'org:read', {
      epochOf: async () => {
        throw new Error('PG 挂了');
      },
    });
    expect(outcome).toMatchObject({ ok: false, status: 401, code: 'UNAUTHORIZED' });
  });

  it('claims → Subject：sub→uid、org→orgId、act→typ、scope 翻译', async () => {
    const token = service
      .issue({ subject: 'agt_1', orgId: 'org-a', actorType: 'agent', scope: ['agent:rw', 'session:read'] })
      .token;
    const outcome = await run(`Bearer ${token}`, 'agent:rw');
    if (!outcome.ok) throw new Error(`应当放行，实际 ${outcome.code}`);
    expect(outcome.subject.uid).toBe('agt_1');
    expect(outcome.subject.orgId).toBe('org-a');
    expect(outcome.subject.typ).toBe('agent');
    expect([...outcome.subject.scopes].sort()).toEqual(['agent:rw', 'session:read']);
  });
});

describe('ALS 承载体', () => {
  it('runWithSubject 内可读、之外为 null；alsSubjectAuth 无上下文 401', () => {
    expect(currentSubject()).toBeNull();
    runWithSubject({ uid: 'u-1', scopes: ['org:read'], typ: 'user' }, () => {
      expect(currentSubject()?.uid).toBe('u-1');
    });
    expect(currentSubject()).toBeNull();
    const port = alsSubjectAuth();
    expect(port.authorize({})).toMatchObject({ ok: false, status: 401, code: 'UNAUTHORIZED' });
  });

  it('ALS 跨 await 不丢（控制器的 handleHttp 是 async）', async () => {
    const seen = await runWithSubject({ uid: 'u-2', scopes: ['*'], typ: 'service' }, async () => {
      await Promise.resolve();
      return currentSubject()?.uid;
    });
    expect(seen).toBe('u-2');
  });
});

/* ───────────────────────────── 挂载运行时 ───────────────────────────── */

describe('createMountRuntime · 休眠（无 PG、无密钥）', () => {
  it('装配零副作用：四面临时全部 dormant，六条路径仍登记', () => {
    const runtime = createMountRuntime({}, { now: () => NOW });
    const status = runtime.status();
    expect(status.routes).toEqual([...MOUNT_PATHS]);
    expect(status).toMatchObject({ org: 'dormant', identity: 'dormant', platformAuth: 'dormant', agents: 'dormant' });
  });

  it('休眠时 org 面 403 FORBIDDEN（不是 404），且 details 指出哪个端点', async () => {
    const runtime = createMountRuntime({}, { now: () => NOW });
    const result = await runtime.handle({ method: 'GET', url: '/v1/orgs/org-a/config', headers: bearer('x.y.z') });
    expect(result?.status).toBe(403);
    expect(JSON.parse(result?.body ?? '{}')).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(JSON.parse(result?.body ?? '{}').error.details.endpoint).toBe('/v1/orgs/org-a/config');
    expect(JSON.parse(result?.body ?? '{}').error.message).toContain('ES256');
  });

  it('不匹配的路径返回 null（/mcp 与 ticker 让给 I46 的中间件）', async () => {
    const runtime = createMountRuntime({}, { now: () => NOW });
    expect(await runtime.handle({ method: 'POST', url: '/mcp', headers: {} })).toBeNull();
    expect(await runtime.handle({ method: 'POST', url: '/v1/ticker/fire', headers: {} })).toBeNull();
    expect(await runtime.handle({ method: 'GET', url: '/healthz', headers: {} })).toBeNull();
  });
});

describe('createMountRuntime · 激活（假池 + 真令牌）', () => {
  /** 一把私钥同时喂「运行时」（验签）与「签发」——两边必须同一把，否则永远是 401。 */
  function fixture() {
    const { privateKeyPem } = keyPair();
    const run = createMountRuntime(mountEnv(privateKeyPem), {
      now: () => NOW,
      createPool: () => fakePool() as never,
      agentOwnership: ownershipStub(),
    });
    const service = new TokenService({ privateKeyPem, kid: 'dsh-1', now: () => NOW });
    return { run, service };
  }

  async function call(
    run: ReturnType<typeof createMountRuntime>,
    method: string,
    url: string,
    extra: { token?: string; body?: string; headers?: Record<string, string | undefined> } = {},
  ) {
    const result = await run.handle({
      method,
      url,
      headers: extra.token === undefined ? { ...extra.headers } : bearer(extra.token),
      ...(extra.body === undefined ? {} : { body: extra.body }),
    });
    if (result === null) throw new Error(`${method} ${url} 不该落到 null`);
    const json = JSON.parse(result.body) as {
      orgId?: string;
      items?: unknown[];
      hasMore?: boolean;
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    };
    return { status: result.status, json };
  }

  it('状态：org/identity/platformAuth/agents 全 ready', () => {
    expect(fixture().run.status()).toMatchObject({
      org: 'ready',
      identity: 'ready',
      platformAuth: 'ready',
      agents: 'ready',
    });
  });

  it('未带令牌 → 四条平台路径全 401（挂载层先拦，控制器不参与）', async () => {
    const { run } = fixture();
    for (const [method, url] of [
      ['GET', '/v1/orgs/org-a/config'],
      ['GET', '/v1/presets?orgId=org-a'],
      ['GET', '/v1/tasks?orgId=org-a'],
      ['GET', '/v1/agents?orgId=org-a'],
    ] as Array<[string, string]>) {
      const { status, json } = await call(run, method, url);
      expect(status).toBe(401);
      expect(json.error?.code).toBe('UNAUTHORIZED');
    }
  });

  it('带错 scope → 403 TOKEN_SCOPE_MISMATCH', async () => {
    const { run, service } = fixture();
    const token = service.issue({ subject: 'u-1', orgId: 'org-a', actorType: 'user', scope: ['session:read'] }).token;
    const { status, json } = await call(run, 'GET', '/v1/presets?orgId=org-a', { token });
    expect(status).toBe(403);
    expect(json.error?.code).toBe('TOKEN_SCOPE_MISMATCH');
    expect(json.error?.details.required).toBe('preset:rw');
  });

  it('org:read + 真仓储 → 200，且主体从 claims 进来（不是静态令牌）', async () => {
    const { run, service } = fixture();
    const token = service.issue({ subject: 'u-1', orgId: 'org-a', actorType: 'user', scope: ['org:read'] }).token;
    const { status, json } = await call(run, 'GET', '/v1/orgs/org-a/config', { token });
    expect(status).toBe(200);
    expect(json.orgId).toBe('org-a');
  });

  it('preset:rw / task:rw / agent:rw 各自打通到控制器（200 + 分页信封）', async () => {
    const { run, service } = fixture();
    const presetToken = service.issue({ subject: 'u-1', orgId: 'org-a', actorType: 'user', scope: ['preset:rw'] }).token;
    const taskToken = service.issue({ subject: 'u-1', orgId: 'org-a', actorType: 'user', scope: ['task:rw'] }).token;
    const agentToken = service.issue({ subject: 'agt_1', orgId: 'org-a', actorType: 'agent', scope: ['agent:rw'] }).token;

    const presets = await call(run, 'GET', '/v1/presets?orgId=org-a', { token: presetToken });
    expect(presets.status).toBe(200);
    expect(presets.json).toMatchObject({ items: [], hasMore: false });

    const tasks = await call(run, 'GET', '/v1/tasks?orgId=org-a', { token: taskToken });
    expect(tasks.status).toBe(200);
    expect(Array.isArray(tasks.json.items)).toBe(true);

    const agents = await call(run, 'GET', '/v1/agents?orgId=org-a', { token: agentToken });
    expect(agents.status).toBe(200);
  });

  it('无 scope 的令牌碰需要 scope 的面 → 403（不是 401）', async () => {
    const { run, service } = fixture();
    const token = service.issue({ subject: 'svc-1', orgId: 'org-a', actorType: 'service' }).token;
    const { status, json } = await call(run, 'GET', '/v1/tasks?orgId=org-a', { token });
    expect(status).toBe(403);
    expect(json.error?.code).toBe('TOKEN_SCOPE_MISMATCH');
    expect(json.error?.details.have).toEqual([]);
  });

  it('令牌过期 → 401（验签侧判 exp）', async () => {
    const { privateKeyPem } = keyPair();
    const run = createMountRuntime(mountEnv(privateKeyPem), {
      now: () => NOW,
      createPool: () => fakePool() as never,
      agentOwnership: ownershipStub(),
    });
    const stale = new TokenService({ privateKeyPem, kid: 'dsh-1', now: () => NOW - 10 * 60 * 60 * 1000 });
    const token = stale.issue({ subject: 'u-1', orgId: 'org-a', actorType: 'user', scope: ['org:read'] }).token;
    const { status } = await call(run, 'GET', '/v1/orgs/org-a/config', { token });
    expect(status).toBe(401);
  });

  it('`/v1/auth/*` 不走平台令牌：无令牌也不会被挂载层拦成 401（交给控制器自己判）', async () => {
    const { run } = fixture();
    const exchange = await run.handle({ method: 'POST', url: '/v1/auth/exchange', headers: {}, body: '{}' });
    expect(exchange).not.toBeNull();
    // 门户适配器未配置（本夹具没给 DSH__AUTH__PORTALJWTSECRET）→ I18 的休眠端点直接 403 FORBIDDEN
    expect([400, 401, 403]).toContain(exchange?.status);
    expect(JSON.parse(exchange?.body ?? '{}').error).toBeDefined();
  });
});

/* ───────────────────────────── B35-I14 · members 面 ───────────────────────────── */

/** 与激活态里的 `call` 同款（本 describe 独立，不依赖别的 describe 的局部夹具）。 */
async function callMount(
  run: ReturnType<typeof createMountRuntime>,
  method: string,
  url: string,
  extra: { token?: string; body?: string } = {},
): Promise<{ status: number; json: { orgId?: string; members?: unknown[]; error?: { code?: string; details?: Record<string, unknown> } } }> {
  const result = await run.handle({
    method,
    url,
    headers: extra.token === undefined ? {} : bearer(extra.token),
    ...(extra.body === undefined ? {} : { body: extra.body }),
  });
  if (result === null) throw new Error(`${method} ${url} 不该落到 null`);
  return { status: result.status, json: JSON.parse(result.body) as { orgId?: string; members?: unknown[]; error?: { code?: string } } };
}

describe('createMountRuntime · members 面（B35-I14）', () => {
  /** 真 AuditService（`pool=null` → 内存缓冲）+ 真池桩：装配、端点、审计三层都是真的。 */
  function membersFixture() {
    const { privateKeyPem } = keyPair();
    const realAudit = new AuditService(null, {
      audit: { memory: { enabled: true, capacity: 100 } },
    } as unknown as PlatformConfig);
    const run = createMountRuntime(mountEnv(privateKeyPem), {
      now: () => NOW,
      createPool: () => fakePool() as never,
      // 与生产装配同一写法：端口是函数，绑定真实例的 record
      audit: (input) => realAudit.record(input),
      agentOwnership: ownershipStub(),
    });
    const service = new TokenService({ privateKeyPem, kid: 'dsh-1', now: () => NOW });
    return { run, service, realAudit };
  }

  it('判据 1/2：集合与单成员路径都归 members（不是 orgs），scope 取读级别', () => {
    expect(matchMountRoute('POST', '/v1/orgs/org-a/members')?.route).toBe('members');
    expect(matchMountRoute('GET', '/v1/orgs/org-a/members')?.route).toBe('members');
    expect(matchMountRoute('GET', '/v1/orgs/org-a/members/u-1')?.route).toBe('members');
    expect(matchMountRoute('PATCH', '/v1/orgs/org-a/members/u-1')?.route).toBe('members');
    expect(matchMountRoute('DELETE', '/v1/orgs/org-a/members/u-1')?.route).toBe('members');
    // 近似段不被 members 抢走（matchMembersPath 按整段判定），仍归 orgs
    expect(matchMountRoute('GET', '/v1/orgs/org-a/membersX')?.route).toBe('orgs');
    // 写权限由控制器判：route 层只到 org:read，GET 不会 403
    expect(matchMountRoute('GET', '/v1/orgs/org-a/members')?.requiredScope).toBe('org:read');
    expect(matchMountRoute('POST', '/v1/orgs/org-a/members')?.requiredScope).toBe('org:read');
    expect(matchMountRoute('GET', '/v1/orgs/org-a/members')?.selfAuth).toBe(false);
  });

  it('status().routes 带上成员面（读的是 MOUNT_PATHS，没有硬编码字符串）', () => {
    const { run } = membersFixture();
    expect(run.status().routes).toContain(MEMBERS_PATH_PREFIX);
    expect(run.status().routes).toEqual([...MOUNT_PATHS]);
  });

  it('判据 3/8：service 是真实 OrgMembersService；only-org:read 的 subject 能 GET', async () => {
    const { run, service } = membersFixture();
    expect(run.orgMembersService).toBeInstanceOf(OrgMembersService);

    const token = service.issue({ subject: 'u-1', orgId: 'org-a', actorType: 'user', scope: ['org:read'] }).token;
    const res = await callMount(run, 'GET', '/v1/orgs/org-a/members', { token });
    expect(res.status).toBe(200);
    expect(res.json.orgId).toBe('org-a');
    expect(res.json.members).toEqual([]);
  });

  it('判据 4/6：POST 邀请经 handle() 可达，且事件真落进注入的真实 AuditService（顶层 orgId）', async () => {
    const { run, service, realAudit } = membersFixture();
    const token = service.issue({
      subject: 'u-admin',
      orgId: 'org-a',
      actorType: 'user',
      scope: ['org:read', 'org:write'],
    }).token;

    const res = await callMount(run, 'POST', '/v1/orgs/org-a/members', {
      token,
      body: JSON.stringify({ uid: 'u-1', role: 'owner' }),
    });
    expect(res.status).toBe(201);

    // 行为证据：audit 是 `(input) => auditService.record(input)` 适配函数，事件真写进真实例的缓冲。
    // 传实例（而非适配函数）时 `this.audit(event)` 会抛 TypeError 被静默吞掉 → 这里会是 0 条。
    const page = await realAudit.query({});
    expect(page.total).toBe(1);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.action).toBe('org.member.invite');
    expect(page.items[0]?.orgId).toBe('org-a');
  });

  it('写操作仍要 org:write：只有 org:read 的令牌 POST → 403 TOKEN_SCOPE_MISMATCH（route 层不误伤 GET）', async () => {
    const { run, service, realAudit } = membersFixture();
    const token = service.issue({ subject: 'u-1', orgId: 'org-a', actorType: 'user', scope: ['org:read'] }).token;
    const res = await callMount(run, 'POST', '/v1/orgs/org-a/members', {
      token,
      body: JSON.stringify({ uid: 'u-1', role: 'owner' }),
    });
    expect(res.status).toBe(403);
    expect(res.json.error?.code).toBe('TOKEN_SCOPE_MISMATCH');
    // 没写成就没有审计
    expect((await realAudit.query({})).total).toBe(0);
  });

  it('判据 7：休眠态成员面 fail-closed 403（不是 404），且不建池', async () => {
    let created = 0;
    const run = createMountRuntime(
      {},
      {
        now: () => NOW,
        createPool: () => {
          created += 1;
          return fakePool() as never;
        },
      },
    );
    expect(created).toBe(0);
    expect(run.orgMembersService).toBeUndefined();
    const result = await run.handle({ method: 'POST', url: '/v1/orgs/org-a/members', headers: {}, body: '{}' });
    // 403 FORBIDDEN 而不是 404：挂载点不靠"存不存在"判断（全休眠时平台令牌验签先拦，属同一条 fail-closed 口径）
    expect(result?.status).toBe(403);
    const body = JSON.parse(result?.body ?? '{}') as { error?: { code?: string; details?: { endpoint?: string } } };
    expect(body.error?.code).toBe('FORBIDDEN');
    expect(typeof body.error?.details?.endpoint).toBe('string');
  });
});

/* ───────────────────────────── B36-I02 · fourlib 面 ───────────────────────────── */

describe('createMountRuntime · fourlib 面（B36-I02）', () => {
  it('判据 1/2：四库集合与单条路径归 fourlib（不是 orgs），近似段仍归 orgs', () => {
    expect(matchMountRoute('POST', '/v1/orgs/org-a/fourlib/resource')?.route).toBe('fourlib');
    expect(matchMountRoute('GET', '/v1/orgs/org-a/fourlib/resource')?.route).toBe('fourlib');
    expect(matchMountRoute('GET', '/v1/orgs/org-a/fourlib/resource/rule/user/r-1')?.route).toBe('fourlib');
    // 判据 2 的顺序证据：members 与 fourlib 两条分支都先于 underPrefix(ORG_CONFIG_PATH_PREFIX) 命中
    // （否则 `/v1/orgs/...` 一律会被 orgs 抢走）
    expect(matchMountRoute('GET', '/v1/orgs/org-a/members')?.route).toBe('members');
    expect(matchMountRoute('GET', '/v1/orgs/org-a/config')?.route).toBe('orgs');
    // `matchFourLibPath` 是整段判定：段名近似 / 段数不对都落回 orgs
    for (const path of ['/v1/orgs/a/fourlibX', '/v1/orgs/a/fourlib/resourceX', '/v1/orgs/a/fourlib/resource/t/s']) {
      expect(matchMountRoute('GET', path)?.route).toBe('orgs');
    }
  });

  it('判据 3：requiredScope 取 org:read（GET/POST 一致），写权限不由 route 层预判', () => {
    expect(matchMountRoute('GET', '/v1/orgs/org-a/fourlib/resource')?.requiredScope).toBe('org:read');
    expect(matchMountRoute('POST', '/v1/orgs/org-a/fourlib/resource')?.requiredScope).toBe('org:read');
    expect(matchMountRoute('GET', '/v1/orgs/org-a/fourlib/resource/rule/user/r-1')?.requiredScope).toBe('org:read');
    expect(matchMountRoute('POST', '/v1/orgs/org-a/fourlib/resource')?.selfAuth).toBe(false);
  });

  it('status().routes 带四库面（读的是 MOUNT_PATHS，没有硬编码字符串）', () => {
    const run = createMountRuntime({}, { now: () => NOW });
    // B37-I06：新增第 10 条 `/v1/fourlib/context`（四库上下文合并视图）。
    expect(MOUNT_PATHS).toHaveLength(10);
    expect(run.status().routes).toContain(FOURLIB_PATH_PREFIX);
    expect(run.status().routes).toEqual([...MOUNT_PATHS]);
  });

  it('判据 4 前半：休眠态不建池、不建服务，fourLibService 为 undefined，handle() 403', async () => {
    let created = 0;
    const run = createMountRuntime(
      {},
      {
        now: () => NOW,
        createPool: () => {
          created += 1;
          return fakePool() as never;
        },
      },
    );
    expect(created).toBe(0);
    expect(run.fourLibService).toBeUndefined();
    expect(run.status().fourlib).toBe('dormant');

    const result = await run.handle({
      method: 'POST',
      url: '/v1/orgs/org-a/fourlib/resource',
      headers: {},
      body: '{}',
    });
    // 403 FORBIDDEN 而不是 404：休眠态挂载点仍在，只是不服务（platformAuth 也休眠时先拦，同一条 fail-closed 口径）
    expect(result?.status).toBe(403);
    expect((JSON.parse(result?.body ?? '{}') as { error?: { code?: string } }).error?.code).toBe('FORBIDDEN');
    expect(created).toBe(0);
  });

  it('判据 4 后半：激活态缺服务 → 装配期抛错（fail-closed，不留静默死端点）', () => {
    const { privateKeyPem } = keyPair();
    expect(() =>
      createMountRuntime(mountEnv(privateKeyPem), {
        now: () => NOW,
        createPool: () => fakePool() as never,
        createFourLibService: () => undefined,
        agentOwnership: ownershipStub(),
      }),
    ).toThrow(/四库面激活但缺服务/);
  });

  /**
   * B36-I07 判据 1：**持 `org:read` 但没有 `org:write` 的令牌 POST → 403 `TOKEN_SCOPE_MISMATCH`**。
   *
   * 原用例在这一行断言 201（只有 `org:read` 也能写 platform 层）——那是把越权写公共层的缺陷当成了契约。
   * 这里钉住"控制器层判 `org:write`"：挂载层的 `requiredScope` 仍是读级别 `org:read`（写级别由控制器补），
   * 所以 `details.required` 必须是 `org:write` —— 与"网关拦的 `org:read`"区分得开。
   */
  it('判据 1：org:read 无 org:write 的令牌 POST → 403 TOKEN_SCOPE_MISMATCH（required=org:write，控制器判）', async () => {
    const { privateKeyPem } = keyPair();
    const run = createMountRuntime(mountEnv(privateKeyPem), {
      now: () => NOW,
      createPool: () => fakePool() as never,
      createFourLibService: () => new FourLibService(new MemoryFourLibProvider()),
      agentOwnership: ownershipStub(),
    });
    const service = new TokenService({ privateKeyPem, kid: 'dsh-1', now: () => NOW });
    const readOnly = service.issue({ subject: 'u-1', orgId: 'org-a', actorType: 'user', scope: ['org:read'] }).token;

    const denied = await run.handle({
      method: 'POST',
      url: '/v1/orgs/org-a/fourlib/resource',
      headers: bearer(readOnly),
      body: JSON.stringify({ resourceType: 'rule', scope: 'platform', key: 'r-1', value: 'be brief' }),
    });
    expect(denied?.status).toBe(403);
    const deniedBody = JSON.parse(denied?.body ?? '{}') as {
      error?: { code?: string; details?: { required?: string; have?: string[] } };
    };
    expect(deniedBody.error?.code).toBe('TOKEN_SCOPE_MISMATCH');
    // 网关放行（org:read 够）→ 拦下它的是控制器的 org:write 判定，不是挂载层
    expect(deniedBody.error?.details?.required).toBe('org:write');
    expect(deniedBody.error?.details?.have).toEqual(['org:read']);
  });

  it('激活态：fourLibService 是注入的真实例，POST 写入 + GET 列出都经 handle() 打通（内存 provider，无 PG）', async () => {
    const { privateKeyPem } = keyPair();
    const injected = new FourLibService(new MemoryFourLibProvider());
    const run = createMountRuntime(mountEnv(privateKeyPem), {
      now: () => NOW,
      createPool: () => fakePool() as never,
      createFourLibService: () => injected,
      agentOwnership: ownershipStub(),
    });
    expect(run.fourLibService).toBe(injected);
    expect(run.status().fourlib).toBe('ready');

    const service = new TokenService({ privateKeyPem, kid: 'dsh-1', now: () => NOW });
    // B36-I07：写要 org:write（原用例只有 org:read 就断言 201，是把缺陷写成了契约）
    const token = service
      .issue({ subject: 'u-1', orgId: 'org-a', actorType: 'user', scope: ['org:read', 'org:write'] })
      .token;

    const created = await run.handle({
      method: 'POST',
      url: '/v1/orgs/org-a/fourlib/resource',
      headers: bearer(token),
      body: JSON.stringify({ resourceType: 'rule', scope: 'platform', key: 'r-1', value: 'be brief' }),
    });
    expect(created?.status).toBe(201);
    const createdBody = JSON.parse(created?.body ?? '{}') as { orgId?: string; key?: string; value?: unknown };
    expect(createdBody.orgId).toBe('org-a');
    expect(createdBody.key).toBe('r-1');
    // 写响应不回明文 value（I01 契约）
    expect(createdBody.value).toBeUndefined();

    const listed = await run.handle({
      method: 'GET',
      url: '/v1/orgs/org-a/fourlib/resource?resourceType=rule&scope=platform',
      headers: bearer(token),
    });
    expect(listed?.status).toBe(200);
    const listedBody = JSON.parse(listed?.body ?? '{}') as { total?: number; items?: Array<{ key?: string; value?: string }> };
    expect(listedBody.total).toBe(1);
    expect(listedBody.items?.[0]).toMatchObject({ key: 'r-1', value: 'be brief' });
  });

  it('判据 3 的网关侧证据：scope 不含 org:read 的令牌 → 403 TOKEN_SCOPE_MISMATCH（required 报 org:read）', async () => {
    const { privateKeyPem } = keyPair();
    const run = createMountRuntime(mountEnv(privateKeyPem), {
      now: () => NOW,
      createPool: () => fakePool() as never,
      createFourLibService: () => new FourLibService(new MemoryFourLibProvider()),
      agentOwnership: ownershipStub(),
    });
    const service = new TokenService({ privateKeyPem, kid: 'dsh-1', now: () => NOW });
    const token = service.issue({ subject: 'u-1', orgId: 'org-a', actorType: 'user', scope: ['session:read'] }).token;
    const res = await run.handle({
      method: 'GET',
      url: '/v1/orgs/org-a/fourlib/resource?resourceType=rule&scope=platform',
      headers: bearer(token),
    });
    expect(res?.status).toBe(403);
    const body = JSON.parse(res?.body ?? '{}') as { error?: { code?: string; details?: { required?: string } } };
    expect(body.error?.code).toBe('TOKEN_SCOPE_MISMATCH');
    expect(body.error?.details?.required).toBe('org:read');
  });
});

/* ───────────────────────────── B36-I16 · 四库面用独立的池 ───────────────────────────── */

describe('createMountRuntime · 四库池隔离（B36-I16，现网 P0）', () => {
  const ORG_URL = 'postgres://fake/dsh';
  const IDENTITY_URL = 'postgres://fake/dsh_identity';
  const FOURLIB_URL = 'postgres://fake/dsh_fourlib';

  /** 带标签的假池：`query` 够把 org / members 的 happy path 打通，`end` 记账供释放用例断言。 */
  function labelledPool(label: string): {
    label: string;
    ends: () => number;
    pool: { query: (text: string) => Promise<{ rows: Record<string, unknown>[] }>; end: () => Promise<void> };
  } {
    let ends = 0;
    return {
      label,
      ends: () => ends,
      pool: {
        async query(text: string) {
          const sql = text.toLowerCase();
          if (sql.includes('from org_config') && sql.includes('org_id = $1')) return { rows: [ORG_ROW] };
          if (sql.includes('insert into org_membership')) return { rows: [ORG_MEMBER_ROW] };
          return { rows: [] };
        },
        async end() {
          ends += 1;
        },
      },
    };
  }

  function fullEnv(privateKeyPem: string): Record<string, string | undefined> {
    return {
      DSH__ORG__PG__URL: ORG_URL,
      DSH__IDENTITY__PG__URL: IDENTITY_URL,
      DSH__FOURLIB__PG__ENABLED: 'true',
      DSH__FOURLIB__PG__URL: FOURLIB_URL,
      DSH__IDENTITY__ES256_PRIVATEKEY: privateKeyPem,
      DSH__IDENTITY__ES256_KID: 'dsh-1',
    };
  }

  /** 每次 `createPool(connectionString)` 都记账并返回**按 connectionString 区分**的池对象。 */
  function recordingPools(): {
    calls: string[];
    pools: Map<string, ReturnType<typeof labelledPool>>;
    createPool: (connectionString: string) => never;
  } {
    const calls: string[] = [];
    const pools = new Map<string, ReturnType<typeof labelledPool>>();
    return {
      calls,
      pools,
      createPool: (connectionString: string) => {
        calls.push(connectionString);
        const tagged = labelledPool(connectionString);
        pools.set(connectionString, tagged);
        return tagged.pool as never;
      },
    };
  }

  it('判据 1/2：四库面拿的是 DSH__FOURLIB__PG__URL 建的池，org / identity 各用各自的串，三者不混用', () => {
    const { privateKeyPem } = keyPair();
    const recorder = recordingPools();
    let fourLibPoolSeen: unknown;
    const run = createMountRuntime(fullEnv(privateKeyPem), {
      now: () => NOW,
      createPool: recorder.createPool,
      // 只截获"交给四库 provider 的池对象"；服务实例本身用内存 provider，不碰真库。
      createFourLibService: (p) => {
        fourLibPoolSeen = p;
        return new FourLibService(new MemoryFourLibProvider());
      },
      agentOwnership: ownershipStub(),
    });

    expect(run.status().fourlib).toBe('ready');
    // 判据 1：三个面各按自己的 env 键建池（四库串**必须**出现；旧实现这里是 0 次）
    expect([...recorder.calls].sort()).toEqual([FOURLIB_URL, ORG_URL, IDENTITY_URL].sort());
    // 交给四库 provider 的，正是按四库串建出来的那个池对象
    expect(fourLibPoolSeen).toBe(recorder.pools.get(FOURLIB_URL)?.pool);
    // 判据 2：即便 org 池存在，四库池也是独立对象（旧实现会直接复用 `orgRuntime.pool`）
    expect(fourLibPoolSeen).not.toBe(recorder.pools.get(ORG_URL)?.pool);
    expect(fourLibPoolSeen).not.toBe(recorder.pools.get(IDENTITY_URL)?.pool);
  });

  it('判据 3：没有 DSH__FOURLIB__PG__URL 时不建四库池、fourlib 403（不回落 org 池）', async () => {
    const { privateKeyPem } = keyPair();
    const recorder = recordingPools();
    // org / identity 都有 PG，唯独四库没配——旧实现会把 org 池塞给四库 provider（本用例要求不得如此）
    const run = createMountRuntime(
      {
        DSH__ORG__PG__URL: ORG_URL,
        DSH__IDENTITY__PG__URL: IDENTITY_URL,
        DSH__IDENTITY__ES256_PRIVATEKEY: privateKeyPem,
        DSH__IDENTITY__ES256_KID: 'dsh-1',
      },
      { now: () => NOW, createPool: recorder.createPool, agentOwnership: ownershipStub() },
    );

    expect(recorder.calls).not.toContain(FOURLIB_URL);
    expect(run.fourLibService).toBeUndefined();
    expect(run.status().fourlib).toBe('dormant');

    const service = new TokenService({ privateKeyPem, kid: 'dsh-1', now: () => NOW });
    const token = service
      .issue({ subject: 'u-1', orgId: 'org-a', actorType: 'user', scope: ['org:read', 'org:write'] })
      .token;
    const res = await run.handle({
      method: 'GET',
      url: '/v1/orgs/org-a/fourlib/resource?resourceType=rule&scope=platform',
      headers: bearer(token),
    });
    expect(res?.status).toBe(403);
    const body = JSON.parse(res?.body ?? '{}') as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe('FORBIDDEN');
    // 证明拦下它的是"四库面休眠"这条，而不是平台令牌验签（否则只是一条通用 403）
    expect(body.error?.message).toContain('四库');
  });

  it('判据 4：close()/onModuleDestroy() 只 end 四库池，org / identity 的池不代管，且幂等', async () => {
    const { privateKeyPem } = keyPair();
    const recorder = recordingPools();
    const run = createMountRuntime(fullEnv(privateKeyPem), {
      now: () => NOW,
      createPool: recorder.createPool,
      agentOwnership: ownershipStub(),
    });

    expect(recorder.pools.get(FOURLIB_URL)?.ends()).toBe(0);
    await run.close();
    expect(recorder.pools.get(FOURLIB_URL)?.ends()).toBe(1);
    // org / identity 的池生命周期归各自运行时，本运行时不该碰
    expect(recorder.pools.get(ORG_URL)?.ends()).toBe(0);
    expect(recorder.pools.get(IDENTITY_URL)?.ends()).toBe(0);
    // 幂等：重复 close / Nest 钩子都只 end 一次
    await run.close();
    await run.onModuleDestroy();
    expect(recorder.pools.get(FOURLIB_URL)?.ends()).toBe(1);
  });

  it('判据 5：DSH__FOURLIB__PG__ENABLED=true 但 URL 为空 → 装配期 fail-closed 抛错', () => {
    const { privateKeyPem } = keyPair();
    const recorder = recordingPools();
    expect(() =>
      createMountRuntime(
        {
          DSH__SESSION__PG__URL: 'postgres://fake/db',
          DSH__FOURLIB__PG__ENABLED: 'true',
          DSH__IDENTITY__ES256_PRIVATEKEY: privateKeyPem,
          DSH__IDENTITY__ES256_KID: 'dsh-1',
        },
        { now: () => NOW, createPool: recorder.createPool, agentOwnership: ownershipStub() },
      ),
    ).toThrow(/DSH__FOURLIB__PG__URL/);
    // 抛错发生在四库池创建之前：绝不带着"错库"起来
    expect(recorder.calls).not.toContain(FOURLIB_URL);
  });

  it('判据 5 反面：ENABLED=false 且 URL 空 → 仍是休眠（403），不抛错', () => {
    const run = createMountRuntime(
      { DSH__SESSION__PG__URL: 'postgres://fake/db', DSH__FOURLIB__PG__ENABLED: 'false' },
      { now: () => NOW, createPool: () => fakePool() as never, agentOwnership: ownershipStub() },
    );
    expect(run.status().fourlib).toBe('dormant');
    expect(run.fourLibService).toBeUndefined();
  });
});

/* ─────────────── B36-I11 · agent 归属接线（identity 侧 ownership / audit） ─────────────── */

/**
 * I03（PR #416）把 `ownership` / `audit` 做成了 `AgentController` 的**可选依赖**，但装配文件
 * 不在它白名单 → 生产启动图里没人注入 → `POST /v1/agents` 照常 201、`fourlib_assistant_ownership`
 * 永远 0 行、补偿式路径永不执行。这组用例盯的就是"接上以后**真的**落了库 / **真的**能补偿"：
 *
 * - 判据 1：走 `handle()` 创建 agent → 归属表恰 1 行（真 `PgOwnershipRegistry` + 假池）；
 * - 判据 2：激活态没给端口 → **装配期抛错**（fail-closed，不静默 201）；
 * - 判据 3：identity 侧 ownership 端口被传入且非 `undefined`（可断言，不靠猜）；
 * - 判据 4：登记抛错 → 补偿把 agent 置 `retired`，接口 503 带 code，审计留痕。
 */
describe('createMountRuntime · agent 归属接线（B36-I11）', () => {
  /**
   * 会话库假池（`dsh`）：`agent_identity` 的插入 / 取 / 改都要回行——`setAgentStatus` 是
   * 「先 `getAgent` 再 `UPDATE`」，回不出行就走不到补偿，判据 4 也就没有证据。
   */
  function sessionPool(): {
    state: { agent: Record<string, unknown> | null; queries: string[] };
    pool: { query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>; end: () => Promise<void> };
  } {
    const state: { agent: Record<string, unknown> | null; queries: string[] } = { agent: null, queries: [] };
    return {
      state,
      pool: {
        async query(text: string, params: unknown[] = []) {
          const sql = text.toLowerCase().replace(/\s+/g, ' ');
          state.queries.push(sql);
          if (sql.includes('from org_config') && sql.includes('org_id = $1')) return { rows: [ORG_ROW] };
          if (sql.includes('insert into org_membership')) return { rows: [ORG_MEMBER_ROW] };
          if (sql.startsWith('insert into agent_identity')) {
            state.agent = {
              agent_id: String(params[0]),
              org_id: String(params[1]),
              display_name: String(params[2]),
              responsible_id: String(params[3]),
              status: 'active',
              preset_id: params[4] ?? null,
              agent_kind: params[5] ?? 'member',
              created_at: new Date(NOW).toISOString(),
              retired_at: null,
            };
            return { rows: [state.agent] };
          }
          if (sql.startsWith('select') && sql.includes('from agent_identity') && sql.includes('agent_id = $1')) {
            return { rows: state.agent === null ? [] : [state.agent] };
          }
          if (sql.startsWith('update agent_identity')) {
            const to = String(params[2]);
            state.agent =
              state.agent === null
                ? null
                : {
                    ...state.agent,
                    status: to,
                    retired_at: to === 'retired' ? new Date(NOW).toISOString() : state.agent.retired_at,
                  };
            return { rows: state.agent === null ? [] : [state.agent] };
          }
          return { rows: [] };
        },
        async end() {
          return undefined;
        },
      },
    };
  }

  /**
   * 四库库假池（`dsh_fourlib`）：只认归属表那条 `INSERT ... ON CONFLICT`，
   * 既回 `RETURNING`（否则真注册表会当成跨租户抢注抛错），也把"表里的行"记下来供断言。
   */
  function ownershipTablePool(): {
    rows: Array<{ orgId: string; assistantId: string; userId: string }>;
    pool: { query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>; end: () => Promise<void> };
  } {
    const rows: Array<{ orgId: string; assistantId: string; userId: string }> = [];
    return {
      rows,
      pool: {
        async query(text: string, params: unknown[] = []) {
          const sql = text.toLowerCase();
          if (!sql.includes('insert into fourlib_assistant_ownership')) return { rows: [] };
          const row = { orgId: String(params[0]), assistantId: String(params[1]), userId: String(params[2]) };
          const index = rows.findIndex((existing) => existing.assistantId === row.assistantId);
          if (index >= 0) {
            // 与真表同口径：别的组织拿同一个 assistant_id 抢注 → `ON CONFLICT ... WHERE` 不命中 → 0 行
            if (rows[index]?.orgId !== row.orgId) return { rows: [] };
            rows[index] = row;
          } else {
            rows.push(row);
          }
          return { rows: [{ assistant_id: row.assistantId }] };
        },
        async end() {
          return undefined;
        },
      },
    };
  }

  async function createAgent(run: ReturnType<typeof createMountRuntime>, privateKeyPem: string) {
    const service = new TokenService({ privateKeyPem, kid: 'dsh-1', now: () => NOW });
    const token = service.issue({ subject: 'u-1', orgId: 'org-a', actorType: 'user', scope: ['agent:rw'] }).token;
    const result = await run.handle({
      method: 'POST',
      url: '/v1/agents',
      headers: bearer(token),
      body: JSON.stringify({ name: 'agt-one' }),
    });
    if (result === null) throw new Error('POST /v1/agents 不该落到 null');
    return {
      status: result.status,
      json: JSON.parse(result.body) as {
        agentId?: string;
        status?: string;
        error?: { code?: string; message?: string; details?: Record<string, unknown> };
      },
    };
  }

  it('判据 1：走 handle() 创建 agent → fourlib_assistant_ownership 恰 1 行（真注册表 + 假池）', async () => {
    const { privateKeyPem } = keyPair();
    const session = sessionPool();
    const fourlib = ownershipTablePool();
    // 与生产同一写法：`createAgentOwnershipPort` 把"按目标组织建注册表"包成 identity 侧端口
    const ownership = createAgentOwnershipPort(
      (orgId) => new PgOwnershipRegistry(fourlib.pool, { orgId: orgId ?? 'org-none' }),
    );
    const run = createMountRuntime(mountEnv(privateKeyPem), {
      now: () => NOW,
      createPool: () => session.pool as never,
      agentOwnership: ownership,
    });

    const created = await createAgent(run, privateKeyPem);
    expect(created.status).toBe(201);
    expect(created.json.status).toBe('active');
    expect(created.json.agentId).toMatch(/^agt_/);

    // 行为证据（不是"注入了就算"）：归属表恰 1 行，组织 / 主体 / assistantId 都对得上
    expect(fourlib.rows).toHaveLength(1);
    expect(fourlib.rows[0]).toEqual({ orgId: 'org-a', assistantId: created.json.agentId, userId: 'u-1' });
  });

  it('判据 2：agent 面激活但没给归属端口 → 装配期抛错（不得静默 201）', () => {
    const { privateKeyPem } = keyPair();
    const session = sessionPool();
    expect(() =>
      createMountRuntime(mountEnv(privateKeyPem), {
        now: () => NOW,
        createPool: () => session.pool as never,
      }),
    ).toThrow(/缺归属登记端口/);
    // 抛错发生在装配期：一次 handle 都没打，也没有 agent 行落库
    expect(session.state.agent).toBeNull();
    // 休眠态（无 PG）不抛：那时 `/v1/agents` 回 403，不建池、也不需要端口
    expect(() => createMountRuntime({}, { now: () => NOW })).not.toThrow();
    expect(createMountRuntime({}, { now: () => NOW }).status()).toMatchObject({
      agents: 'dormant',
      agentOwnership: 'dormant',
    });
  });

  it('判据 3：identity 侧 ownership 端口被传入且非 undefined（同一实例到 identity 运行时与挂载面）', () => {
    const { privateKeyPem } = keyPair();
    const session = sessionPool();
    const port = ownershipStub();
    const run = createMountRuntime(mountEnv(privateKeyPem), {
      now: () => NOW,
      createPool: () => session.pool as never,
      agentOwnership: port,
    });

    expect(run.agentOwnership).toBeDefined();
    expect(run.agentOwnership).toBe(port);
    expect(run.status()).toMatchObject({ agents: 'ready', agentOwnership: 'ready' });

    // identity 侧（`createIdentityRuntime` 的 `agentsController`）拿到的是同一份端口
    const identityRuntime = createIdentityRuntime(mountEnv(privateKeyPem), {
      createPool: () => sessionPool().pool as never,
      ownership: port,
    });
    expect(identityRuntime.agentOwnership).toBeDefined();
    expect(identityRuntime.agentOwnership).toBe(port);
  });

  it('判据 4：登记抛错 → 补偿把 agent 置 retired，接口 503 带 code，审计留痕', async () => {
    const { privateKeyPem } = keyPair();
    const session = sessionPool();
    const realAudit = new AuditService(null, {
      audit: { memory: { enabled: true, capacity: 10 } },
    } as unknown as PlatformConfig);
    const run = createMountRuntime(mountEnv(privateKeyPem), {
      now: () => NOW,
      createPool: () => session.pool as never,
      // 生产路径可达性的证据：端口在、但登记必抛（模拟四库库不可用）
      agentOwnership: {
        async registerAssistant(): Promise<void> {
          throw new Error('fourlib PG 不可用');
        },
      },
      agentAudit: { record: (event) => realAudit.record(event) },
    });

    const created = await createAgent(run, privateKeyPem);
    // 绝不静默 201：登记失败 → 503 + code，且 details 说明已退役
    expect(created.status).toBe(503);
    expect(created.json.error?.code).toBe('AGENT_OWNERSHIP_REGISTER_FAILED');
    expect(created.json.error?.details?.retired).toBe(true);

    // 补偿真的执行了：identity 库那条 UPDATE 走了，行状态变成 retired
    expect(session.state.queries.some((sql) => sql.startsWith('update agent_identity'))).toBe(true);
    expect(session.state.agent?.status).toBe('retired');

    // 审计端口也确实被传进了控制器（`record` 对象形状，不是成员面那个函数端口）
    const page = await realAudit.query({});
    expect(page.total).toBe(1);
    expect(page.items[0]).toMatchObject({ action: 'agent.ownership.register', status: 'failure', orgId: 'org-a' });
    expect(page.items[0]?.payload?.code).toBe('AGENT_OWNERSHIP_REGISTER_FAILED');
  });
});
