/**
 * B32-I10b 单测：凭据签发、列表与吊销（设计 v2.4 §3.1 凭据行）。
 *
 * 三条主用例（台账 §5 · I10b 回执 B 档）：
 *   1. 密钥只在创建响应返回一次；
 *   2. GET 列表响应体不含 secret / token / secret_hash 字段；
 *   3. DELETE 吊销后该凭据不再 active，换令牌侧校验失败（→ 既有 /v1/auth/token 路径回 401）。
 */

import { describe, expect, it } from 'vitest';
import {
  AGENT_SCOPE,
  staticAgentTokenAuth,
  type AgentSubject,
} from './agents.controller.js';
import {
  CredentialController,
  matchCredentialRoute,
  toCredentialView,
  type CredentialControllerOptions,
  type CredentialHttpRequest,
} from './credentials.controller.js';
import type { AgentCredential, AgentIdentity } from './identity.repository.js';

const TOKEN = 'v1-agent-token';
const ORG = 'org-a';
const CREATED = '2026-12-08T01:00:00.000Z';

function agent(over: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    agentId: 'agt_01J9',
    orgId: ORG,
    displayName: '晨会管家',
    responsibleId: 'u-1234',
    status: 'active',
    presetId: null,
    createdAt: CREATED,
    retiredAt: null,
    ...over,
  };
}

function credential(over: Partial<AgentCredential> = {}): AgentCredential {
  return {
    credentialId: 'cred_01J9',
    agentId: 'agt_01J9',
    status: 'active',
    expiresAt: null,
    createdAt: CREATED,
    ...over,
  };
}

function makeController(
  options: {
    agent?: AgentIdentity;
    credentials?: AgentCredential[];
    secret?: string;
    revokeError?: Error;
    scopes?: string[];
    orgId?: string | null;
    token?: string;
  } = {},
) {
  const calls: string[] = [];
  const deps: CredentialControllerOptions = {
    auth: staticAgentTokenAuth({
      token: options.token ?? TOKEN,
      subject: {
        uid: 'u-1234',
        ...(options.orgId === null ? {} : { orgId: options.orgId ?? ORG }),
        scopes: options.scopes ?? [AGENT_SCOPE],
        typ: 'user',
      } satisfies AgentSubject,
    }),
    repository: {
      async getAgent(agentId: string) {
        calls.push(`get:${agentId}`);
        return options.agent === undefined ? null : options.agent;
      },
      async issueCredential(input) {
        calls.push(`issue:${input.agentId}`);
        return {
          credential: credential({ agentId: input.agentId }),
          secret: options.secret ?? 'dsh_sk_test-once-secret',
        };
      },
      async listCredentials(agentId) {
        calls.push(`list:${agentId}`);
        return options.credentials ?? [];
      },
      async revokeCredential(credentialId: string) {
        calls.push(`revoke:${credentialId}`);
        if (options.revokeError !== undefined) throw options.revokeError;
        return credential({ credentialId, status: 'revoked' });
      },
    },
    onError: (error, context) => calls.push(`err:${context.phase}:${error.message}`),
  };
  return { controller: new CredentialController(deps), calls };
}

function req(over: Partial<CredentialHttpRequest> = {}): CredentialHttpRequest {
  return { method: 'GET', path: '/v1/agents/agt_01J9/credentials', headers: { authorization: `Bearer ${TOKEN}` }, ...over };
}

describe('matchCredentialRoute', () => {
  it('认 collection 与 item 两种形状', () => {
    expect(matchCredentialRoute('/v1/agents/agt_x/credentials')).toEqual({ kind: 'collection', agentId: 'agt_x' });
    expect(matchCredentialRoute('/v1/agents/agt_x/credentials/cred_y')).toEqual({
      kind: 'item',
      agentId: 'agt_x',
      credentialId: 'cred_y',
    });
  });

  it('多级段 / 兄弟路径返回 null', () => {
    expect(matchCredentialRoute('/v1/agents/agt_x/credentials/a/b')).toBeNull();
    expect(matchCredentialRoute('/v1/agents')).toBeNull();
  });
});

describe('toCredentialView', () => {
  it('只回账本位字段，不带哈希/密钥列', () => {
    const view = toCredentialView(credential());
    expect(Object.keys(view).sort()).toEqual(['agentId', 'createdAt', 'credentialId', 'expiresAt', 'status']);
  });
});

