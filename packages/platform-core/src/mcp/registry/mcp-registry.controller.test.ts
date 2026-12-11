/**
 * B32-I13 单测：MCP 连接登记 + 测试连接（设计 v2.5 §3.6 MCP 连接行）。
 *
 * 覆盖台账四条口径：
 *   ① stdio / streamable-http 两种传输均可登记；
 *   ② 明文密钥拒绝（`MCP_SECRET_INLINE_REJECTED`），引用形状非法 `MCP_SECRET_REF_INVALID`，
 *      与运行期引用缺失 `MCP_SECRET_REF_MISSING` 区分；
 *   ③ test 成功回工具列表；超时 / 连接失败 / 协议错误 / 引用缺失各有明确错误码；
 *   ④ 响应脱敏：token、Authorization、私钥键打码，序列化响应不含明文（断言）。
 */

import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  McpRegistryController,
  matchMcpRegistryRoute,
  staticMcpTokenAuth,
  readMcpRegistryBody,
  type McpConnectionTester,
  type McpRegistryControllerOptions,
  type McpRegistryHttpRequest,
  type McpSubject,
  type McpTestSuccess,
} from './mcp-registry.controller.js';
import {
  InMemoryMcpRegistryRepository,
  type McpRegistryRepository,
} from './mcp-registry.repository.js';
import {
  McpSecretRefMissingError,
  McpTestConnectError,
  McpTestProtocolError,
  McpTestTimeoutError,
} from './mcp-registry.controller.js';

const TOKEN = 'v1-mcp-token';
const ORG = 'org-a';

function subject(over: Partial<McpSubject> = {}): McpSubject {
  return { uid: 'u-1234', orgId: ORG, scopes: ['mcp:rw'], typ: 'user', ...over };
}

function makeController(
  options: {
    repository?: McpRegistryRepository;
    tester?: McpConnectionTester;
    scopes?: string[];
  } = {},
) {
  const repo = options.repository ?? new InMemoryMcpRegistryRepository();
  const tester =
    options.tester ??
    ({
      async test(): Promise<McpTestSuccess> {
        return { ok: true, tools: [] };
      },
    } satisfies McpConnectionTester);
  const deps: McpRegistryControllerOptions = {
    auth: staticMcpTokenAuth({ token: TOKEN, subject: subject({ scopes: options.scopes ?? ['mcp:rw'] }) }),
    repository: repo,
    tester,
  };
  return { controller: new McpRegistryController(deps), repo };
}

function req(over: Partial<McpRegistryHttpRequest> = {}): McpRegistryHttpRequest {
  return { method: 'GET', path: '/v1/mcp/servers', headers: { authorization: `Bearer ${TOKEN}` }, ...over };
}

async function createStdio(repo: McpRegistryRepository, body: Record<string, unknown>) {
  const { controller } = makeController({ repository: repo });
  const res = await controller.handleHttp(
    req({ method: 'POST', path: '/v1/mcp/servers', body: JSON.stringify(body) }),
  );
  return res;
}

describe('matchMcpRegistryRoute', () => {
  it('认 collection / item / test 三种形状', () => {
    expect(matchMcpRegistryRoute('/v1/mcp/servers')).toEqual({ kind: 'collection' });
    expect(matchMcpRegistryRoute('/v1/mcp/servers/mcp_01J9')).toEqual({ kind: 'item', serverId: 'mcp_01J9' });
    expect(matchMcpRegistryRoute('/v1/mcp/servers/mcp_01J9/test')).toEqual({
      kind: 'test',
      serverId: 'mcp_01J9',
    });
  });

  it('多级段 / 兄弟路径返回 null', () => {
    expect(matchMcpRegistryRoute('/v1/mcp/servers/a/b')).toBeNull();
    expect(matchMcpRegistryRoute('/v1/mcp')).toBeNull();
  });
});

