import { describe, expect, it } from 'vitest';
import type { OrgToolContext } from './tools/org-tools.js';
import type { TaskToolContext } from './tools/task-tools.js';
import {
  MCP_ENDPOINT_PATH,
  MCP_PROTOCOL_VERSION,
  McpController,
  RPC_INVALID_PARAMS,
  RPC_METHOD_NOT_FOUND,
  RPC_PARSE_ERROR,
  createMcpNodeHandler,
  resolveCallContext,
  staticServiceTokenAuth,
} from './mcp.controller.js';

const TOKEN = 'svc-token-abc123';

interface Recorded {
  taskCalls: Array<{ name: string; args: unknown; ctx: TaskToolContext }>;
  orgCalls: Array<{ name: string; args: unknown; ctx: OrgToolContext }>;
  errors: string[];
}

function controllerOf(over: { throwOnTask?: boolean } = {}) {
  const recorded: Recorded = { taskCalls: [], orgCalls: [], errors: [] };
  const taskTools = {
    definitions: () => [
      { name: 'task.create', description: 'create', inputSchema: { type: 'object' } },
      { name: 'task.update', description: 'update', inputSchema: { type: 'object' } },
      { name: 'task.get', description: 'get', inputSchema: { type: 'object' } },
    ],
    async call(name: string, args: Record<string, unknown> | undefined, ctx: TaskToolContext) {
      recorded.taskCalls.push({ name, args, ctx });
      if (over.throwOnTask === true) throw new Error('仓储连接断了');
      return { content: [{ type: 'text' as const, text: `${name} ok` }], structuredContent: { ok: true, name } };
    },
  };
  const orgTools = {
    definitions: () => [
      { name: 'schedule.create', description: 'schedule', inputSchema: { type: 'object' } },
      { name: 'org.members', description: 'members', inputSchema: { type: 'object' } },
    ],
    async call(name: string, args: Record<string, unknown> | undefined, ctx: OrgToolContext) {
      recorded.orgCalls.push({ name, args, ctx });
      // 与 I39 一致：未知工具回 bad-arguments
      if (!['schedule.create', 'org.members'].includes(name)) {
        return { isError: true, content: [{ type: 'text' as const, text: `bad-arguments: 未知工具 ${name}` }] };
      }
      return { content: [{ type: 'text' as const, text: `${name} ok` }], structuredContent: { ok: true, name } };
    },
  };
  const controller = new McpController({
    auth: staticServiceTokenAuth(TOKEN),
    taskTools,
    orgTools,
    serverInfo: { name: 'dsh-butler-test', version: '9.9.9' },
    maxBodyBytes: 2_048,
    onError: (error) => recorded.errors.push(error.message),
  });
  return { controller, recorded };
}

const CTX_HEADERS = {
  'x-dsh-org-id': 'org-a',
  'x-dsh-trigger-event': 'evt-1',
  'x-dsh-principal': 'butler:org-a',
  'x-dsh-session-id': 'ses-1',
  'x-dsh-agent-id': 'agt_1',
};

function rpc(body: unknown): string {
  return JSON.stringify(body);
}

