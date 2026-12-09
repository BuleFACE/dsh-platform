/**
 * B33-I03 · HTTP 层回归测试：两处写面缺陷的真实链路复现与复验。
 *
 * 与 `rest-lifecycle.e2e.test.ts`（直接喂 `handleHttp`、绕过 HTTP 层）不同，本条起**真实
 * Nest app（Express 适配器）**，再用 `fetch` 发真实 HTTP 请求，覆盖：
 *
 *   D1-1 `POST /v1/plugins`：
 *     - 合法 JSON body → 2xx 带登记结果；
 *     - 空体 → 400 `INVALID_ARGUMENT`；
 *     - 字段非法 → 400 `INVALID_ARGUMENT`；
 *     - 缺令牌 → 401 `UNAUTHORIZED`（fail-closed，不放宽）。
 *
 *   D1-2 `POST /v1/mcp/servers`：
 *     - 合法 stdio + secretRef body → 201；
 *     - `GET /v1/mcp/servers` → 200；
 *     - 未配置服务令牌时 → 确定的非 404 JSON 错误码（401 `UNAUTHORIZED`，fail-closed）。
 *
 * 口径：不连 PG / NATS / 真机引擎；仓储为内存实现；令牌经环境变量注入。
 */

import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { Module } from '@nestjs/common';
import { NestFactory, type INestApplication } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PluginModule } from '../../src/plugin/plugin.module.js';
import { McpRegistryModule } from '../../src/mcp/registry/mcp-registry.module.js';

const PLUGIN_TOKEN = 'e2e-write-plugin-token';
const MCP_TOKEN = 'e2e-write-mcp-token';
const FALLBACK_TOKEN_ENVS = ['DSH_PLUGIN_SERVICE_TOKEN', 'DSH_MCP_SERVICE_TOKEN', 'DSH__ARCHIVE__INTERNALTOKEN', 'DSH_INTERNAL_TOKEN'];

@Module({ imports: [PluginModule, McpRegistryModule] })
class TokenConfiguredModule {}

@Module({ imports: [PluginModule, McpRegistryModule] })
class TokenUnconfiguredModule {}

interface HttpResponse {
  status: number;
  contentType: string;
  text: string;
  json: unknown;
}

async function request(
  app: INestApplication,
  method: string,
  path: string,
  options: { body?: unknown; token?: string } = {},
): Promise<HttpResponse> {
  const server = app.getHttpServer();
  const address = server.address() as AddressInfo | null;
  const port = address === null ? 0 : address.port;
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';

  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    body:
      options.body === undefined ? undefined : typeof options.body === 'string' ? options.body : JSON.stringify(options.body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text === '' ? null : (JSON.parse(text) as unknown);
  } catch {
    // 非 JSON 响应（如改前 Express 默认 404 HTML）：留原文给断言/回执
  }
  return { status: res.status, contentType: res.headers.get('content-type') ?? '', text, json };
}

function errorCode(response: HttpResponse): string | null {
  const body = response.json as { error?: { code?: string } } | null;
  return body?.error?.code ?? null;
}

const PLUGIN_VALID_BODY = {
  name: 'task-helper',
  package: '@dsh/task-helper',
  version: '1.0.0',
  checksum: `sha256:${'0'.repeat(64)}`,
};

const MCP_VALID_BODY = {
  name: 'e2e-mcp',
  transport: 'stdio',
  stdio: { command: 'dsh-mcp', args: [], env: {} },
  secretRef: { provider: 'env', name: 'E2E_MCP_TOKEN' },
};

function applyTokenEnv(configured: boolean): void {
  for (const name of FALLBACK_TOKEN_ENVS) {
    if (configured) {
      process.env[name] = name === 'DSH_PLUGIN_SERVICE_TOKEN' ? PLUGIN_TOKEN : MCP_TOKEN;
    } else {
      delete process.env[name];
    }
  }
}

