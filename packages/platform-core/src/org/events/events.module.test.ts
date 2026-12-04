/**
 * B29-I35 装配闸门：events 模块"关掉就不挂""没令牌就 401""NATS 未连不崩""连上就能发"四条行为。
 *
 * 不连真 NATS、不起 Nest 容器（仓库没装 `@nestjs/testing`）：验的是纯函数装配与中间件分发，
 * 真机由 I62 的演示脚本覆盖。**"模块可加载"这一条用 import + 装饰器元数据断言**。
 */

import { describe, expect, it } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  EVENTS_ENV_KEYS,
  EVENTS_MODULE_SCOPES,
  EventsHttpMiddleware,
  EventsModule,
  EventsRuntime,
  parseEventsConfig,
  type EventsConnection,
  type EventsRuntimeDeps,
} from './events.module.js';
import { EVENTS_PATH } from './events.controller.js';

/* ───────────────────────────── 假件 ───────────────────────────── */

class FakeConnection implements EventsConnection {
  readonly published: { subject: string; msgID: string | undefined; payload: string }[] = [];
  closed = false;
  jetstream(): {
    publish: (subject: string, payload: Uint8Array, options?: { msgID?: string }) => Promise<{ seq: number }>;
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
    };
  }
  async jetstreamManager(): Promise<unknown> {
    return {};
  }
  async close(): Promise<void> {
    this.closed = true;
  }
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

function fakeRequest(url: string, options: { body?: string; token?: string } = {}): IncomingMessage {
  const body = options.body ?? '';
  const req = {
    url,
    method: 'POST',
    headers: options.token === undefined ? {} : { authorization: `Bearer ${options.token}` },
    async *[Symbol.asyncIterator](): AsyncGenerator<Buffer> {
      if (body !== '') yield Buffer.from(body);
    },
  };
  return req as unknown as IncomingMessage;
}

const TOKEN = 'events-token-1';
const ENV = { DSH__EVENTS__TOKEN: TOKEN };

const ENVELOPE = {
  type: 'task.created',
  domain: 'task',
  subject_ref: 'task:tsk_1',
};

function runtime(
  env: Record<string, string | undefined>,
  deps: EventsRuntimeDeps = {},
  connection = new FakeConnection(),
): { runtime: EventsRuntime; connection: FakeConnection; connects: () => number } {
  let connects = 0;
  const built = new EventsRuntime(parseEventsConfig(env), {
    connectNats: async () => {
      connects += 1;
      return connection;
    },
    ensureStream: async () => ({ name: 'ORG_EVENTS', action: 'created' as const, config: {}, drifted: [] }),
    ...deps,
  });
  return { runtime: built, connection, connects: () => connects };
}

async function settle(times = 8): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 发布器内部有 100ms/200ms 的退避重试，等真实时间才能看到最终态。 */
async function settleSlow(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 450));
}

/* ───────────────────────────── 配置 ───────────────────────────── */