function call(controller: McpController, body: string, extraHeaders: Record<string, string | undefined> = {}) {
  return controller.handleHttp({
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, ...extraHeaders },
    body,
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseBody<T = any>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

describe('B29-I40 /mcp：streamable-http + 服务令牌', () => {
  it('路径常量：/mcp（I44 回连与 I46 装配共用）', () => {
    expect(MCP_ENDPOINT_PATH).toBe('/mcp');
  });

  it('未配置服务令牌 → 401 MCP_TOKEN_MISCONFIGURED（fail-closed，不是免鉴权）', async () => {
    const controller = new McpController({
      auth: staticServiceTokenAuth(''),
      taskTools: { definitions: () => [], call: async () => ({ content: [] }) },
      orgTools: { definitions: () => [], call: async () => ({ content: [] }) },
    });
    const response = await controller.handleHttp({ method: 'POST', headers: {}, body: '{}' });
    expect(response.status).toBe(401);
    expect(parseBody(response).error.code).toBe('MCP_TOKEN_MISCONFIGURED');
  });

  it('缺令牌 / 错令牌 / 长度不同 → 401 UNAUTHORIZED', async () => {
    const { controller } = controllerOf();
    const missing = await controller.handleHttp({ method: 'POST', headers: {}, body: '{}' });
    expect(missing.status).toBe(401);
    expect(parseBody(missing).error.code).toBe('UNAUTHORIZED');

    const wrong = await call(controller, '{}', { authorization: 'Bearer nope' });
    expect(wrong.status).toBe(401);

    const short = await call(controller, '{}', { authorization: 'Bearer ' + TOKEN.slice(0, 5) });
    expect(short.status).toBe(401);

    // 含空白一律拒（不靠 trim 蒙过去）
    const spaced = await call(controller, '{}', { authorization: `Bearer ${TOKEN.slice(0, 5)} ${TOKEN.slice(5)}` });
    expect(spaced.status).toBe(401);
  });

  it('X-Dsh-Service-Token 头同样可用（Authorization 缺省时）', async () => {
    const { controller } = controllerOf();
    const response = await controller.handleHttp({
      method: 'POST',
      headers: { 'x-dsh-service-token': TOKEN },
      body: rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(response.status).toBe(200);
    expect(parseBody(response).result).toEqual({});
  });

  it('initialize：协商版本、下发 capability 与 serverInfo、带出 mcp-session-id', async () => {
    const { controller } = controllerOf();
    const response = await call(
      controller,
      rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: MCP_PROTOCOL_VERSION } }),
    );
    expect(response.status).toBe(200);
    const body = parseBody(response);
    expect(body.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(body.result.capabilities.tools).toEqual({ listChanged: false });
    expect(body.result.serverInfo).toEqual({ name: 'dsh-butler-test', version: '9.9.9' });
    expect(response.headers['mcp-session-id']).toMatch(/^mcp-[0-9a-f]{16}$/);
  });

  it('initialize 收到不支持的版本：降回本端点版本，并回带 _requested', async () => {
    const { controller } = controllerOf();
    const body = parseBody(
      await call(controller, rpc({ jsonrpc: '2.0', id: 7, method: 'initialize', params: { protocolVersion: '2000-01-01' } })),
    );
    expect(body.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(body.result._requested).toBe('2000-01-01');
  });

  it('客户端自带 mcp-session-id：原样带回，不重发新号', async () => {
    const { controller } = controllerOf();
    const response = await call(controller, rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }), {
      'mcp-session-id': 'mcp-fixed',
    });
    expect(response.headers['mcp-session-id']).toBe('mcp-fixed');
  });

  it('非 POST → 405 + Allow: POST', async () => {
    const { controller } = controllerOf();
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const response = await controller.handleHttp({ method, headers: { authorization: `Bearer ${TOKEN}` }, body: '' });
      expect(response.status).toBe(405);
      expect(response.headers.allow).toBe('POST');
    }
  });

  it('坏 JSON → 400 -32700；空 body → 400 -32600', async () => {
    const { controller } = controllerOf();
    const bad = await call(controller, '{not json');
    expect(bad.status).toBe(400);
    expect(parseBody(bad).error.code).toBe(RPC_PARSE_ERROR);

    const empty = await call(controller, '   ');
    expect(empty.status).toBe(400);
  });

  it('body 超上限 → 413（不解析、不落库）', async () => {
    const { controller } = controllerOf();
    const huge = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(3_000) } });
    const response = await call(controller, huge);
    expect(response.status).toBe(413);
  });

  it('Accept 不含 json → 406', async () => {
    const { controller } = controllerOf();
    const response = await call(controller, rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }), { accept: 'text/plain' });
    expect(response.status).toBe(406);
  });

  it('notifications/initialized → 202 且无 body（不发回包）', async () => {
    const { controller } = controllerOf();
    const response = await call(controller, rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    expect(response.status).toBe(202);
    expect(response.body).toBe('');
  });

  it('tools/list：三条 task + 两条 org，顺序稳定', async () => {
    const { controller } = controllerOf();
    const body = parseBody(await call(controller, rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })));
    expect(body.result.tools.map((t: { name: string }) => t.name)).toEqual([
      'task.create',
      'task.update',
      'task.get',
      'schedule.create',
      'org.members',
    ]);
  });

  it('tools/call 缺平台注入上下文 → -32602，并列出缺的每个头', async () => {
    const { controller, recorded } = controllerOf();
    const body = parseBody(
      await call(controller, rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'task.get', arguments: {} } })),
    );
    expect(body.error.code).toBe(RPC_INVALID_PARAMS);
    expect(body.error.data.missing).toEqual(['x-dsh-org-id', 'x-dsh-trigger-event', 'x-dsh-principal']);
    expect(recorded.taskCalls).toEqual([]);
  });

  it('tools/call → task 工具：ctx 取自请求头（含 session/agent），模型参数原样透传', async () => {
    const { controller, recorded } = controllerOf();
    const args = { title: '交周报', assigneeType: 'human', assigneeId: 'u-1' };
    const body = parseBody(
      await call(
        controller,
        rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'task.create', arguments: args } }),
        CTX_HEADERS,
      ),
    );
    expect(body.result.structuredContent).toEqual({ ok: true, name: 'task.create' });
    expect(recorded.taskCalls).toHaveLength(1);
    expect(recorded.taskCalls[0]).toMatchObject({ name: 'task.create', args });
    expect(recorded.taskCalls[0].ctx).toMatchObject({
      orgId: 'org-a',
      triggerEventId: 'evt-1',
      principalId: 'butler:org-a',
      sessionId: 'ses-1',
      agentId: 'agt_1',
    });
    // 组织不在参数里：模型写不出来也改不了
    expect(Object.keys(recorded.taskCalls[0].args as Record<string, unknown>)).not.toContain('orgId');
  });

  it('tools/call → org 工具；未知工具名落到 org 侧并回 isError（不抛）', async () => {
    const { controller, recorded } = controllerOf();
    const ok = parseBody(
      await call(controller, rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'org.members', arguments: {} } }), CTX_HEADERS),
    );
    expect(ok.result.structuredContent).toEqual({ ok: true, name: 'org.members' });

    const unknown = parseBody(
      await call(controller, rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope.x', arguments: {} } }), CTX_HEADERS),
    );
    expect(unknown.result.isError).toBe(true);
    expect(recorded.orgCalls.map((c) => c.name)).toEqual(['org.members', 'nope.x']);
  });

  it('工具内部抛异常 → -32603，且连接仍可用（下一条 ping 正常）', async () => {
    const { controller, recorded } = controllerOf({ throwOnTask: true });
    const failed = parseBody(
      await call(controller, rpc({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'task.get', arguments: { taskId: 'tsk_1' } } }), CTX_HEADERS),
    );
    expect(failed.error.code).toBe(-32603);
    expect(recorded.errors.some((m) => m.includes('仓储连接断了'))).toBe(true);

    const alive = await call(controller, rpc({ jsonrpc: '2.0', id: 9, method: 'ping' }));
    expect(alive.status).toBe(200);
    expect(parseBody(alive).id).toBe(9);
  });

  it('未知方法 → -32601', async () => {
    const { controller } = controllerOf();
    const body = parseBody(await call(controller, rpc({ jsonrpc: '2.0', id: 10, method: 'resources/list' })));
    expect(body.error.code).toBe(RPC_METHOD_NOT_FOUND);
  });

  it('批量：一条通知 + 一条请求 → 只回请求那一条', async () => {
    const { controller } = controllerOf();
    const response = await call(
      controller,
      rpc([
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 11, method: 'ping' },
      ]),
    );
    expect(response.status).toBe(200);
    const body = parseBody(response);
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(1);
    expect(body[0].id).toBe(11);
  });

  it('批量全是通知 → 202 无 body', async () => {
    const { controller } = controllerOf();
    const response = await call(controller, rpc([{ jsonrpc: '2.0', method: 'notifications/initialized' }]));
    expect(response.status).toBe(202);
    expect(response.body).toBe('');
  });

  it('非法 JSON-RPC（无 method 且带 id）→ -32600', async () => {
    const { controller } = controllerOf();
    const body = parseBody(await call(controller, rpc({ jsonrpc: '2.0', id: 12 })));
    expect(body.error.code).toBe(-32600);
  });

  it('resolveCallContext：session 回落到 mcp-session-id；空串头按缺失处理', () => {
    const ok = resolveCallContext(CTX_HEADERS, 'mcp-x');
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.context.sessionId).toBe('ses-1');

    const fallback = resolveCallContext(
      { 'x-dsh-org-id': 'org-a', 'x-dsh-trigger-event': 'evt-1', 'x-dsh-principal': 'butler:org-a' },
      'mcp-y',
    );
    expect(fallback.ok && fallback.context.sessionId).toBe('mcp-y');

    const bad = resolveCallContext({ 'x-dsh-org-id': '  ', 'x-dsh-trigger-event': '', 'x-dsh-principal': 'p' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.missing).toEqual(['x-dsh-org-id', 'x-dsh-trigger-event']);
  });

  it('createMcpNodeHandler 是个函数（薄壳存在性；真 HTTP 走真机冒烟）', () => {
    const { controller } = controllerOf();
    expect(typeof createMcpNodeHandler(controller)).toBe('function');
  });

  it('上下文里的 org 不参与工具分发（同一工具换 org 头仍是同一工具）', async () => {
    const { controller, recorded } = controllerOf();
    await call(
      controller,
      rpc({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'task.get', arguments: { taskId: 't' } } }),
      { ...CTX_HEADERS, 'x-dsh-org-id': 'org-b' },
    );
    expect(recorded.taskCalls[0].ctx.orgId).toBe('org-b');
    expect(recorded.orgCalls).toEqual([]);
  });
});