describe('登记 · 两种传输', () => {
  it('201：stdio 传输登记成功，回账本位视图', async () => {
    const { controller, repo } = makeController();
    const res = await controller.handleHttp(
      req({
        method: 'POST',
        path: '/v1/mcp/servers',
        body: JSON.stringify({
          name: '本地文件',
          transport: 'stdio',
          stdio: { command: 'npx', args: ['-y', 'mcp-files'], env: { FOO_BAR: '1' } },
        }),
      }),
    );
    expect(res.status).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.serverId).toMatch(/^mcp_/);
    expect(body.transport).toBe('stdio');
    expect(body.stdio.command).toBe('npx');
    expect(body.stdio.args).toEqual(['-y', 'mcp-files']);
    expect(body.http).toBeUndefined();
    const stored = await repo.get(body.serverId);
    expect(stored?.transport).toBe('stdio');
  });

  it('201：streamable-http 传输登记成功', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(
      req({
        method: 'POST',
        path: '/v1/mcp/servers',
        body: JSON.stringify({
          name: '远程目录',
          transport: 'streamable-http',
          http: { url: 'https://mcp.example.com/mcp', headers: { Accept: 'application/json' } },
        }),
      }),
    );
    expect(res.status).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.transport).toBe('streamable-http');
    expect(body.http.url).toBe('https://mcp.example.com/mcp');
  });

  it('非定稿传输（自创第三种）→ 400 INVALID_ARGUMENT', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(
      req({
        method: 'POST',
        path: '/v1/mcp/servers',
        body: JSON.stringify({ name: 'x', transport: 'websocket' }),
      }),
    );
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.code).toBe('INVALID_ARGUMENT');
  });
});

describe('登记 · 密钥口径', () => {
  it('内联明文 token / apiKey / authorization 一律 400 MCP_SECRET_INLINE_REJECTED', async () => {
    const { controller, repo } = makeController();
    const cases: Array<[string, Record<string, unknown>]> = [
      ['顶层 token', { name: 'x', transport: 'stdio', stdio: { command: 'c' }, token: 'ghp_plaintext' }],
      ['顶层 apiKey', { name: 'x', transport: 'stdio', stdio: { command: 'c' }, apiKey: 'ak_plaintext' }],
      ['http Authorization 头', {
        name: 'x',
        transport: 'streamable-http',
        http: { url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer sk-plaintext' } },
      }],
      ['env 里的 DB_PASSWORD', {
        name: 'x',
        transport: 'stdio',
        stdio: { command: 'c', env: { DB_PASSWORD: 'pw-plaintext' } },
      }],
    ];
    for (const [label, body] of cases) {
      const res = await controller.handleHttp(
        req({ method: 'POST', path: '/v1/mcp/servers', body: JSON.stringify(body) }),
      );
      expect(res.status, label).toBe(400);
      expect(JSON.parse(res.body).error.code, label).toBe('MCP_SECRET_INLINE_REJECTED');
    }
    expect((await repo.list())).toHaveLength(0);
  });

  it('secretRef 形状非法 → 400 MCP_SECRET_REF_INVALID（与明文被拒区分）', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(
      req({
        method: 'POST',
        path: '/v1/mcp/servers',
        body: JSON.stringify({
          name: 'x',
          transport: 'stdio',
          stdio: { command: 'c' },
          secretRef: { provider: 'bearer', name: '' },
        }),
      }),
    );
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.code).toBe('MCP_SECRET_REF_INVALID');
  });

  it('合法 secretRef 通过登记，视图只回引用不回明文', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(
      req({
        method: 'POST',
        path: '/v1/mcp/servers',
        body: JSON.stringify({
          name: '带引用',
          transport: 'stdio',
          stdio: { command: 'c' },
          secretRef: { provider: 'env', name: 'MCP_UPSTREAM_TOKEN' },
        }),
      }),
    );
    expect(res.status).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.secretRef).toEqual({ provider: 'env', name: 'MCP_UPSTREAM_TOKEN' });
  });
});

