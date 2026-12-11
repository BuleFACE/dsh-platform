/**
 * B33-I08 · 命令面模块装配（`POST /v1/sessions/{sid}/turns`、`GET /v1/commands/{id}` 挂到 server）。
 *
 * 与 `EventsModule` 同一套做法：模块自己 `implements NestModule` 注册中间件，
 * 路径不匹配就 `next()`，不吞别人的路由；**不动** `app.module.ts` 之外的既有通道。
 *
 * 装配口径：
 * 1. **off 默认、零副作用**：flag=off 且白名单为空时模块 dormant——不建 NATS 连接、不挂处理器，
 *    行为与今天逐字节一致；flag=on 或白名单非空才在 `start()` 里惰性建连。
 * 2. **NATS 未就绪不拖垮进程**：连接失败只落 `failed` 状态，处理器回 503，不抛到启动期。
 * 3. **门面只翻译**：模块只接 publish + KV get；不建流、不订阅结果主题、不直连 engine-bridge。
 * 4. **一条路由一个权威**：turns / commands 只由本模块中间件接；其余路径一律 `next()`。
 */

import {
  Inject,
  Injectable,
  Logger,
  MiddlewareConsumer,
  Module,
  NestModule,
  OnModuleDestroy,
  OnModuleInit,
  RequestMethod,
} from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type MsgHdrs } from 'nats';

import {
  parseCommandBusConfig,
  type CommandBusConfig,
} from './config.js';
import {
  CommandsController,
  commandPrincipalResolver,
  createCommandsNodeHandler,
  type CommandsOrgIdConflictAudit,
} from './commands.controller.js';
import {
  envPrincipalTokenProvider,
  type PrincipalTokenProvider,
} from './principal.js';
import {
  JetStreamCommandPublisher,
  NatsCommandStateStore,
  type CommandPublisher,
  type CommandStateStore,
} from './store.js';

/* ───────────────────────────── 配置 ───────────────────────────── */

export const COMMANDS_CONFIG = 'COMMANDS_CONFIG';
export const COMMANDS_RUNTIME = 'COMMANDS_RUNTIME';

/* ───────────────────────────── 运行时 ───────────────────────────── */

/** 连接只需要这几样（测试给假实现，生产给真 `nc`）。 */
export interface CommandsConnection {
  jetstream(): {
    publish: (
      subject: string,
      payload: Uint8Array,
      options?: { msgID?: string; timeout?: number; headers?: MsgHdrs },
    ) => Promise<{ seq: number; duplicate?: boolean }>;
    views: { kv(name: string): Promise<{ get(key: string): Promise<{ value: Uint8Array } | null> }> };
  };
  drain(): Promise<void>;
  close(): Promise<void>;
}

export interface CommandsLogger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export type CommandsState = 'disabled' | 'idle' | 'ready' | 'failed';

export interface CommandsRuntimeStatus {
  state: CommandsState;
  flag: CommandBusConfig['flag'];
  natsUrl: string;
  reason?: string;
}

export interface CommandsRuntimeDeps {
  connectNats?: (url: string, timeoutMs: number) => Promise<CommandsConnection>;
  logger?: CommandsLogger;
  /** 令牌提供者接缝（缺省读环境变量；测试注入静态替身）。 */
  principalProvider?: PrincipalTokenProvider;
  /** 审计落口（缺省丢弃；结构化条目由控制器构造）。 */
  audit?: (entry: CommandsOrgIdConflictAudit) => void;
}

class CommandsNotReadyError extends Error {
  constructor() {
    super('命令面 NATS 尚未就绪');
    this.name = 'CommandsNotReadyError';
  }
}

/**
 * 命令面运行时：控制器 + 发布端口 + 状态只读端口 + 一条惰性 NATS 连接。
 * 控制器构造即就位（不依赖 NATS 也能被中间件拿到）；连接在 `start()` 才建。
 */
export class CommandsRuntime implements OnModuleDestroy {
  readonly config: CommandBusConfig;
  readonly controller: CommandsController;
  private connection: CommandsConnection | null = null;
  private publisher: CommandPublisher | null = null;
  private store: CommandStateStore | null = null;
  private starting: Promise<void> | null = null;
  private state: CommandsState;
  private reason: string | undefined;
  private readonly deps: CommandsRuntimeDeps;
  private readonly log: CommandsLogger;

