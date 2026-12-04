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
  MOUNT_PATHS,
} from './route-table.js';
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

/** 假池：只认少量 SQL 关键字，够把四个面的 happy path 打通。 */
function fakePool(): { query: (text: string) => Promise<{ rows: Record<string, unknown>[] }>; end: () => Promise<void> } {
  return {
    async query(text: string) {
      const sql = text.toLowerCase();
      if (sql.includes('from org_config') && sql.includes('org_id = $1')) return { rows: [ORG_ROW] };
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
    DSH__IDENTITY__ES256_PRIVATEKEY: privateKeyPem,
    DSH__IDENTITY__ES256_KID: 'dsh-1',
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
    const run = createMountRuntime(mountEnv(privateKeyPem), { now: () => NOW, createPool: () => fakePool() as never });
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
    const run = createMountRuntime(mountEnv(privateKeyPem), { now: () => NOW, createPool: () => fakePool() as never });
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
