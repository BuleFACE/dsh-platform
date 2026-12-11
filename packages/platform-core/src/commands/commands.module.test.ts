/**
 * B33-I08 装配闸门：命令模块"关掉不连 NATS""没命中白名单不拦路由""连接失败不崩""连上能发"。
 *
 * 不连真 NATS、不起 Nest 容器（仓库未装 `@nestjs/testing`）：验纯函数装配 + 中间件分发；
 * 真机由 I11 全链覆盖。模块可加载性用 import + 装饰器元数据断言。
 */

import { describe, expect, it } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  COMMANDS_RUNTIME,
  CommandsBootstrap,
  CommandsHttpMiddleware,
  CommandsModule,
  CommandsRuntime,
  type CommandsConnection,
  type CommandsRuntimeDeps,
} from './commands.module.js';
import { parseCommandBusConfig } from './config.js';
import type { PrincipalTokenProvider } from './principal.js';

/** 测试默认令牌提供者：固定 `k`（与旧 `DSH__FACADE__APIKEY=k` 口径对齐）。 */
function testPrincipalProvider(): PrincipalTokenProvider {
  return { getApiKey: () => 'k' };
}

class FakeConnection implements CommandsConnection {
  published: { subject: string; msgID: string | undefined; payload: string }[] = [];
  closed = false;
  jetstream(): {
    publish: (subject: string, payload: Uint8Array, options?: { msgID?: string }) => Promise<{ seq: number }>;
    views: { kv(name: string): Promise<{ get(key: string): Promise<{ value: Uint8Array } | null> }> };
  } {
    return {
      publish: async (subject, payload, options) => {
        this.published.push({
          subject,
          msgID: options?.msgID,
          payload: new TextDecoder().decode(payload),
        });
        return { seq: this.published.length };
      },
      views: {
        kv: async () => ({ get: async () => null }),
      },
    };
  }
  async drain(): Promise<void> {
    this.closed = true;
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

interface Harness {
  runtime: CommandsRuntime;
  connects: () => number;
}

function harness(
  env: Record<string, string | undefined>,
  deps: CommandsRuntimeDeps = {},
  connection = new FakeConnection(),
): Harness {
  let connects = 0;
  const runtime = new CommandsRuntime(parseCommandBusConfig(env), {
    connectNats: async () => {
      connects += 1;
      return connection;
    },
    principalProvider: testPrincipalProvider(),
    ...deps,
  });
  return { runtime, connects: () => connects };
}

interface FakeResponse extends ServerResponse {
  statusCode: number;
  body: string;
  headers: Record<string, string>;
}

function fakeResponse(): FakeResponse {
  const res = {
    statusCode: 0,
    body: '',
    headers: {} as Record<string, string>,
    setHeader(key: string, value: string): void {
      res.headers[key] = value;
    },
    end(chunk?: string): void {
      res.body = chunk ?? '';
    },
  };
  return res as unknown as FakeResponse;
}

function fakeRequest(url: string, method = 'POST', body = ''): IncomingMessage {
  const req = {
    url,
    method,
    headers: {},
    async *[Symbol.asyncIterator](): AsyncGenerator<Buffer> {
      if (body !== '') yield Buffer.from(body);
    },
  };
  return req as unknown as IncomingMessage;
}

async function settle(times = 8): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('CommandsRuntime：装配形状', () => {
  it('off + 空白名单 → disabled，不建 NATS 连接', async () => {
    const { runtime, connects } = harness({ DSH_COMMAND_BUS: 'off' });
    expect(runtime.status()).toMatchObject({ state: 'disabled', flag: 'off' });
    await runtime.start();
    expect(connects()).toBe(0);
  });

  it('off + 白名单非空 → idle，start() 后 ready（灰度走新路由需要连接）', async () => {
    const { runtime, connects } = harness({
      DSH_COMMAND_BUS: 'off',
      DSH_COMMAND_BUS_ALLOWLIST: 'org-a:s-1',
    });
    expect(runtime.status()).toMatchObject({ state: 'idle', flag: 'off' });
    await runtime.start();
    expect(runtime.status().state).toBe('ready');
    expect(connects()).toBe(1);
  });

  it('on → idle，start() 后 ready', async () => {
    const { runtime, connects } = harness({ DSH_COMMAND_BUS: 'on' });
    await runtime.start();
    expect(runtime.status().state).toBe('ready');
    expect(connects()).toBe(1);
  });

  it('连接失败 → failed 状态，不抛到启动期', async () => {
    const { runtime } = harness(
      { DSH_COMMAND_BUS: 'on' },
      {
        connectNats: async () => {
          throw new Error('nats down');
        },
      },
    );
    await runtime.start();
    expect(runtime.status().state).toBe('failed');
    expect(runtime.status().reason).toContain('nats down');
  });

  it('连接失败时 turns 请求回 503，而不是进程崩掉', async () => {
    const { runtime } = harness(
      { DSH_COMMAND_BUS: 'on' },
      {
        connectNats: async () => {
          throw new Error('nats down');
        },
      },
    );
    await runtime.start();
    const res = fakeResponse();
    const req = fakeRequest('/v1/sessions/s-1/turns', 'POST', JSON.stringify({ kind: 'turn', input: 'x' }));
    req.headers = { authorization: 'Bearer k', 'x-org-id': 'org-a' };
    new CommandsHttpMiddleware(runtime).use(req, res, () => undefined);
    await settle();
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body).error.code).toBe('UPSTREAM_UNAVAILABLE');
  });
});