  constructor(config: CommandBusConfig, deps: CommandsRuntimeDeps = {}) {
    this.config = config;
    this.deps = deps;
    const principalProvider = deps.principalProvider ?? envPrincipalTokenProvider();
    this.log = deps.logger ?? {
      log: (message) => void Logger.log(message, 'CommandsModule'),
      warn: (message) => void Logger.warn(message, 'CommandsModule'),
      error: (message) => void Logger.error(message, 'CommandsModule'),
    };

    const dormant = config.flag === 'off' && config.whitelist.length === 0;
    if (dormant) {
      this.state = 'disabled';
      this.reason = 'DSH_COMMAND_BUS=off 且白名单为空';
    } else {
      this.state = 'idle';
    }

    const lazyPublisher: CommandPublisher = {
      publish: async (subject, envelope, msgId) => {
        this.ensureReady();
        return this.publisher!.publish(subject, envelope, msgId);
      },
    };
    const lazyStore: CommandStateStore = {
      get: async (commandId) => {
        this.ensureReady();
        return this.store!.get(commandId);
      },
    };

    this.controller = new CommandsController({
      config,
      resolvePrincipal: commandPrincipalResolver(principalProvider),
      publisher: lazyPublisher,
      store: lazyStore,
      audit: deps.audit ?? ((entry) => this.log.warn(JSON.stringify(entry))),
    });
  }

  status(): CommandsRuntimeStatus {
    return {
      state: this.state,
      flag: this.config.flag,
      natsUrl: this.config.natsUrl,
      ...(this.reason === undefined ? {} : { reason: this.reason }),
    };
  }

  /** 连接 + 打开结果桶。**幂等且不抛**：失败只落状态。 */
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
    try {
      this.connection = await connect(this.config.natsUrl, 10_000);
      const js = this.connection.jetstream();
      this.publisher = new JetStreamCommandPublisher(js);
      this.store = await NatsCommandStateStore.open(js, this.config.stateKvName);
      this.state = 'ready';
      this.reason = undefined;
      this.log.log(
        `commands 已就绪：flag=${this.config.flag} kv=${this.config.stateKvName} stream=${this.config.streamName}`,
      );
    } catch (error) {
      this.state = 'failed';
      this.reason = error instanceof Error ? error.message : String(error);
      // 不抛：Pod 起不来比命令端点 503 更糟
      this.log.error(`commands 未就绪（${this.config.natsUrl}）：${this.reason}`);
    }
  }

  private ensureReady(): void {
    if (this.state !== 'ready' || this.publisher === null || this.store === null) {
      throw new CommandsNotReadyError();
    }
  }

  async onModuleDestroy(): Promise<void> {
    const connection = this.connection;
    this.connection = null;
    if (connection === null) return;
    try {
      await connection.drain();
    } catch {
      try {
        await connection.close();
      } catch {
        // 关连接失败不影响退出
      }
    }
  }
}

async function defaultConnectNats(url: string, timeoutMs: number): Promise<CommandsConnection> {
  // `nats` 在 tsc 侧有类型，这里只用最小面（与 events/butler 同款，免得把整包类型带进来）
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nats = require('nats') as {
    connect(options: {
      servers: string;
      timeout?: number;
      waitOnFirstConnect?: boolean;
      maxReconnectAttempts?: number;
    }): Promise<CommandsConnection>;
  };
  return nats.connect({ servers: url, timeout: timeoutMs, waitOnFirstConnect: true, maxReconnectAttempts: 10 });
}

/** 装配期自检 + 启动连接（幂等：runtime.start() 内部去重）。 */
@Injectable()
export class CommandsBootstrap implements OnModuleInit {
  private readonly log = new Logger(CommandsBootstrap.name);

  constructor(@Inject(COMMANDS_RUNTIME) private readonly runtime: CommandsRuntime) {}

  async onModuleInit(): Promise<void> {
    if (this.runtime.status().state === 'disabled') {
      this.log.log('commands 模块关闭（DSH_COMMAND_BUS=off 且白名单为空）');
      return;
    }
    await this.runtime.start();
  }
}

/**
 * `/v1/sessions/:sid/turns` 与 `/v1/commands/:id` 的挂载点。
 * 路径不匹配 / 门面未接管 → `next()`，交回既有通道。
 */
@Injectable()
export class CommandsHttpMiddleware {
  constructor(@Inject(COMMANDS_RUNTIME) private readonly runtime: CommandsRuntime) {}

  use(req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void): void {
    const path = (req.url ?? '').split('?')[0] ?? '';
    const isTurns = /^\/v1\/sessions\/[^/]+\/turns$/.test(path);
    const isQuery = /^\/v1\/commands\/[^/]+$/.test(path);
    if (!isTurns && !isQuery) {
      next();
      return;
    }
    const handler = createCommandsNodeHandler(this.runtime.controller);
    handler(req, res, next);
  }
}

@Module({
  providers: [
    { provide: COMMANDS_CONFIG, useFactory: (): CommandBusConfig => parseCommandBusConfig() },
    {
      provide: COMMANDS_RUNTIME,
      inject: [COMMANDS_CONFIG],
      useFactory: (config: CommandBusConfig): CommandsRuntime => new CommandsRuntime(config),
    },
    CommandsBootstrap,
    CommandsHttpMiddleware,
  ],
  exports: [COMMANDS_CONFIG, COMMANDS_RUNTIME],
})
export class CommandsModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CommandsHttpMiddleware).forRoutes({ path: '*', method: RequestMethod.ALL });
  }
}
