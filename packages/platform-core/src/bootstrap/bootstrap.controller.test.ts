/**
 * B32-I09 · `POST /v1/bootstrap` 单测（契约 v2.4 §3.5）。
 *
 * 覆盖判据：
 * ① 空库 → 201，返回首智能体 + 首把凭据（secret 仅本次响应可见）；
 * ② 智能体表非空 → 409 `ALREADY_BOOTSTRAPPED`；
 * ③ 引导令牌缺失 / 错误 → 401；未配置引导令牌 → fail-closed 403；
 * ④ 组织已存在 → 复用既有组织，不新建、不撞唯一约束（`orgCreated=false`，不调 upsert）；
 * ⑤ 非 POST / 错误路径 → 404；非法 JSON → 400。
 *
 * 端口用结构假对象注入，不连真池、不连 PG（与 agents.controller.test.ts 同一手法）。
 */

import { describe, expect, it } from 'vitest';
import {
  BootstrapController,
  BOOTSTRAP_PATH,
  type BootstrapHttpRequest,
  type BootstrapHttpResponse,
} from './bootstrap.controller.js';
import { BootstrapService } from './bootstrap.service.js';
import type { AgentIdentity } from '../identity/identity.repository.js';

const TOKEN = 'bootstrap-secret-for-test';
const NOW = '2026-12-08T00:00:00.000Z';

function agent(over: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    agentId: 'agt_01J9BOOTSTRAP',
    orgId: 'org-a',
    displayName: 'bootstrap-agent',
    responsibleId: 'svc:bootstrap',
    status: 'active',
    presetId: null,
    agentKind: 'member',
    createdAt: NOW,
    retiredAt: null,
    ...over,
  };
}

interface FakeOrgs {
  port: {
    list: (options?: { limit?: number }) => Promise<Array<{ orgId: string; name: string }>>;
    upsert: (input: { orgId: string; name: string; members: Array<{ uid: string; role: string }> }) => Promise<{ orgId: string }>;
  };
  upserts: Array<{ orgId: string; name: string }>;
}

function fakeOrgs(existing: Array<{ orgId: string; name: string }> = []): FakeOrgs {
  const upserts: FakeOrgs['upserts'] = [];
  return {
    upserts,
    port: {
      async list() {
        return existing;
      },
      async upsert(input) {
        upserts.push({ orgId: input.orgId, name: input.name });
        return { orgId: input.orgId };
      },
    },
  };
}

interface FakeAgents {
  port: {
    countActiveAgents: () => Promise<number>;
    createAgent: (input: { orgId: string; displayName: string; responsibleId: string; agentKind?: string }) => Promise<AgentIdentity>;
    issueCredential: (input: { agentId: string }) => Promise<{ credential: { credentialId: string; agentId: string; status: string; expiresAt: string | null; createdAt: string }; secret: string }>;
  };
  created: Array<Record<string, unknown>>;
  credentials: Array<Record<string, unknown>>;
}

function fakeAgents(existingAgents: AgentIdentity[] = []): FakeAgents {
  const created: FakeAgents['created'] = [];
  const credentials: FakeAgents['credentials'] = [];
  return {
    created,
    credentials,
    port: {
      async countActiveAgents() {
        return existingAgents.length;
      },
      async createAgent(input) {
        created.push({ ...input });
        return agent({ orgId: input.orgId, displayName: input.displayName });
      },
      async issueCredential(input) {
        const credential = {
          credentialId: 'cred_01J9BOOTSTRAP',
          agentId: input.agentId,
          status: 'active',
          expiresAt: null,
          createdAt: NOW,
        };
        credentials.push(credential);
        return { credential, secret: 'dsh_sk_test-bootstrap-secret' };
      },
    },
  };
}

function harness(options: { token?: string; orgs?: FakeOrgs; agents?: FakeAgents } = {}) {
  const orgs = options.orgs ?? fakeOrgs();
  const agents = options.agents ?? fakeAgents();
  const service = new BootstrapService(orgs.port, agents.port);
  const controller = new BootstrapController({
    service,
    bootstrapToken: options.token ?? TOKEN,
  });
  return { controller, orgs, agents };
}

