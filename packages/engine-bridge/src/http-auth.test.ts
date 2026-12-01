import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { BridgeConfig } from './types.js';
import { EngineRunner } from './runner.js';
import { createServer } from './http-server.js';

interface BridgeHandle {
  server: Server;
  base: string;
}

async function startBridge(overrides: Partial<BridgeConfig> = {}): Promise<BridgeHandle> {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-auth-'));
  const config: BridgeConfig = {
    port: 0,
    patchPath: null,
    dshCommand: ['dsh'],
    workspaceRoot,
    idleTimeoutMs: 1_000,
    maxBodyBytes: 1_048_576,
    ...overrides,
  };
  const runner = new EngineRunner(config);
  const server = createServer(runner, config);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listen 未拿到端口');
  return { server, base: `http://127.0.0.1:${address.port}` };
}

async function closeBridge(bridge: BridgeHandle): Promise<void> {
  await new Promise<void>((resolve) => bridge.server.close(() => resolve()));
}

function request(
  base: string,
  method: string,
  urlPath: string,
  token?: string,
  body?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers['x-internal-token'] = token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return fetch(`${base}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe('业务路由控制面鉴权', () => {
  let noAuth: BridgeHandle;
  let strict: BridgeHandle;

  beforeAll(async () => {
    noAuth = await startBridge({ allowInsecureLocal: true });
    strict = await startBridge({ internalToken: 'secret-token' });
  });

  afterAll(async () => {
    await closeBridge(noAuth);
    await closeBridge(strict);
  });

  it('healthz 不要求令牌；其余 /v1 业务路由统一要求', async () => {
    expect((await request(noAuth.base, 'GET', '/healthz')).status).toBe(200);
    expect((await request(strict.base, 'GET', '/healthz')).status).toBe(200);

    const cases: Array<[string, string, unknown?]> = [
      ['POST', '/v1/sessions', { env: {} }],
      ['POST', '/v1/sessions/s1/turns', { input: 'hello' }],
      ['POST', '/v1/sessions/s1/cancel'],
      ['GET', '/v1/sessions/s1/events'],
      ['DELETE', '/v1/sessions/s1'],
    ];
    for (const [method, urlPath, body] of cases) {
      const response = await request(strict.base, method, urlPath, undefined, body);
      expect([method, urlPath, response.status]).toEqual([method, urlPath, 401]);
    }
  });

  it('错误令牌 401，正确令牌可访问业务路由', async () => {
    expect((await request(strict.base, 'POST', '/v1/sessions', 'wrong', { env: {} })).status).toBe(
      401,
    );
    const opened = await request(strict.base, 'POST', '/v1/sessions', 'secret-token', { env: {} });
    expect(opened.status).toBe(200);
    const body = (await opened.json()) as { sessionId?: string };
    expect(body.sessionId).toMatch(/^session-/);
  });

  it('配置令牌但请求头为空/仅空白仍 401', async () => {
    expect((await request(strict.base, 'POST', '/v1/sessions', '', { env: {} })).status).toBe(401);
    expect((await request(strict.base, 'POST', '/v1/sessions', '   ', { env: {} })).status).toBe(
      401,
    );
  });

  it('无 token + insecure local 放行 /v1；但 healthz 之外的错误路径仍先鉴权', async () => {
    expect((await request(noAuth.base, 'POST', '/v1/sessions', undefined, { env: {} })).status).toBe(
      200,
    );
    expect((await request(noAuth.base, 'GET', '/v1/sessions/unknown/events')).status).toBe(404);
  });

  it('无 token 且未显式 insecure local：即使进程内配置也 fail-closed 401', async () => {
    const denied = await startBridge({ allowInsecureLocal: false });
    try {
      expect(
        (await request(denied.base, 'POST', '/v1/sessions', undefined, { env: {} })).status,
      ).toBe(401);
      expect((await request(denied.base, 'GET', '/healthz')).status).toBe(200);
    } finally {
      await closeBridge(denied);
    }
  });
});