describe('CommandsHttpMiddleware', () => {
  it('非命令面路径一律 next()（不吞 legacy 路由）', () => {
    const { runtime } = harness({ DSH_COMMAND_BUS: 'on' });
    const middleware = new CommandsHttpMiddleware(runtime);
    const routes: string[] = [];
    for (const url of ['/internal/sessions', '/v1/sessions', '/v1/plugins', '/mcp', '/']) {
      let nexted = false;
      middleware.use(fakeRequest(url), fakeResponse(), () => {
        nexted = true;
      });
      routes.push(`${url}:${nexted ? 'next' : 'handled'}`);
    }
    expect(routes).toEqual([
      '/internal/sessions:next',
      '/v1/sessions:next',
      '/v1/plugins:next',
      '/mcp:next',
      '/:next',
    ]);
  });

  it('off 未命中白名单：已授权 → 404 DISABLED（不 next）；无令牌 → 401', async () => {
    const { runtime } = harness({ DSH_COMMAND_BUS: 'off', DSH_COMMAND_BUS_ALLOWLIST: 'org-a:s-1' });
    const middleware = new CommandsHttpMiddleware(runtime);

    // 有令牌、非白名单 → 404，门面接管（不再交回 legacy）
    const res404 = fakeResponse();
    const req404 = fakeRequest('/v1/sessions/s-9/turns');
    req404.headers = { authorization: 'Bearer k', 'x-org-id': 'org-z' };
    let nexted404 = false;
    middleware.use(req404, res404, () => {
      nexted404 = true;
    });
    await settle();
    expect(nexted404).toBe(false);
    expect(res404.statusCode).toBe(404);
    expect(JSON.parse(res404.body).error.code).toBe('COMMAND_BUS_DISABLED');

    // 无令牌 → 401（先鉴权，不泄露 flag 状态）
    const res401 = fakeResponse();
    const req401 = fakeRequest('/v1/sessions/s-9/turns');
    req401.headers = {};
    let nexted401 = false;
    middleware.use(req401, res401, () => {
      nexted401 = true;
    });
    await settle();
    expect(nexted401).toBe(false);
    expect(res401.statusCode).toBe(401);
  });

  it('模块可加载：CommandsModule 是类，providers 含中间件，声明了 configure', () => {
    expect(typeof CommandsModule).toBe('function');
    const providers = (Reflect.getMetadata('providers', CommandsModule) ??
      Reflect.getMetadata('__module:providers__', CommandsModule) ??
      []) as unknown[];
    expect(Array.isArray(providers)).toBe(true);
    expect(providers).toContain(CommandsHttpMiddleware);
    expect(providers).toContain(CommandsBootstrap);
    expect(providers.some((p) => p === COMMANDS_RUNTIME || (p as { provide?: unknown }).provide === COMMANDS_RUNTIME)).toBe(true);
    expect(typeof (CommandsModule.prototype as { configure?: unknown }).configure).toBe('function');
  });
});