describe('视图 · 脱敏断言', () => {
  it('列表与详情：密钥键值打码，序列化响应不含明文', async () => {
    const repo = new InMemoryMcpRegistryRepository();
    const { controller } = makeController({ repository: repo });
    // 仓储直连种子（绕过控制器写入校验）：模拟存量数据里残留的密钥键，视图层必须打码。
    const seeded = await repo.create({
      name: '混合键',
      transport: 'streamable-http',
      http: {
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer sk-secret-xyz', Accept: 'application/json' },
      },
    });
    const serverId = seeded.serverId;

    const detail = await controller.handleHttp(req({ method: 'GET', path: `/v1/mcp/servers/${serverId}` }));
    expect(detail.status).toBe(200);
    expect(detail.body).not.toContain('sk-secret-xyz');
    const detailBody = JSON.parse(detail.body);
    expect(detailBody.http.headers.Authorization).toBe('***');
    expect(detailBody.http.headers.Accept).toBe('application/json');

    const list = await controller.handleHttp(req({ method: 'GET', path: '/v1/mcp/servers' }));
    expect(list.status).toBe(200);
    expect(list.body).not.toContain('sk-secret-xyz');
  });

  it('stdio.env 中的密钥键打码，普通键原样回显', async () => {
    const repo = new InMemoryMcpRegistryRepository();
    const { controller } = makeController({ repository: repo });
    const seeded = await repo.create({
      name: 'env 混合',
      transport: 'stdio',
      stdio: { command: 'c', args: [], env: { DB_TOKEN: 'tok-plain', PLAIN_FLAG: 'on' } },
    });
    const res = await controller.handleHttp(req({ method: 'GET', path: `/v1/mcp/servers/${seeded.serverId}` }));
    expect(res.body).not.toContain('tok-plain');
    const body = JSON.parse(res.body);
    expect(body.stdio.env.DB_TOKEN).toBe('***');
    expect(body.stdio.env.PLAIN_FLAG).toBe('on');
  });
});

describe('登记 · 生命周期', () => {
  it('PATCH 改名 / 置 disabled 200；DELETE 后列表为空', async () => {
    const repo = new InMemoryMcpRegistryRepository();
    const { controller } = makeController({ repository: repo });
    const created = await createStdio(repo, { name: '待改', transport: 'stdio', stdio: { command: 'c' } });
    const serverId = JSON.parse(created.body).serverId;

    const patched = await controller.handleHttp(
      req({ method: 'PATCH', path: `/v1/mcp/servers/${serverId}`, body: JSON.stringify({ name: '已改', status: 'disabled' }) }),
    );
    expect(patched.status).toBe(200);
    expect(JSON.parse(patched.body).name).toBe('已改');
    expect(JSON.parse(patched.body).status).toBe('disabled');

    const removed = await controller.handleHttp(req({ method: 'DELETE', path: `/v1/mcp/servers/${serverId}` }));
    expect(removed.status).toBe(200);
    const list = await controller.handleHttp(req({ method: 'GET', path: '/v1/mcp/servers' }));
    expect(JSON.parse(list.body).items).toHaveLength(0);
  });

  it('不存在 → 404 MCP_SERVER_NOT_FOUND', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(req({ method: 'GET', path: '/v1/mcp/servers/mcp_missing' }));
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body).error.code).toBe('MCP_SERVER_NOT_FOUND');
  });

  it('scope 不足 → 403 TOKEN_SCOPE_MISMATCH', async () => {
    const { controller } = makeController({ scopes: ['preset:rw'] });
    const res = await controller.handleHttp(req({ method: 'GET', path: '/v1/mcp/servers' }));
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('TOKEN_SCOPE_MISMATCH');
  });
});