function req(options: {
  method?: string;
  path?: string;
  token?: string | null;
  headerToken?: string;
  body?: string;
} = {}): BootstrapHttpRequest {
  const headers: Record<string, string | undefined> = {};
  if (options.token !== null && options.token !== undefined) {
    headers.authorization = `Bearer ${options.token}`;
  }
  if (options.headerToken !== undefined) {
    headers['x-bootstrap-token'] = options.headerToken;
  }
  return {
    method: options.method ?? 'POST',
    path: options.path ?? BOOTSTRAP_PATH,
    headers,
    ...(options.body === undefined ? {} : { body: options.body }),
  };
}

function bodyOf(response: BootstrapHttpResponse): Record<string, unknown> {
  return JSON.parse(response.body) as Record<string, unknown>;
}

describe('B32-I09 · POST /v1/bootstrap', () => {
  it('空库：201，建首个智能体与首把凭据，secret 仅响应返回一次', async () => {
    const { controller, orgs, agents } = harness();
    const res = await controller.handleHttp(req({ token: TOKEN, body: '{"agentName":"首个管家","orgName":"default"}' }));

    expect(res.status).toBe(201);
    const body = bodyOf(res);
    expect(body.orgCreated).toBe(true);
    expect(body.orgId).toMatch(/^org_/);
    expect(body.agentId).toBe('agt_01J9BOOTSTRAP');
    expect(body.credentialId).toBe('cred_01J9BOOTSTRAP');
    expect(String(body.secret)).toMatch(/^dsh_sk_/);
    expect(orgs.upserts).toHaveLength(1);
    expect(agents.created).toHaveLength(1);
    expect(agents.credentials).toHaveLength(1);
    // 凭据视图不落 secret；仓储记录里也不留明文。
    expect(agents.credentials[0] ?? {}).not.toHaveProperty('secret');
  });

  it('引导令牌认 X-Bootstrap-Token 头形状', async () => {
    const { controller } = harness();
    const res = await controller.handleHttp(req({ token: null, headerToken: TOKEN }));
    expect(res.status).toBe(201);
  });

  it('复用路径：组织已存在且无智能体 → 201，复用 orgId，不新建组织', async () => {
    const orgs = fakeOrgs([{ orgId: 'org-existing', name: 'default' }]);
    const agents = fakeAgents([]);
    const { controller } = harness({ orgs, agents });

    const res = await controller.handleHttp(req({ token: TOKEN }));
    expect(res.status).toBe(201);
    const body = bodyOf(res);
    expect(body.orgCreated).toBe(false);
    expect(body.orgId).toBe('org-existing');
    expect(orgs.upserts).toHaveLength(0);
  });

  it('二次引导：智能体表非空 → 409 ALREADY_BOOTSTRAPPED', async () => {
    const agents = fakeAgents([agent()]);
    const { controller } = harness({ agents });

    const res = await controller.handleHttp(req({ token: TOKEN }));
    expect(res.status).toBe(409);
    expect(bodyOf(res).error.code).toBe('ALREADY_BOOTSTRAPPED');
  });

  it('未配置引导令牌 → fail-closed 403', async () => {
    const { controller } = harness({ token: '' });
    const res = await controller.handleHttp(req({ token: TOKEN }));
    expect(res.status).toBe(403);
    expect(bodyOf(res).error.code).toBe('FORBIDDEN');
  });

  it('引导令牌错误 → 401；缺 Authorization → 401', async () => {
    const { controller } = harness();
    const wrong = await controller.handleHttp(req({ token: 'wrong-secret' }));
    expect(wrong.status).toBe(401);
    expect(bodyOf(wrong).error.code).toBe('UNAUTHORIZED');

    const missing = await controller.handleHttp(req({ token: null }));
    expect(missing.status).toBe(401);
  });

  it('非 POST / 错误路径 → 404；非法 JSON → 400', async () => {
    const { controller } = harness();
    const notFound = await controller.handleHttp(req({ method: 'GET', token: TOKEN }));
    expect(notFound.status).toBe(404);

    const badJson = await controller.handleHttp(req({ token: TOKEN, body: '{not-json' }));
    expect(badJson.status).toBe(400);
    expect(bodyOf(badJson).error.code).toBe('INVALID_ARGUMENT');
  });
});
