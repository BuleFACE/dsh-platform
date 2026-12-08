/**
 * B29-I16 单测：`POST|GET /v1/agents`（契约 §3.1-A3）。
 *
 * 重点：① `name` 落 `display_name`、`responsibleId` 取令牌主体、`description` 不落库也不回显；
 * ② 跨 org 403（不是 404）；③ §1.5 分页；④ `createdAt` 归一秒 ISO。
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  AGENT_DEFAULT_LIMIT,
  AGENT_MAX_LIMIT,
  AGENT_SCOPE,
  AGENT_SCAN_LIMIT,
  AGENT_SCOPE_VOCABULARY,
  assertAgentScopeInVocabulary,
  AgentController,
  type AgentControllerOptions,
  type AgentHttpRequest,
  createAgentNodeHandler,
  decodeAgentCursor,
  encodeAgentCursor,
  parseAgentCreateBody,
  parseAgentListQuery,
  staticAgentTokenAuth,
  toAgentView,
} from './agents.controller.js';
import { IdentityConflictError, type AgentIdentity, type AgentStatus } from './identity.repository.js';

const TOKEN = 'v1-agent-token';
const ORG = 'org-a';
const CREATED = new Date('2026-12-04T09:30:00.000Z');

function agent(over: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    agentId: 'agt_01J9',
    orgId: ORG,
    displayName: '晨会管家',
    responsibleId: 'u-1234',
    status: 'active',
    presetId: null,
    createdAt: CREATED.toString(),
    retiredAt: null,
    ...over,
  };
}

function makeController(
  options: {
    agent?: AgentIdentity;
    agents?: AgentIdentity[];
    onCreate?: (input: unknown) => AgentIdentity;
    onSetStatus?: (agentId: string, status: AgentStatus) => AgentIdentity;
    scopes?: string[];
    orgId?: string | null;
    token?: string;
    presetExists?: (presetId: string) => Promise<boolean>;
  } = {},
) {
  const calls: string[] = [];
  const created: unknown[] = [];
  const deps: AgentControllerOptions = {
    auth: staticAgentTokenAuth({
      token: options.token ?? TOKEN,
      subject: {
        uid: 'u-1234',
        ...(options.orgId === null ? {} : { orgId: options.orgId ?? ORG }),
        scopes: options.scopes ?? ['agent:rw'],
        typ: 'user',
      },
    }),
    repository: {
      async createAgent(input) {
        created.push(input);
        if (options.onCreate) return options.onCreate(input);
        return agent({
          orgId: input.orgId,
          displayName: input.displayName,
          responsibleId: input.responsibleId,
          presetId: input.presetId ?? null,
        });
      },
      async listAgents(orgId, opts) {
        calls.push(`list:${orgId}:${opts?.status ?? '-'}:${String(opts?.limit ?? '-')}`);
        return options.agents ?? [];
      },
      async getAgent(agentId) {
        calls.push(`get:${agentId}`);
        return options.agent === undefined ? null : options.agent;
      },
      async setAgentStatus(agentId, status) {
        calls.push(`setStatus:${agentId}:${status}`);
        if (options.onSetStatus) return options.onSetStatus(agentId, status);
        return { ...(options.agent ?? agent()), status };
      },
    },
    presetExists: options.presetExists ?? (async () => true),
    onError: (error, context) => calls.push(`err:${context.phase}:${error.message}`),
  };
  return { controller: new AgentController(deps), calls, created };
}

function req(over: Partial<AgentHttpRequest> = {}): AgentHttpRequest {
  return { method: 'GET', path: '/v1/agents', headers: { authorization: `Bearer ${TOKEN}` }, ...over };
}

describe('parseAgentCreateBody', () => {
  it('name 必填/≤64；description 只校验不落库；orgId 可省', () => {
    const ok = parseAgentCreateBody(JSON.stringify({ name: ' 晨会管家 ', orgId: ORG, description: '会议纪要' }));
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.body.name).toBe('晨会管家');
      expect(ok.body.description).toBe('会议纪要');
      expect(ok.body.orgId).toBe(ORG);
    }
    expect(parseAgentCreateBody(JSON.stringify({ name: '' })).ok).toBe(false);
    expect(parseAgentCreateBody(JSON.stringify({ name: 'x'.repeat(65) })).ok).toBe(false);
    expect(parseAgentCreateBody(JSON.stringify({ name: 'x', description: 5 })).ok).toBe(false);
    expect(parseAgentCreateBody(JSON.stringify({ name: 'x', orgId: 'org.a' })).ok).toBe(false);
    expect(parseAgentCreateBody('').ok).toBe(false);
  });
});

describe('parseAgentListQuery', () => {
  it('orgId 必填、status 三值、limit 默认/截断/非法', () => {
    expect(parseAgentListQuery('').ok).toBe(false);
    const plain = parseAgentListQuery('orgId=org-a');
    expect(plain.ok && plain.query.limit).toBe(AGENT_DEFAULT_LIMIT);
    const big = parseAgentListQuery('orgId=org-a&limit=9999');
    expect(big.ok && big.query.limit).toBe(AGENT_MAX_LIMIT);
    const bad = parseAgentListQuery('orgId=org-a&limit=-1');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe('INVALID_LIMIT');
    expect(parseAgentListQuery('orgId=org-a&status=dead').ok).toBe(false);
    const retired = parseAgentListQuery('orgId=org-a&status=retired');
    expect(retired.ok && retired.query.status).toBe('retired');
  });
});

describe('toAgentView / cursor', () => {
  it('出参是 name 不是 displayName；不含 responsibleId；时间 ISO', () => {
    const view = toAgentView(agent());
    expect(Object.keys(view).sort()).toEqual(['agentId', 'createdAt', 'name', 'orgId', 'status'].sort());
    expect(view.name).toBe('晨会管家');
    expect(view.createdAt).toBe('2026-12-04T09:30:00.000Z');
    expect(JSON.stringify(view)).not.toContain('GMT');
  });

  it('cursor 往返；坏 cursor null', () => {
    expect(decodeAgentCursor(encodeAgentCursor(agent()))).toEqual({
      createdAt: '2026-12-04T09:30:00.000Z',
      agentId: 'agt_01J9',
    });
    expect(decodeAgentCursor('!!!')).toBeNull();
    expect(decodeAgentCursor(Buffer.from('无分隔符', 'utf8').toString('base64url'))).toBeNull();
  });
});

describe('AgentController · create', () => {
  it('201 + 契约五键；name→displayName、responsibleId=令牌主体、description 丢弃', async () => {
    const { controller, created } = makeController();
    const res = await controller.handleHttp(
      req({ method: 'POST', body: JSON.stringify({ name: '晨会管家', orgId: ORG, description: '会议纪要' }) }),
    );
    expect(res.status).toBe(201);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(
      ['agentId', 'createdAt', 'name', 'orgId', 'presetId', 'status'].sort(),
    );
    expect(body.status).toBe('active');
    expect(body.presetId).toBeNull();
    expect(JSON.stringify(body)).not.toContain('会议纪要');
    expect(created[0]).toEqual({ orgId: ORG, displayName: '晨会管家', responsibleId: 'u-1234' });
  });

  it('orgId 缺省落到令牌组织；都没有 → 400', async () => {
    const { controller, created } = makeController();
    await controller.handleHttp(req({ method: 'POST', body: JSON.stringify({ name: 'x' }) }));
    expect((created[0] as { orgId: string }).orgId).toBe(ORG);

    const noOrg = makeController({ orgId: null });
    const res = await noOrg.controller.handleHttp(req({ method: 'POST', body: JSON.stringify({ name: 'x' }) }));
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.details.field).toBe('orgId');
  });

  it('跨 org 403；缺 scope 403；缺令牌 401；冲突 409；库错 503', async () => {
    const cross = makeController();
    const res = await cross.controller.handleHttp(
      req({ method: 'POST', body: JSON.stringify({ name: 'x', orgId: 'org-b' }) }),
    );
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('ORG_MISMATCH');

    // I16fix：agent:read / agent:write 是词表外的第 9、第 10 个词，不再被认；没有 agent:rw 就 403
    const readOnly = makeController({ scopes: ['agent:read'] });
    expect((await readOnly.controller.handleHttp(req({ method: 'POST', body: JSON.stringify({ name: 'x' }) }))).status).toBe(403);
    expect((await makeController().controller.handleHttp(req({ method: 'POST', body: JSON.stringify({ name: 'x' }), headers: {} }))).status).toBe(401);

    const conflict = makeController({
      onCreate: () => {
        throw new IdentityConflictError('agent 已存在：agt_01J9');
      },
    });
    const resConflict = await conflict.controller.handleHttp(req({ method: 'POST', body: JSON.stringify({ name: 'x' }) }));
    expect(resConflict.status).toBe(409);

    const broken = makeController({
      onCreate: () => {
        throw new Error('relation "agent_identity" does not exist');
      },
    });
    const resBroken = await broken.controller.handleHttp(req({ method: 'POST', body: JSON.stringify({ name: 'x' }) }));
    expect(resBroken.status).toBe(503);
    expect(resBroken.body).not.toContain('relation');
  });

  it('body 非法 → 400 + field', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(req({ method: 'POST', body: JSON.stringify({ name: '' }) }));
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.details.field).toBe('name');
  });

  it('带 presetId：先验存在性，通过后落库并透传给仓储', async () => {
    const seen: string[] = [];
    const { controller, created } = makeController({
      presetExists: async (presetId) => {
        seen.push(presetId);
        return true;
      },
    });
    const res = await controller.handleHttp(
      req({ method: 'POST', body: JSON.stringify({ name: '绑定管家', orgId: ORG, presetId: 'ps-1' }) }),
    );
    expect(res.status).toBe(201);
    expect(seen).toEqual(['ps-1']);
    expect((created[0] as { presetId: string }).presetId).toBe('ps-1');
    // B30-I24：201 回带绑定的 presetId（与 GET 详情同字段口径）。
    expect((JSON.parse(res.body) as { presetId: string }).presetId).toBe('ps-1');
  });

  it('不带 presetId：仍能建，仓储入参不带 presetId 键', async () => {
    const { controller, created } = makeController();
    const res = await controller.handleHttp(
      req({ method: 'POST', body: JSON.stringify({ name: '裸管家', orgId: ORG }) }),
    );
    expect(res.status).toBe(201);
    expect(created[0]).toEqual({ orgId: ORG, displayName: '裸管家', responsibleId: 'u-1234' });
  });

  it('presetId 不存在 → 404 PRESET_NOT_FOUND，不调仓储建 agent', async () => {
    const { controller, created } = makeController({
      presetExists: async () => false,
    });
    const res = await controller.handleHttp(
      req({ method: 'POST', body: JSON.stringify({ name: '坏绑定', orgId: ORG, presetId: 'ps-missing' }) }),
    );
    expect(res.status).toBe(404);
    const err = JSON.parse(res.body).error;
    expect(err.code).toBe('PRESET_NOT_FOUND');
    expect(err.details.presetId).toBe('ps-missing');
    expect(created).toHaveLength(0);
  });

  it('presetId 空串 / 非字符串 → 400 INVALID_ARGUMENT', async () => {
    const { controller } = makeController();
    const empty = await controller.handleHttp(
      req({ method: 'POST', body: JSON.stringify({ name: 'x', orgId: ORG, presetId: '   ' }) }),
    );
    expect(empty.status).toBe(400);
    expect(JSON.parse(empty.body).error.details.field).toBe('presetId');
    const bad = await controller.handleHttp(
      req({ method: 'POST', body: JSON.stringify({ name: 'x', orgId: ORG, presetId: 7 }) }),
    );
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body).error.details.field).toBe('presetId');
  });
});

describe('AgentController · list', () => {
  it('200 + 分页；status 下推仓储；跨 org 403', async () => {
    const agents = [agent({ agentId: 'agt_1' }), agent({ agentId: 'agt_2', createdAt: '2026-12-04T09:00:00.000Z' })];
    const { controller, calls } = makeController({ agents });
    const res = await controller.handleHttp(req({ path: '/v1/agents?orgId=org-a&status=active&limit=1' }));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { items: Array<{ agentId: string }>; hasMore: boolean; nextCursor: string };
    expect(body.items.map((item) => item.agentId)).toEqual(['agt_1']);
    expect(body.hasMore).toBe(true);
    expect(calls).toContain(`list:org-a:active:${String(AGENT_SCAN_LIMIT)}`);

    const cross = makeController();
    expect((await cross.controller.handleHttp(req({ path: '/v1/agents?orgId=org-b' }))).status).toBe(403);

    const bad = makeController();
    expect((await bad.controller.handleHttp(req({ path: '/v1/agents?orgId=org-a&cursor=!!!' }))).status).toBe(400);
  });

  it('两页不跳不重（DESC 序）', async () => {
    const agents = ['a', 'b', 'c'].map((name, index) =>
      agent({
        agentId: `agt_${name}`,
        createdAt: new Date(Date.parse('2026-12-04T09:00:00.000Z') + index * 60_000).toString(),
      }),
    );
    const desc = [...agents].reverse();
    const { controller } = makeController({ agents: desc });
    const first = JSON.parse((await controller.handleHttp(req({ path: '/v1/agents?orgId=org-a&limit=2' }))).body) as {
      items: Array<{ agentId: string }>;
      nextCursor: string;
    };
    expect(first.items.map((item) => item.agentId)).toEqual(['agt_c', 'agt_b']);
    const second = JSON.parse(
      (await controller.handleHttp(req({ path: `/v1/agents?orgId=org-a&limit=2&cursor=${encodeURIComponent(first.nextCursor)}` }))).body,
    ) as { items: Array<{ agentId: string }>; hasMore: boolean };
    expect(second.items.map((item) => item.agentId)).toEqual(['agt_a']);
    expect(second.hasMore).toBe(false);
  });

  it('扫满上限 → 带 truncated 提醒（即使还有下一页）', async () => {
    const many = Array.from({ length: AGENT_SCAN_LIMIT }, (_, index) =>
      agent({ agentId: `agt_${String(index)}`, createdAt: new Date(Date.parse('2026-12-04T09:00:00.000Z') - index * 1000).toString() }),
    );
    const { controller } = makeController({ agents: many });
    const body = JSON.parse((await controller.handleHttp(req({ path: '/v1/agents?orgId=org-a&limit=200' }))).body) as {
      hasMore: boolean;
      truncated?: boolean;
    };
    expect(body.hasMore).toBe(true);
    expect(body.truncated).toBe(true);
  });

  it('没扫满上限就不带 truncated', async () => {
    const { controller } = makeController({ agents: [agent()] });
    const body = JSON.parse((await controller.handleHttp(req({ path: '/v1/agents?orgId=org-a' }))).body) as {
      truncated?: boolean;
    };
    expect(body.truncated).toBeUndefined();
  });

  it('别的 method / 别的路径 → 404', async () => {
    const { controller } = makeController();
    expect((await controller.handleHttp(req({ method: 'DELETE' }))).status).toBe(404);
    expect((await controller.handleHttp(req({ path: '/v1/agent' }))).status).toBe(404);
  });
});

describe('AgentController · GET /v1/agents/:id（I16）', () => {
  const one = agent();

  it('200 详情：键对齐 I07/I08 解析 + presetId（未绑定为 null）', async () => {
    const { controller, calls } = makeController({ agent: one });
    const res = await controller.handleHttp(req({ path: '/v1/agents/agt_01J9' }));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(
      ['agentId', 'name', 'orgId', 'responsibleId', 'status', 'presetId', 'createdAt'].sort(),
    );
    expect(body.agentId).toBe('agt_01J9');
    expect(body.name).toBe('晨会管家');
    expect(body.orgId).toBe(ORG);
    expect(body.responsibleId).toBe('u-1234');
    expect(body.status).toBe('active');
    expect(body.presetId).toBeNull();
    expect(body.createdAt).toBe('2026-12-04T09:30:00.000Z');
    expect(calls).toContain('get:agt_01J9');
  });

  it('200 详情：回读绑定的 presetId 与仓储一致', async () => {
    const bound = agent({ presetId: 'ps-1' });
    const { controller } = makeController({ agent: bound });
    const res = await controller.handleHttp(req({ path: '/v1/agents/agt_01J9' }));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body.presetId).toBe('ps-1');
  });

  it('不存在 → 404 AGENT_NOT_FOUND', async () => {
    const { controller, calls } = makeController({ agent: null });
    const res = await controller.handleHttp(req({ path: '/v1/agents/agt_missing' }));
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body).error.code).toBe('AGENT_NOT_FOUND');
    expect(calls).toContain('get:agt_missing');
  });

  it('跨 org → 403 ORG_MISMATCH；缺 scope → 403；多级段 → 404', async () => {
    const cross = makeController({ agent: agent({ orgId: 'org-b' }) });
    expect((await cross.controller.handleHttp(req({ path: '/v1/agents/agt_01J9' }))).status).toBe(403);
    expect(JSON.parse((await cross.controller.handleHttp(req({ path: '/v1/agents/agt_01J9' }))).body).error.code).toBe('ORG_MISMATCH');

    const readOnly = makeController({ scopes: ['agent:read'] });
    expect((await readOnly.controller.handleHttp(req({ path: '/v1/agents/agt_01J9' }))).status).toBe(403);

    const flat = makeController({ agent: one });
    expect((await flat.controller.handleHttp(req({ path: '/v1/agents/agt_01J9/credential' }))).status).toBe(404);
  });
});

describe('AgentController · PATCH /v1/agents/:id（B32-I10a 状态迁移）', () => {
  it('active → suspended 200；仓储收到 setAgentStatus(…, suspended)', async () => {
    const { controller, calls } = makeController({ agent: agent({ status: 'active' }) });
    const res = await controller.handleHttp(
      req({ method: 'PATCH', path: '/v1/agents/agt_01J9', body: JSON.stringify({ status: 'suspended' }) }),
    );
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).status).toBe('suspended');
    expect(calls).toContain('setStatus:agt_01J9:suspended');
  });

  it('active → retired 200（软删除走退役终态）', async () => {
    const { controller, calls } = makeController({ agent: agent({ status: 'active' }) });
    const res = await controller.handleHttp(
      req({ method: 'PATCH', path: '/v1/agents/agt_01J9', body: JSON.stringify({ status: 'retired' }) }),
    );
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).status).toBe('retired');
    expect(calls).toContain('setStatus:agt_01J9:retired');
  });

  it('suspended → active 合法回切 200', async () => {
    const { controller } = makeController({ agent: agent({ status: 'suspended' }) });
    const res = await controller.handleHttp(
      req({ method: 'PATCH', path: '/v1/agents/agt_01J9', body: JSON.stringify({ status: 'active' }) }),
    );
    expect(res.status).toBe(200);
  });

  it('retired 终态：复活 / 再退役都 409 AGENT_STATUS_TRANSITION_INVALID', async () => {
    const retired = makeController({ agent: agent({ status: 'retired' }) });
    const revive = await retired.controller.handleHttp(
      req({ method: 'PATCH', path: '/v1/agents/agt_01J9', body: JSON.stringify({ status: 'active' }) }),
    );
    expect(revive.status).toBe(409);
    expect(JSON.parse(revive.body).error.code).toBe('AGENT_STATUS_TRANSITION_INVALID');
    const again = await retired.controller.handleHttp(
      req({ method: 'PATCH', path: '/v1/agents/agt_01J9', body: JSON.stringify({ status: 'retired' }) }),
    );
    expect(again.status).toBe(409);
  });

  it('active → active 不是合法迁移 409；details 带 from/to', async () => {
    const { controller } = makeController({ agent: agent({ status: 'active' }) });
    const res = await controller.handleHttp(
      req({ method: 'PATCH', path: '/v1/agents/agt_01J9', body: JSON.stringify({ status: 'active' }) }),
    );
    expect(res.status).toBe(409);
    const err = JSON.parse(res.body).error;
    expect(err.code).toBe('AGENT_STATUS_TRANSITION_INVALID');
    expect(err.details).toEqual({ from: 'active', to: 'active' });
  });

  it('status 非三态 / body 非法 → 400 INVALID_ARGUMENT', async () => {
    const { controller } = makeController({ agent: agent({ status: 'active' }) });
    const bad = await controller.handleHttp(
      req({ method: 'PATCH', path: '/v1/agents/agt_01J9', body: JSON.stringify({ status: 'deleted' }) }),
    );
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body).error.details.field).toBe('status');
    const empty = await controller.handleHttp(req({ method: 'PATCH', path: '/v1/agents/agt_01J9', body: '' }));
    expect(empty.status).toBe(400);
  });

  it('不存在 404；跨 org 403；缺 scope 403', async () => {
    const missing = makeController({ agent: null });
    expect(
      (
        await missing.controller.handleHttp(
          req({ method: 'PATCH', path: '/v1/agents/agt_missing', body: JSON.stringify({ status: 'suspended' }) }),
        )
      ).status,
    ).toBe(404);
    const cross = makeController({ agent: agent({ orgId: 'org-b' }) });
    expect(
      (
        await cross.controller.handleHttp(
          req({ method: 'PATCH', path: '/v1/agents/agt_01J9', body: JSON.stringify({ status: 'suspended' }) }),
        )
      ).status,
    ).toBe(403);
    const readOnly = makeController({ scopes: ['agent:read'] });
    expect(
      (
        await readOnly.controller.handleHttp(
          req({ method: 'PATCH', path: '/v1/agents/agt_01J9', body: JSON.stringify({ status: 'suspended' }) }),
        )
      ).status,
    ).toBe(403);
  });
});

describe('AgentController · DELETE /v1/agents/:id（B32-I10a 软删除）', () => {
  it('active → retired 200，仓储置退役', async () => {
    const { controller, calls } = makeController({ agent: agent({ status: 'active' }) });
    const res = await controller.handleHttp(req({ method: 'DELETE', path: '/v1/agents/agt_01J9' }));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).status).toBe('retired');
    expect(calls).toContain('setStatus:agt_01J9:retired');
  });

  it('已退役再 DELETE 409（终态，不做幂等 200）', async () => {
    const retired = makeController({ agent: agent({ status: 'retired' }) });
    const res = await retired.controller.handleHttp(req({ method: 'DELETE', path: '/v1/agents/agt_01J9' }));
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).error.code).toBe('AGENT_STATUS_TRANSITION_INVALID');
  });

  it('不存在 404；跨 org 403', async () => {
    const missing = makeController({ agent: null });
    expect(
      (await missing.controller.handleHttp(req({ method: 'DELETE', path: '/v1/agents/agt_missing' }))).status,
    ).toBe(404);
    const cross = makeController({ agent: agent({ orgId: 'org-b' }) });
    expect(
      (await cross.controller.handleHttp(req({ method: 'DELETE', path: '/v1/agents/agt_01J9' }))).status,
    ).toBe(403);
  });
});

describe('createAgentNodeHandler（真 HTTP 一把）', () => {
  it('POST 建 → GET 列表', async () => {
    const { controller } = makeController({ agents: [agent()] });
    const server = createServer(createAgentNodeHandler(controller));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${String(port)}`;
    try {
      const created = await fetch(`${base}/v1/agents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ name: '晨会管家', orgId: ORG }),
      });
      expect(created.status).toBe(201);
      const list = await fetch(`${base}/v1/agents?orgId=${ORG}`, { headers: { authorization: `Bearer ${TOKEN}` } });
      expect(list.status).toBe(200);
      expect(((await list.json()) as { items: unknown[] }).items).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('I16fix · scope 词表闸门（词表铁律）', () => {
  it('基础 8 词逐字保留，B32-I09 增补 session:rw/plugin:rw/mcp:rw', () => {
    expect([...AGENT_SCOPE_VOCABULARY]).toEqual([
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
  });

  it('/v1/agents 只认 agent:rw，且落在词表内', () => {
    expect(AGENT_SCOPE).toBe('agent:rw');
    expect([...AGENT_SCOPE_VOCABULARY]).toContain(AGENT_SCOPE);
    expect(() => assertAgentScopeInVocabulary()).not.toThrow();
  });

  it('B32-I09 三新词在词表内；未登记词仍被闸门拒', () => {
    for (const word of ['session:rw', 'plugin:rw', 'mcp:rw']) {
      expect(AGENT_SCOPE_VOCABULARY).toContain(word);
    }
    expect(AGENT_SCOPE_VOCABULARY).not.toContain('agent:read');
    expect(AGENT_SCOPE_VOCABULARY).not.toContain('agent:write');
  });

  it('只带词表外的 agent:read / agent:write → 403（第 9、第 10 个词不再生效）', async () => {
    for (const scopes of [['agent:read'], ['agent:write'], ['agent:read', 'agent:write']]) {
      const { controller } = makeController({ scopes });
      const listed = await controller.handleHttp(req({ method: 'GET', path: `/v1/agents?orgId=${ORG}` }));
      expect(listed.status).toBe(403);
      expect(JSON.parse(listed.body).error.code).toBe('TOKEN_SCOPE_MISMATCH');
      const created = await controller.handleHttp(req({ method: 'POST', body: JSON.stringify({ name: 'x' }) }));
      expect(created.status).toBe(403);
    }
  });

  it('agent:rw 同时覆盖建与查；通配 * 也覆盖', async () => {
    const rw = makeController();
    expect((await rw.controller.handleHttp(req({ method: 'GET', path: `/v1/agents?orgId=${ORG}` }))).status).toBe(200);
    expect((await rw.controller.handleHttp(req({ method: 'POST', body: JSON.stringify({ name: 'x' }) }))).status).toBe(201);
    const star = makeController({ scopes: ['*'] });
    expect((await star.controller.handleHttp(req({ method: 'GET', path: `/v1/agents?orgId=${ORG}` }))).status).toBe(200);
  });
});