describe('test · 连接测试', () => {
  async function seedServer(repo: McpRegistryRepository): Promise<string> {
    const res = await createStdio(repo, { name: '被测', transport: 'stdio', stdio: { command: 'c' } });
    return JSON.parse(res.body).serverId;
  }

  it('200：initialize + tools/list 成功，回工具列表', async () => {
    const repo = new InMemoryMcpRegistryRepository();
    const tester: McpConnectionTester = {
      async test() {
        return {
          ok: true,
          tools: [{ name: 'read_file', description: '读文件' }, { name: 'write_file' }],
          serverInfo: { name: 'files', version: '1.0.0' },
        };
      },
    };
    const { controller } = makeController({ repository: repo, tester });
    const serverId = await seedServer(repo);
    const res = await controller.handleHttp(req({ method: 'POST', path: `/v1/mcp/servers/${serverId}/test` }));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.ok).toBe(true);
    expect(body.tools).toEqual([
      { name: 'read_file', description: '读文件' },
      { name: 'write_file' },
    ]);
    expect(body.serverInfo.version).toBe('1.0.0');
  });

  it('超时 → 504 MCP_TEST_TIMEOUT', async () => {
    const repo = new InMemoryMcpRegistryRepository();
    const tester: McpConnectionTester = {
      async test() {
        throw new McpTestTimeoutError('10s 内未完成 initialize');
      },
    };
    const { controller } = makeController({ repository: repo, tester });
    const serverId = await seedServer(repo);
    const res = await controller.handleHttp(req({ method: 'POST', path: `/v1/mcp/servers/${serverId}/test` }));
    expect(res.status).toBe(504);
    expect(JSON.parse(res.body).error.code).toBe('MCP_TEST_TIMEOUT');
  });

  it('连接失败 → 502 MCP_TEST_CONNECT_FAILED', async () => {
    const repo = new InMemoryMcpRegistryRepository();
    const tester: McpConnectionTester = {
      async test() {
        throw new McpTestConnectError('拒绝连接');
      },
    };
    const { controller } = makeController({ repository: repo, tester });
    const serverId = await seedServer(repo);
    const res = await controller.handleHttp(req({ method: 'POST', path: `/v1/mcp/servers/${serverId}/test` }));
    expect(res.status).toBe(502);
    expect(JSON.parse(res.body).error.code).toBe('MCP_TEST_CONNECT_FAILED');
  });

  it('协议错误 → 502 MCP_TEST_PROTOCOL_ERROR', async () => {
    const repo = new InMemoryMcpRegistryRepository();
    const tester: McpConnectionTester = {
      async test() {
        throw new McpTestProtocolError('tools/list 响应不符合 MCP 协议');
      },
    };
    const { controller } = makeController({ repository: repo, tester });
    const serverId = await seedServer(repo);
    const res = await controller.handleHttp(req({ method: 'POST', path: `/v1/mcp/servers/${serverId}/test` }));
    expect(res.status).toBe(502);
    expect(JSON.parse(res.body).error.code).toBe('MCP_TEST_PROTOCOL_ERROR');
  });

  it('引用缺失 → 400 MCP_SECRET_REF_MISSING（与连接失败区分）', async () => {
    const repo = new InMemoryMcpRegistryRepository();
    const tester: McpConnectionTester = {
      async test() {
        throw new McpSecretRefMissingError('环境变量 MCP_UPSTREAM_TOKEN 不存在');
      },
    };
    const { controller } = makeController({ repository: repo, tester });
    const serverId = await seedServer(repo);
    const res = await controller.handleHttp(req({ method: 'POST', path: `/v1/mcp/servers/${serverId}/test` }));
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.code).toBe('MCP_SECRET_REF_MISSING');
  });

  it('test 不存在的连接 → 404 MCP_SERVER_NOT_FOUND', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(req({ method: 'POST', path: '/v1/mcp/servers/mcp_missing/test' }));
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body).error.code).toBe('MCP_SERVER_NOT_FOUND');
  });
});

/* ───────────────────────────── B33-I03 · body 读取优先级 ───────────────────────────── */

function fakeMcpReq(init: { body?: unknown; chunks?: string[] }): IncomingMessage {
  const req: Record<string | symbol, unknown> = {};
  if ('body' in init) req.body = init.body;
  req[Symbol.asyncIterator] = async function* iterate() {
    for (const chunk of init.chunks ?? []) yield Buffer.from(chunk, 'utf8');
  };
  return req as unknown as IncomingMessage;
}

describe('B33-I03 · readMcpRegistryBody：已解析过就直接用，没解析才读流', () => {
  it('express.json 已解析成对象 → 重新序列化，不再读空流（流是空的）', async () => {
    const text = await readMcpRegistryBody(fakeMcpReq({ body: { name: 'e2e-mcp' } }), 1024);
    expect(JSON.parse(text as string)).toEqual({ name: 'e2e-mcp' });
  });

  it('已解析成字符串（text/plain）→ 原样回，不二次 JSON 编码', async () => {
    expect(await readMcpRegistryBody(fakeMcpReq({ body: 'a=1' }), 1024)).toBe('a=1');
  });

  it('未解析（无 body）→ 读流拼起来', async () => {
    const text = await readMcpRegistryBody(fakeMcpReq({ chunks: ['{"name":', '"x"}'] }), 1024);
    expect(text).toBe('{"name":"x"}');
  });

  it('已解析但序列化后超限 → null（调用方回 400）', async () => {
    const body = { blob: 'y'.repeat(1025) };
    expect(await readMcpRegistryBody(fakeMcpReq({ body }), 1024)).toBeNull();
  });
});