describe('parseEventsConfig：默认值与回落链', () => {
  it('空 env → 启用、本机 NATS、uid 缺省、token 为空（等于没配，fail-closed）', () => {
    const config = parseEventsConfig({});
    expect(config.enabled).toBe(true);
    expect(config.natsUrl).toBe('nats://127.0.0.1:4222');
    expect(config.uid).toBe('u-events-writer');
    expect(config.token).toBe('');
    expect(config.orgId).toBeUndefined();
    expect(config.connectTimeoutMs).toBe(10_000);
    expect(config.ensureStreamAttempts).toBe(3);
  });

  it('连接串按 EVENTS → BUTLER → C7 → NATS 的顺序回落', () => {
    expect(parseEventsConfig({ DSH__EVENTS__NATS__URL: 'nats://a:1', BUTLER_NATS_URL: 'nats://b:2' }).natsUrl).toBe('nats://a:1');
    expect(parseEventsConfig({ BUTLER_NATS_URL: 'nats://b:2', DSH__C7__NATS__URL: 'nats://c:3' }).natsUrl).toBe('nats://b:2');
    expect(parseEventsConfig({ DSH__C7__NATS__URL: 'nats://c:3', DSH__NATS__URL: 'nats://d:4' }).natsUrl).toBe('nats://c:3');
    expect(parseEventsConfig({ DSH__NATS__URL: 'nats://d:4' }).natsUrl).toBe('nats://d:4');
  });

  it('ENABLED / 超时 / 重试次数按字面解析，非法值直接抛（装配期就该炸，不要静默）', () => {
    expect(parseEventsConfig({ DSH__EVENTS__ENABLED: 'off' }).enabled).toBe(false);
    expect(parseEventsConfig({ DSH__EVENTS__ENABLED: 'YES' }).enabled).toBe(true);
    expect(parseEventsConfig({ DSH__EVENTS__CONNECT_TIMEOUT_MS: '500' }).connectTimeoutMs).toBe(500);
    expect(() => parseEventsConfig({ DSH__EVENTS__CONNECT_TIMEOUT_MS: '0' })).toThrow(/正整数/);
    expect(() => parseEventsConfig({ DSH__EVENTS__ENSURE_STREAM_ATTEMPTS: 'x' })).toThrow(/正整数/);
  });

  it('scope 只用 8 词表里的 event:write，且对外暴露 yaml 键名清单', () => {
    expect([...EVENTS_MODULE_SCOPES]).toEqual(['event:write']);
    expect(EVENTS_ENV_KEYS).toContain('DSH__EVENTS__NATS__URL');
    expect(EVENTS_ENV_KEYS).toContain('DSH__EVENTS__TOKEN');
  });
});

/* ───────────────────────────── 装成什么样 ───────────────────────────── */

describe('EventsRuntime：DI 里的形状', () => {
  it('关掉 → 控制器与发布器都为 null，中间件放行（不吞路由）', async () => {
    const { runtime: events } = runtime({ DSH__EVENTS__ENABLED: 'false' });
    expect(events.controller).toBeNull();
    expect(events.publisher).toBeNull();
    expect(events.status()).toMatchObject({ state: 'disabled', enabled: false });

    const middleware = new EventsHttpMiddleware(events);
    let nexted = false;
    middleware.use(fakeRequest(EVENTS_PATH), fakeResponse(), () => {
      nexted = true;
    });
    expect(nexted).toBe(true);
  });

  it('开着 → 控制器与发布器构造即就位（不需要 NATS 也能被 DI 拿到）', () => {
    const { runtime: events } = runtime(ENV);
    expect(events.controller).not.toBeNull();
    expect(events.publisher).not.toBeNull();
    expect(events.status()).toMatchObject({ state: 'idle', enabled: true });
  });

  it('模块可加载：EventsModule 是类，且装饰器声明了中间件与四个 provider token', () => {
    expect(typeof EventsModule).toBe('function');
    // Nest 的模块元数据键在不同编译配置下是 `providers` 或 `__module:providers__`，两种都认
    const providers = (Reflect.getMetadata('providers', EventsModule) ??
      Reflect.getMetadata('__module:providers__', EventsModule) ??
      []) as unknown[];
    expect(Array.isArray(providers)).toBe(true);
    // 中间件必须在 providers 里（NestModule.configure 里 apply 它）
    expect(providers).toContain(EventsHttpMiddleware);
    expect(typeof (EventsModule.prototype as { configure?: unknown }).configure).toBe('function');
  });
});

/* ───────────────────────────── 路由与鉴权 ───────────────────────────── */