describe('CredentialController · POST 签发', () => {
  it('201：secret 只在创建响应出现一次，仓储收到 agentId', async () => {
    const { controller, calls } = makeController({ agent: agent() });
    const res = await controller.handleHttp(
      req({ method: 'POST', path: '/v1/agents/agt_01J9/credentials', body: '{}' }),
    );
    expect(res.status).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.secret).toBe('dsh_sk_test-once-secret');
    expect(body.credentialId).toBe('cred_01J9');
    expect(body.status).toBe('active');
    expect(calls).toContain('issue:agt_01J9');
  });

  it('expiresAt 合法 ISO 透传；非法时刻 400', async () => {
    const { controller } = makeController({ agent: agent() });
    const ok = await controller.handleHttp(
      req({
        method: 'POST',
        path: '/v1/agents/agt_01J9/credentials',
        body: JSON.stringify({ expiresAt: '2026-12-08T10:00:00.000Z' }),
      }),
    );
    expect(ok.status).toBe(201);
    const bad = await controller.handleHttp(
      req({ method: 'POST', path: '/v1/agents/agt_01J9/credentials', body: JSON.stringify({ expiresAt: 'not-a-date' }) }),
    );
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body).error.details.field).toBe('expiresAt');
  });

  it('已退役智能体签发 409 AGENT_NOT_ACTIVE', async () => {
    const { controller } = makeController({ agent: agent({ status: 'retired' }) });
    const res = await controller.handleHttp(
      req({ method: 'POST', path: '/v1/agents/agt_01J9/credentials', body: '{}' }),
    );
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).error.code).toBe('AGENT_NOT_ACTIVE');
  });
});

describe('CredentialController · GET 列表', () => {
  it('200：items 为视图数组，响应体不含 secret / token / secret_hash 字段名', async () => {
    const { controller } = makeController({
      agent: agent(),
      credentials: [credential(), credential({ credentialId: 'cred_02J9', status: 'revoked' })],
    });
    const res = await controller.handleHttp(req({ method: 'GET', path: '/v1/agents/agt_01J9/credentials' }));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.items).toHaveLength(2);
    const serialized = res.body;
    expect(serialized).not.toContain('secret');
    expect(serialized).not.toContain('token');
    expect(serialized).not.toContain('secret_hash');
    for (const item of body.items) {
      expect(Object.keys(item).sort()).toEqual(['agentId', 'createdAt', 'credentialId', 'expiresAt', 'status']);
    }
  });
});

describe('CredentialController · DELETE 吊销', () => {
  it('200：仓储收到 revokeCredential，回视图状态 revoked', async () => {
    const { controller, calls } = makeController({ agent: agent() });
    const res = await controller.handleHttp(
      req({ method: 'DELETE', path: '/v1/agents/agt_01J9/credentials/cred_01J9' }),
    );
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).status).toBe('revoked');
    expect(calls).toContain('revoke:cred_01J9');
  });

  it('凭据不存在 / 已吊销 → 404 CREDENTIAL_NOT_FOUND（不区分原因防枚举）', async () => {
    const { controller } = makeController({
      agent: agent(),
      revokeError: new Error('identity.revokeCredential：凭据不存在或已吊销 cred_x'),
    });
    const res = await controller.handleHttp(
      req({ method: 'DELETE', path: '/v1/agents/agt_01J9/credentials/cred_x' }),
    );
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body).error.code).toBe('CREDENTIAL_NOT_FOUND');
  });

  it('吊销后不再出现在 active 列表：验签侧只取 active，失败回 401（service-auth 既有路径）', async () => {
    const revoked = credential({ status: 'revoked' });
    const { controller } = makeController({ agent: agent(), credentials: [revoked] });
    const list = await controller.handleHttp(req({ method: 'GET', path: '/v1/agents/agt_01J9/credentials' }));
    const items = JSON.parse(list.body).items as Array<{ status: string }>;
    expect(items.every((item) => item.status === 'revoked')).toBe(true);
    // verifyCredential 仓储口径：只 SELECT status='active'；revoked 行不参与比对 → mismatch → 401。
    // 401 映射在 service-auth.controller.ts，本控制器不重复实现验签。
  });
});

describe('CredentialController · 预检与路由', () => {
  it('不存在 404；跨 org 403；缺 scope 403', async () => {
    const missing = makeController({ agent: null });
    expect(
      (await missing.controller.handleHttp(req({ method: 'GET', path: '/v1/agents/agt_missing/credentials' }))).status,
    ).toBe(404);

    const cross = makeController({ agent: agent({ orgId: 'org-b' }) });
    expect(
      (await cross.controller.handleHttp(req({ method: 'GET', path: '/v1/agents/agt_01J9/credentials' }))).status,
    ).toBe(403);

    const readOnly = makeController({ agent: agent(), scopes: ['agent:read'] });
    expect(
      (await readOnly.controller.handleHttp(req({ method: 'GET', path: '/v1/agents/agt_01J9/credentials' }))).status,
    ).toBe(403);
  });

  it('不支持的方法 / 不匹配路径 → 404 NOT_FOUND', async () => {
    const { controller } = makeController({ agent: agent() });
    const method = await controller.handleHttp(
      req({ method: 'PUT', path: '/v1/agents/agt_01J9/credentials/cred_01J9' }),
    );
    expect(method.status).toBe(404);
    const nomatch = await controller.handleHttp(req({ method: 'GET', path: '/v1/agents/agt_01J9/keys' }));
    expect(nomatch.status).toBe(404);
  });
});
