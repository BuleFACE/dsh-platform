/**
 * B29-I35 · 组织事件模块装配（`POST /v1/events` 真正挂到 server 上）。
 *
 * 定位：I30 建流 / I31 发布 / I32 注入端点 / I33 去重 / I34 消费，五条都是"零件"，
 * 本条把它们**接上电**——控制器进 DI、发布器拿到 JetStream、流在启动期对齐、路由在中间件层挂上。
 * **不动 `app.module.ts`**（那是 I60 的地盘）：本模块自己 `implements NestModule` 注册中间件，
 * 与 `ButlerModule` 同一套做法——I60 只需在 `imports` 里加一行。
 *
 * 五条装配口径（都是"演示当天起不来"的高发点，写死在这里）：
 *   1. **NATS 未就绪不许拖垮进程**：连接和建流都在 `start()` 里做，失败只把状态写成 `failed` 并打一行
 *      原因，**不抛**——Nest 的 `onModuleInit` 抛了就是整个 Pod 起不来，比"事件端点 503"坏得多。
 *      控制器始终在 DI 里（失败态也返回 503 `UPSTREAM_UNAVAILABLE`，而不是 404 让人以为没这条路由）。
 *   2. **连接串回落链**：`DSH__EVENTS__NATS__URL` → `BUTLER_NATS_URL` → `DSH__C7__NATS__URL`
 *      → `DSH__NATS__URL` → `nats://127.0.0.1:4222`。`DSH__C7__NATS__URL` 是现役部署真正注入的名字
 *      （I43 真机撞过：只看 `DSH__NATS__URL` 会悄悄回落本机并 CONNECTION_REFUSED）。
 *   3. **令牌 fail-closed**：`DSH__EVENTS__TOKEN` 未配置 → 控制器一律 401。演示期是静态令牌
 *      （与 I21/I23/I25/I37 同款），平台令牌落地后只换 `EventsAuthPort` 实现，控制器零改动。
 *   4. **`start()` 幂等**：Nest 的 `onModuleInit` 与显式 `start()` 可能都调；重复调用只连一次、只建一次流。
 *   5. **一条路由只有一个权威**：`/v1/events` 只由本模块挂；中间件不匹配就 `next()`，不吞别人的路由。
 */

import { Inject, Injectable, Logger, MiddlewareConsumer, Module, NestModule, OnModuleDestroy, OnModuleInit, RequestMethod } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  EVENT_WRITE_SCOPE,
  EVENTS_MAX_BODY_BYTES,
  EVENTS_PATH,
  EventsController,
  createEventsNodeHandler,
  staticEventsTokenAuth,
  type EventsSubject,
} from './events.controller.js';
import { OrgEventPublisher, type JetStreamPublishLike } from './publisher.js';
import { ensureOrgEventsStream, type OrgEventsStreamResult } from './stream.js';

/* ───────────────────────────── 配置 ───────────────────────────── */

export interface EventsConfig {
  /** 总开关（`DSH__EVENTS__ENABLED`），缺省 **true**：这条端点是演示的唯一人工入口，不该默认关。 */
  enabled: boolean;
  /** NATS 连接串（回落链见文首口径 2）。 */
  natsUrl: string;
  /** `/v1/events` 的静态令牌；空 = 未配置 → 401（fail-closed）。 */
  token: string;
  /** 令牌主体（`DSH__EVENTS__UID`，缺省 `u-events-writer`）。 */
  uid: string;
  /** 主体绑定组织；未配置则不绑（跨组织由 body 指定）。 */
  orgId: string | undefined;
  /** 连接超时（毫秒）。 */
  connectTimeoutMs: number;
  /** 建流重试次数（NATS 可能比 platform-core 晚就绪）。 */
  ensureStreamAttempts: number;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  const normalized = value.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on';
}

function posInt(value: string | undefined, fallback: number, field: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`events 配置非法：${field} 必须是正整数（实际 ${value}）`);
  }
  return parsed;
}

/** 纯函数读 env（便于单测钉默认值与回落链）。 */
export function parseEventsConfig(env: Record<string, string | undefined> = process.env): EventsConfig {
  const orgId = (env.DSH__EVENTS__ORGID ?? '').trim();
  return {
    enabled: bool(env.DSH__EVENTS__ENABLED, true),
    natsUrl: (
      env.DSH__EVENTS__NATS__URL ??
      env.BUTLER_NATS_URL ??
      env.DSH__C7__NATS__URL ??
      env.DSH__NATS__URL ??
      'nats://127.0.0.1:4222'
    ).trim(),
    token: (env.DSH__EVENTS__TOKEN ?? '').trim(),
    uid: (env.DSH__EVENTS__UID ?? '').trim() || 'u-events-writer',
    orgId: orgId === '' ? undefined : orgId,
    connectTimeoutMs: posInt(env.DSH__EVENTS__CONNECT_TIMEOUT_MS, 10_000, 'DSH__EVENTS__CONNECT_TIMEOUT_MS'),
    ensureStreamAttempts: posInt(env.DSH__EVENTS__ENSURE_STREAM_ATTEMPTS, 3, 'DSH__EVENTS__ENSURE_STREAM_ATTEMPTS'),
  };
}