describe('B33-I03 · 已配置服务令牌（fail-open 业务面）', () => {
  let app: INestApplication;

  beforeAll(async () => {
    applyTokenEnv(true);
    app = await NestFactory.create(TokenConfiguredModule, { logger: false });
    await app.listen(0);
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /v1/plugins → 200，回列表信封', async () => {
    const res = await request(app, 'GET', '/v1/plugins', { token: PLUGIN_TOKEN });
    expect(res.status).toBe(200);
    expect((res.json as { items: unknown[] }).items).toBeInstanceOf(Array);
  });

  it('POST /v1/plugins 合法体 → 201 带登记结果（D1-1 核心回归）', async () => {
    const res = await request(app, 'POST', '/v1/plugins', { body: PLUGIN_VALID_BODY, token: PLUGIN_TOKEN });
    expect(res.status).toBe(201);
    const json = res.json as { pluginId: string; name: string; package: string; version: string; checksum: string };
    expect(json.pluginId).not.toBe('');
    expect(json.name).toBe(PLUGIN_VALID_BODY.name);
    expect(json.package).toBe(PLUGIN_VALID_BODY.package);
    expect(json.version).toBe(PLUGIN_VALID_BODY.version);
    expect(json.checksum).toBe(PLUGIN_VALID_BODY.checksum);
  });

  it('POST /v1/plugins 空体 → 400 INVALID_ARGUMENT', async () => {
    const res = await request(app, 'POST', '/v1/plugins', { body: '', token: PLUGIN_TOKEN });
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe('INVALID_ARGUMENT');
  });

  it('POST /v1/plugins 字段非法（checksum 形状错）→ 400 INVALID_ARGUMENT', async () => {
    const res = await request(app, 'POST', '/v1/plugins', {
      body: { ...PLUGIN_VALID_BODY, checksum: 'sha256:zzz' },
      token: PLUGIN_TOKEN,
    });
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe('INVALID_ARGUMENT');
  });

  it('POST /v1/plugins 缺令牌 → 401 UNAUTHORIZED（fail-closed）', async () => {
    const res = await request(app, 'POST', '/v1/plugins', { body: PLUGIN_VALID_BODY });
    expect(res.status).toBe(401);
    expect(errorCode(res)).toBe('UNAUTHORIZED');
  });

  it('GET /v1/mcp/servers → 200，回列表信封', async () => {
    const res = await request(app, 'GET', '/v1/mcp/servers', { token: MCP_TOKEN });
    expect(res.status).toBe(200);
    expect((res.json as { items: unknown[] }).items).toBeInstanceOf(Array);
  });

  it('POST /v1/mcp/servers 合法 stdio + secretRef → 201（D1-2 核心回归）', async () => {
    const res = await request(app, 'POST', '/v1/mcp/servers', { body: MCP_VALID_BODY, token: MCP_TOKEN });
    expect(res.status).toBe(201);
    const json = res.json as { serverId: string; name: string; transport: string; secretRef: { provider: string; name: string } };
    expect(json.serverId).not.toBe('');
    expect(json.name).toBe(MCP_VALID_BODY.name);
    expect(json.transport).toBe('stdio');
    expect(json.secretRef.provider).toBe('env');
    expect(json.secretRef.name).toBe('E2E_MCP_TOKEN');
  });
});

describe('B33-I03 · 未配置服务令牌（fail-closed）', () => {
  let app: INestApplication;

  beforeAll(async () => {
    applyTokenEnv(false);
    app = await NestFactory.create(TokenUnconfiguredModule, { logger: false });
    await app.listen(0);
  });

  afterAll(async () => {
    await app.close();
  });

  it('POST /v1/mcp/servers 未配置令牌 → 401 JSON（非 Express 默认 404 HTML）', async () => {
    const res = await request(app, 'POST', '/v1/mcp/servers', { body: MCP_VALID_BODY });
    expect(res.status).not.toBe(404);
    expect(res.status).toBe(401);
    expect(res.contentType).toContain('application/json');
    expect(errorCode(res)).toBe('UNAUTHORIZED');
  });

  it('GET /v1/mcp/servers 未配置令牌 → 401 JSON', async () => {
    const res = await request(app, 'GET', '/v1/mcp/servers');
    expect(res.status).not.toBe(404);
    expect(res.status).toBe(401);
    expect(res.contentType).toContain('application/json');
    expect(errorCode(res)).toBe('UNAUTHORIZED');
  });

  it('POST /v1/plugins 未配置令牌 → 401 JSON', async () => {
    const res = await request(app, 'POST', '/v1/plugins', { body: PLUGIN_VALID_BODY });
    expect(res.status).not.toBe(404);
    expect(res.status).toBe(401);
    expect(res.contentType).toContain('application/json');
    expect(errorCode(res)).toBe('UNAUTHORIZED');
  });
});