describe('EventsHttpMiddleware + 控制器：真实请求形状', () => {
  it('非 /v1/events 一律 next()', () => {
    const { runtime: events } = runtime(ENV);
    const middleware = new EventsHttpMiddleware(events);
    const routes: string[] = [];
    for (const url of ['/v1/tasks', '/v1/events/extra', '/mcp', '/']) {
      let nexted = false;
      middleware.use(fakeRequest(url), fakeResponse(), () => {
        nexted = true;
      });
      routes.push(`${url}:${nexted ? 'next' : 'handled'}`);
    }
    expect(routes).toEqual(['/v1/tasks:next', '/v1/events/extra:next', '/mcp:next', '/:next']);
  });

  it('没配令牌 → 401（fail-closed），且不打 NATS', async () => {
    const { runtime: events, connection } = runtime({});
    const res = fakeResponse();
    new EventsHttpMiddleware(events).use(
      fakeRequest(EVENTS_PATH, { body: JSON.stringify(ENVELOPE), token: 'whatever' }),
      res,
      () => undefined,
    );
    await settle();
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body).error.code).toBe('UNAUTHORIZED');
    expect(connection.published).toHaveLength(0);
  });

  it('NATS 还没连上 → 503（不是 404，也不是崩）', async () => {
    const { runtime: events } = runtime({ ...ENV, DSH__EVENTS__ORGID: 'org-a' });
    const res = fakeResponse();
    new EventsHttpMiddleware(events).use(
      fakeRequest(EVENTS_PATH, { body: JSON.stringify(ENVELOPE), token: TOKEN }),
      res,
      () => undefined,
    );
    await settleSlow();
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body).error.code).toBe('UPSTREAM_UNAVAILABLE');
  });

  it('start() 之后 → 201、subject 走 dsh.org.<org>.<domain>.<name>、Msg-Id = event_id', async () => {
    const { runtime: events, connection } = runtime({ ...ENV, DSH__EVENTS__ORGID: 'org-a' });
    await events.start();
    expect(events.status().state).toBe('ready');

    const res = fakeResponse();
    new EventsHttpMiddleware(events).use(
      fakeRequest(EVENTS_PATH, { body: JSON.stringify(ENVELOPE), token: TOKEN }),
      res,
      () => undefined,
    );
    await settle();

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.subject).toBe('dsh.org.org-a.task.created');
    expect(body.seq).toBe(1);
    expect(connection.published).toHaveLength(1);
    expect(connection.published[0]?.msgID).toBe(body.eventId);
    expect(JSON.parse(connection.published[0]?.payload ?? '{}').org_id).toBe('org-a');
  });
});

/* ───────────────────────────── 生命周期 ───────────────────────────── */

describe('EventsRuntime：start() 幂等与失败不崩', () => {
  it('start() 两次只连一次', async () => {
    const { runtime: events, connects } = runtime(ENV);
    await Promise.all([events.start(), events.start()]);
    await events.start();
    expect(connects()).toBe(1);
    expect(events.status().state).toBe('ready');
  });

  it('NATS 连不上 → state=failed + reason，控制器仍在（后续请求 503）', async () => {
    const { runtime: events } = runtime(ENV, {
      connectNats: async () => {
        throw new Error('CONNECTION_REFUSED');
      },
    });
    await events.start();
    expect(events.status().state).toBe('failed');
    expect(events.status().reason).toContain('CONNECTION_REFUSED');
    expect(events.controller).not.toBeNull();
  });

  it('建流失败也不崩（流可能后建）', async () => {
    const { runtime: events } = runtime(ENV, {
      ensureStream: async () => {
        throw new Error('stream unavailable');
      },
    });
    await events.start();
    expect(events.status().state).toBe('failed');
    expect(events.status().reason).toContain('stream unavailable');
  });

  it('onModuleDestroy 关连接；没连过则是空操作', async () => {
    const { runtime: events, connection } = runtime(ENV);
    await events.start();
    await events.onModuleDestroy();
    expect(connection.closed).toBe(true);

    const { runtime: idle } = runtime(ENV);
    await expect(idle.onModuleDestroy()).resolves.toBeUndefined();
  });
});