/** 注入端点主体要的 scope：8 词定稿里的 `event:write`（不自己造词）。 */
export const EVENTS_MODULE_SCOPES = [EVENT_WRITE_SCOPE] as const;

/** 供 I60 对齐部署 yaml 的键名清单（只读常量，不参与运行）。 */
export const EVENTS_ENV_KEYS = [
  'DSH__EVENTS__ENABLED',
  'DSH__EVENTS__NATS__URL',
  'DSH__EVENTS__TOKEN',
  'DSH__EVENTS__UID',
  'DSH__EVENTS__ORGID',
  'DSH__EVENTS__CONNECT_TIMEOUT_MS',
  'DSH__EVENTS__ENSURE_STREAM_ATTEMPTS',
] as const;

/* ───────────────────────────── 运行时 ───────────────────────────── */

/** 连接只需要这几样（测试给假实现，生产给真 `nc`）。 */
export interface EventsConnection {
  jetstream(): JetStreamPublishLike;
  /** `ensureOrgEventsStream` 只用到这一个方法。 */
  jetstreamManager(): Promise<unknown>;
  close(): Promise<void>;
}

export interface EventsLogger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export type EventsState = 'disabled' | 'idle' | 'ready' | 'failed';

export interface EventsRuntimeStatus {
  state: EventsState;
  enabled: boolean;
  natsUrl: string;
  /** 为什么是这个状态（disabled / failed 时给）。 */
  reason?: string;
}

export interface EventsRuntimeDeps {
  connectNats?: (url: string, timeoutMs: number) => Promise<EventsConnection>;
  ensureStream?: (connection: EventsConnection) => Promise<OrgEventsStreamResult>;
  logger?: EventsLogger;
}

/**
 * 事件面的运行时：控制器 + 发布器 + 一条 NATS 连接。
 *
 * 控制器与发布器**构造即就位**（不需要 NATS 也能被 DI 拿到），只有连接是 `start()` 才建——
 * 这样"模块可加载"与"NATS 挂了不影响启动"两件事同时成立。
 */
export class EventsRuntime implements OnModuleDestroy {
  readonly config: EventsConfig;
  readonly controller: EventsController | null;
  readonly publisher: OrgEventPublisher | null;
  private connection: EventsConnection | null = null;
  private starting: Promise<void> | null = null;
  private state: EventsState;
  private reason: string | undefined;
  private readonly deps: EventsRuntimeDeps;
  private readonly log: EventsLogger;

  constructor(config: EventsConfig, deps: EventsRuntimeDeps = {}) {
    this.config = config;
    this.deps = deps;
    this.log = deps.logger ?? {
      log: (message: string): void => void Logger.log(message, 'EventsModule'),
      warn: (message: string): void => void Logger.warn(message, 'EventsModule'),
      error: (message: string): void => void Logger.error(message, 'EventsModule'),
    };

    if (!config.enabled) {
      this.state = 'disabled';
      this.reason = 'DSH__EVENTS__ENABLED 关';
      this.controller = null;
      this.publisher = null;
      return;
    }

    this.state = 'idle';
    const subject: EventsSubject = {
      uid: config.uid,
      scopes: [...EVENTS_MODULE_SCOPES] as string[],
      typ: 'user',
      ...(config.orgId === undefined ? {} : { orgId: config.orgId }),
    };
    // 发布器的 JetStream 是**惰性**取的：连接在 start() 里才建，这里只给取法
    this.publisher = new OrgEventPublisher(() => {
      const connection = this.connection;
      if (connection === null) throw new Error('events：NATS 尚未连接（start() 未完成或失败）');
      return connection.jetstream();
    });
    this.controller = new EventsController({
      auth: staticEventsTokenAuth({ token: config.token === '' ? undefined : config.token, subject }),
      publisher: this.publisher,
      maxBodyBytes: EVENTS_MAX_BODY_BYTES,
      onError: (error, context) => this.log.warn(`events ${context.phase} 失败：${error.message}`),
    });
  }

  status(): EventsRuntimeStatus {
    return {
      state: this.state,
      enabled: this.config.enabled,
      natsUrl: this.config.natsUrl,
      ...(this.reason === undefined ? {} : { reason: this.reason }),
    };
  }

  /** 连接 + 建流/对齐。**幂等且不抛**：失败只落状态。 */
  start(): Promise<void> {
    if (this.starting !== null) return this.starting;
    if (this.state !== 'idle') return Promise.resolve();
    this.starting = this.doStart().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async doStart(): Promise<void> {
    const connect = this.deps.connectNats ?? defaultConnectNats;
    const ensure = this.deps.ensureStream ?? ((connection: EventsConnection) => ensureOrgEventsStream(connection as never, {
      attempts: this.config.ensureStreamAttempts,
    }));
    try {
      this.connection = await connect(this.config.natsUrl, this.config.connectTimeoutMs);
      const result = await ensure(this.connection);
      this.state = 'ready';
      this.reason = undefined;
      this.log.log(`events 已就绪：stream=${String(result.config?.name ?? 'ORG_EVENTS')}（${result.action}），路由 ${EVENTS_PATH}`);
    } catch (error) {
      this.state = 'failed';
      this.reason = error instanceof Error ? error.message : String(error);
      // 不抛：Pod 起不来比事件端点 503 更糟
      this.log.error(`events 未就绪（${this.config.natsUrl}）：${this.reason}`);
    }
  }

  /** 中间件用：命中 `/v1/events` 才给 handler，其余一律 null（交给 next）。 */
  handleEventsRequest(): ((req: IncomingMessage, res: ServerResponse) => void) | null {
    return this.controller === null ? null : createEventsNodeHandler(this.controller);
  }

  async onModuleDestroy(): Promise<void> {
    const connection = this.connection;
    this.connection = null;
    if (connection === null) return;
    try {
      await connection.close();
    } catch {
      // 关连接失败不影响退出
    }
  }
}

/* ───────────────────────────── Nest 装配 ───────────────────────────── */

export const EVENTS_CONFIG = 'EVENTS_CONFIG';
export const EVENTS_RUNTIME = 'EVENTS_RUNTIME';
export const EVENTS_CONTROLLER = 'EVENTS_CONTROLLER';
export const EVENTS_PUBLISHER = 'EVENTS_PUBLISHER';

async function defaultConnectNats(url: string, timeoutMs: number): Promise<EventsConnection> {
  // `nats` 在 tsc 侧有类型，这里只用最小面（与 butler 同款，免得把整包类型带进来）
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nats = require('nats') as {
    connect(options: {
      servers: string;
      timeout?: number;
      waitOnFirstConnect?: boolean;
      maxReconnectAttempts?: number;
    }): Promise<EventsConnection>;
  };
  return nats.connect({ servers: url, timeout: timeoutMs, waitOnFirstConnect: true, maxReconnectAttempts: 10 });
}

/** 装配期自检 + 启动连接（幂等：runtime.start() 内部去重）。 */
@Injectable()
export class EventsBootstrap implements OnModuleInit {
  private readonly log = new Logger(EventsBootstrap.name);

  constructor(@Inject(EVENTS_RUNTIME) private readonly runtime: EventsRuntime) {}

  async onModuleInit(): Promise<void> {
    if (!this.runtime.config.enabled) {
      this.log.log('events 模块关闭（DSH__EVENTS__ENABLED 关）');
      return;
    }
    await this.runtime.start();
  }
}

/**
 * `/v1/events` 的挂载点。与 `ButlerHttpMiddleware` 同款：路径不匹配就 `next()`，
 * 所以它可以和别的中间件共存，先后顺序也不影响行为。
 */
@Injectable()
export class EventsHttpMiddleware {
  constructor(@Inject(EVENTS_RUNTIME) private readonly runtime: EventsRuntime) {}

  use(req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void): void {
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (path.replace(/\/+$/, '') !== EVENTS_PATH) {
      next();
      return;
    }
    const handler = this.runtime.handleEventsRequest();
    if (handler === null) {
      next();
      return;
    }
    handler(req, res);
  }
}

@Module({
  providers: [
    { provide: EVENTS_CONFIG, useFactory: (): EventsConfig => parseEventsConfig() },
    {
      provide: EVENTS_RUNTIME,
      inject: [EVENTS_CONFIG],
      useFactory: (config: EventsConfig): EventsRuntime => new EventsRuntime(config),
    },
    {
      provide: EVENTS_CONTROLLER,
      inject: [EVENTS_RUNTIME],
      useFactory: (runtime: EventsRuntime): EventsController | null => runtime.controller,
    },
    {
      provide: EVENTS_PUBLISHER,
      inject: [EVENTS_RUNTIME],
      useFactory: (runtime: EventsRuntime): OrgEventPublisher | null => runtime.publisher,
    },
    EventsBootstrap,
    EventsHttpMiddleware,
  ],
  exports: [EVENTS_CONFIG, EVENTS_RUNTIME, EVENTS_CONTROLLER, EVENTS_PUBLISHER],
})
export class EventsModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(EventsHttpMiddleware).forRoutes({ path: '*', method: RequestMethod.ALL });
  }
}
