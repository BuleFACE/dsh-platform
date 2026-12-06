/**
 * B29-I46 · butler 模块装配 + `BUTLER_ENABLED` 开关（v2 §4.2 / D-2）。
 *
 * 位置：这是 B29 的**总装线**——把 I26/I31/I33/I36/I37/I38/I39/I40/I42/I43/I45 的零件接成一个
 * 「自己会醒的管家」：ticker 扫到期 → 发事件 → 唤醒循环消费 → （I44 落地后）跑一轮 → 记账。
 *
 * 三条硬口径（前两条是派单点名的「必须做对」）：
 *   1. **`ensureOrgEventsStream()` 必进启动路径**。I31 的发布器假设流已存在；没有流，`publish` 全部落
 *      `publish-failed`，而 ticker 已经把排程 `markFired` 了 —— 事件永久丢失且没有任何报错。
 *      所以顺序写死：**连 NATS → 建/对齐流 → 才允许定时器启动**。I30 的 `.streams` 缺陷修完（`bb0b18a`）才敢开这条。
 *   2. **`org-wake` 只由 I43 消费，且只挂一个消费者**。durable 消费者是「一个逻辑订阅者」，
 *      挂第二份会让同一事件被两个循环各跑一遍（`processed_event` 能挡，但两倍的模型调用白烧，
 *      且 ack 竞争会让 `max_deliver` 提前耗尽）。所以本文件里 `startWakeLoop` **只有一处调用**，
 *      I44 的 runner 以参数注入、不另起消费者；有守卫用例盯着这条（改坏了会红）。
 *   3. **`BUTLER_ENABLED` 默认 false，装配必须「休眠零副作用」**：关掉时连 NATS 都不连、不建流、不起定时器，
 *      只在日志里说一句。这样 B29 之前的部署形态拉起来行为完全不变（与 `SessionModule` 的休眠优先同款）。
 *
 * 与 Nest 的关系：`ButlerModule` 只做 provider 装配；**真正的启动/停止在 `ButlerRuntime`**
 * （纯类，不依赖装饰器），这样关键路径能在单测与冒烟里直接驱动（esbuild 不支持 `emitDecoratorMetadata`，
 * Nest 起不来，见 I40/I37 回执同款说明）。HTTP 面用中间件挂（`/mcp`、`/v1/ticker/fire`），
 * 不改 `main.ts`（那是 I60 的白名单）。
 *
 * 边界：本条不改 `app.module.ts`（I60 负责 import）、不改 `config.loader.ts`（同上）、
 * 不实现唤醒内容（I44）、不改 I43 的循环内部、不建表、不建流以外的 NATS 对象。
 */

import {
  Inject,
  Injectable,
  Logger,
  Module,
  type MiddlewareConsumer,
  type NestModule,
  type OnModuleDestroy,
  type OnModuleInit,
  RequestMethod,
} from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { NatsConnection } from 'nats';

import {
  DEFAULT_MAX_WAKE_ATTEMPTS,
  DEFAULT_MAX_WAKES_PER_HOUR,
  createWakeGovernor,
  type DeadLetterSink,
} from './backoff.js';
import { createMcpNodeHandler, McpController, MCP_ENDPOINT_PATH, staticServiceTokenAuth } from './mcp.controller.js';
import { OrgTools } from './tools/org-tools.js';
import { TaskTools } from './tools/task-tools.js';
import { startWakeLoop, DEFAULT_MAX_CONCURRENT_ORGS, DEFAULT_WAKE_CONSUMER_NAME, type WakeLoopHandle, type WakeRunner } from './wake-loop.js';
import { ProcessedEventRepository } from '../org/events/dedupe.repository.js';
import { OrgEventPublisher, type JetStreamPublishLike } from '../org/events/publisher.js';
import { ORG_EVENTS_STREAM, ensureOrgEventsStream } from '../org/events/stream.js';
import { OrgConfigRepository } from '../org/org-config.repository.js';
import { ScheduleRepository } from '../org/schedule.repository.js';
import { TaskRepository } from '../org/task.repository.js';
import { DueScanner } from '../org/ticker/scanner.js';
import { TICKER_INTERVAL_MS, TickerScheduler } from '../org/ticker/ticker.scheduler.js';
import { TICKER_FIRE_PATH, TickerController, createTickerNodeHandler, staticTickerTokenAuth } from '../org/ticker/ticker.controller.js';
import type { PgPoolLike } from '../session/session-binding.js';
import { assembleButlerRunner } from './ports/runner-assembly.js';
import { createButlerAgentService, type ButlerAgentService } from '../identity/butler-agent.service.js';
import { IdentityRepository } from '../identity/identity.repository.js';
import { PresetRepository } from '../org/preset.repository.js';
import type { WakeSessionPort } from './wake-runner.js';
import { WakeLogRepository } from './wake-log.repository.js';

/* ───────────────────────────── 配置 ───────────────────────────── */

export interface ButlerConfig {
  /** 总开关（`BUTLER_ENABLED`）；缺省 false = 休眠零副作用。 */
  enabled: boolean;
  natsUrl: string;
  /** `/mcp` 的服务令牌（I40 口径，未配置即 401）。 */
  mcpServiceToken: string;
  /** `/v1/ticker/fire` 的令牌（I37 口径，未配置即 401）。 */
  tickerToken: string;
  tickerIntervalMs: number;
  maxConcurrentOrgs: number;
  maxWakesPerHour: number;
  maxWakeAttempts: number;
  orgAllowList: string[] | undefined;
  selfPrincipals: string[];
  /** 组织库连接串（与 session 面共用 `DSH__SESSION__PG__URL`；空 = 未配库，enabled 时 fail-fast）。 */
  pgUrl: string;
  pgPoolMax: number;
  /** 关掉定时轮（只留手动 fire）——演示排障时用。 */
  tickerEnabled: boolean;
  /* ── I28a：session 端口出站配置 ── */
  /** 平台源站（无尾斜杠），内部会话面挂在它下面。 */
  platformUrl: string;
  /** 内部会话面令牌（`X-Internal-Token`，复用 archive.internalToken 口径）；空 = session 端口未接线。 */
  internalToken: string;
  /** 出站模型 id；留空由 facade/引擎侧兜底。 */
  facadeModel: string;
  /** 模型一级：显式模型 id（env `BUTLER_AGENT_MODEL`；空串 = 未配）。 */
  butlerAgentModel: string;
  /** 模型三级：回声档开关（`DSH_ECHO_PROVIDER=1`）；为真时管家预设回 `dsh-echo`。 */
  echoProvider: boolean;
  /** 端口单次请求超时（毫秒）。 */
  portTimeoutMs: number;
  /**
   * B31-I11：老部署 env 仍传已废弃字段（`BUTLER_FACADE_BASEPATH` / `BUTLER_FACADE_SERVICE_TOKEN`）
   * 时收集的降级告警；只 warn、不拒启动，值一律忽略。`DSH__FACADE__APIKEY` 归门户 facade 面，不在本槽。
   */
  deprecatedEnvWarnings: string[];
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
    throw new Error(`butler 配置非法：${field} 必须是正整数（实际 ${value}）`);
  }
  return parsed;
}

function csv(value: string | undefined): string[] {
  if (value === undefined) return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/**
 * 读环境变量（纯函数，便于单测钉默认值）。
 * 刻意**不引入 config schema**：那是 I60 的白名单；这里只读 `BUTLER_*` / `DSH__*` 环境变量，
 * 与 `SessionModule` 读 `DSH__SESSION__PG__URL` 的做法一致。
 */
export function parseButlerConfig(env: Record<string, string | undefined> = process.env): ButlerConfig {
  const allow = csv(env.BUTLER_ORG_ALLOWLIST);
  // B31-I11：老部署 env 仍传已废弃字段时只记降级告警，不拒启动（避免旧 .env 起不来）。
  // 注意：`DSH__FACADE__APIKEY` 仍是门户 facade 面的活密钥，不归 butler 槽，不在这里告警。
  const deprecatedEnvWarnings: string[] = [];
  if ((env.BUTLER_FACADE_BASEPATH ?? '').trim() !== '') {
    deprecatedEnvWarnings.push('BUTLER_FACADE_BASEPATH 已废弃：facadeBasePath 不再由 butler 消费，值被忽略');
  }
  if ((env.BUTLER_FACADE_SERVICE_TOKEN ?? '').trim() !== '') {
    deprecatedEnvWarnings.push(
      'BUTLER_FACADE_SERVICE_TOKEN 已废弃：facadeServiceToken 不再由 butler 消费，值被忽略',
    );
  }
  return {
    enabled: bool(env.BUTLER_ENABLED, false),
    // NATS 连接串：`DSH__C7__NATS__URL` 是现有部署（`deploy/k8s/23-available-set.yaml`）真正注入的名字，
    // 只看 `DSH__NATS__URL` 会让 enabled 的 Pod 悄悄回落到 127.0.0.1:4222 并 CONNECTION_REFUSED（真机抓到）。
    natsUrl: (env.BUTLER_NATS_URL ?? env.DSH__C7__NATS__URL ?? env.DSH__NATS__URL ?? 'nats://127.0.0.1:4222').trim(),
    mcpServiceToken: (env.DSH_MCP_SERVICE_TOKEN ?? '').trim(),
    tickerToken: (env.DSH_TICKER_TOKEN ?? '').trim(),
    tickerIntervalMs: posInt(env.BUTLER_TICKER_INTERVAL_MS, TICKER_INTERVAL_MS, 'BUTLER_TICKER_INTERVAL_MS'),
    maxConcurrentOrgs: posInt(env.BUTLER_MAX_CONCURRENT_ORGS, DEFAULT_MAX_CONCURRENT_ORGS, 'BUTLER_MAX_CONCURRENT_ORGS'),
    maxWakesPerHour: posInt(env.BUTLER_MAX_WAKES_PER_HOUR, DEFAULT_MAX_WAKES_PER_HOUR, 'BUTLER_MAX_WAKES_PER_HOUR'),
    maxWakeAttempts: posInt(env.BUTLER_MAX_WAKE_ATTEMPTS, DEFAULT_MAX_WAKE_ATTEMPTS, 'BUTLER_MAX_WAKE_ATTEMPTS'),
    orgAllowList: allow.length === 0 ? undefined : allow,
    selfPrincipals: csv(env.BUTLER_SELF_PRINCIPALS),
    pgUrl: (env.DSH__SESSION__PG__URL ?? '').trim(),
    pgPoolMax: posInt(env.DSH__SESSION__PG__POOLMAX, 5, 'DSH__SESSION__PG__POOLMAX'),
    tickerEnabled: bool(env.BUTLER_TICKER_ENABLED, true),
    platformUrl: (env.BUTLER_PLATFORM_URL ?? env.DSH_ARCHIVE_PLATFORM_URL ?? 'http://127.0.0.1:3100').trim(),
    internalToken: (env.DSH__ARCHIVE__INTERNALTOKEN ?? env.DSH_INTERNAL_TOKEN ?? '').trim(),
    facadeModel: (env.BUTLER_FACADE_MODEL ?? '').trim(),
    butlerAgentModel: (env.BUTLER_AGENT_MODEL ?? '').trim(),
    echoProvider: bool(env.DSH_ECHO_PROVIDER, false),
    portTimeoutMs: posInt(env.BUTLER_PORT_TIMEOUT_MS, 30_000, 'BUTLER_PORT_TIMEOUT_MS'),
    deprecatedEnvWarnings,
  };
}

/* ───────────────────────────── 运行时 ───────────────────────────── */

export interface ButlerLogger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** 连接只需要这几样（测试给假实现，生产给真 `nc`）。 */
export interface ButlerConnection {
  /** 返回 JetStream 客户端（真 `nc.jetstream()`）；具体形状由 `OrgEventPublisher` 的端口约束。 */
  jetstream(): unknown;
  jetstreamManager(): Promise<unknown>;
  drain(): Promise<void>;
  close(): Promise<void>;
}

/** 启动依赖（全部可注入 → 单测不需要真 NATS/真库）。 */
export interface ButlerRuntimeDeps {
  connectNats?: (url: string) => Promise<ButlerConnection>;
  ensureStream?: (connection: ButlerConnection) => Promise<unknown>;
  pool?: PgPoolLike;
  /**
   * I44 的唤醒执行。**没给就明确不启动 `org-wake`**（宁可不醒，也不要挂一个只烧投递次数的空 runner）。
   * 显式给定时优先；未给则由 I28a 的装配工厂按配置造生产 adapter。
   */
  wakeRunner?: WakeRunner;
  /** I28a：会话端口替身（测试用）；给了就不造 HTTP session adapter。 */
  sessionPort?: WakeSessionPort;
  /** I45b：管家绑 agent 服务；透传给 session adapter，开会话前先 ensure 专属 agent/预设。 */
  butlerAgentService?: ButlerAgentService;
  /** 唤醒循环启动器（默认 `startWakeLoop`；测试注入替身用）。**全文件只许一处调用**。 */
  wakeLoopStarter?: typeof startWakeLoop;
  deadLetterSink?: DeadLetterSink;
  logger?: ButlerLogger;
}

export type ButlerState = 'disabled' | 'starting' | 'running' | 'stopped' | 'failed';

export interface ButlerStatus {
  state: ButlerState;
  enabled: boolean;
  ticker: 'off' | 'running' | 'disabled';
  wakeLoop: 'running' | 'stopped' | 'not-assembled' | 'disabled';
  durableName: string | null;
  /** 关掉时给出**为什么**（配置缺失 / 未装配 runner），不要让人猜。 */
  reason?: string;
  error?: string;
}

const defaultLogger: ButlerLogger = {
  log: (message: string) => console.log(message),
  warn: (message: string) => console.warn(message),
  error: (message: string) => console.error(message),
};

/**
 * 管家的总装运行时。**所有副作用都在 `start()` 里，且顺序固定**：
 * 连 NATS → 建流（I30）→ 发布器/扫描器/定时器 → HTTP 控制器 → （有 runner 才）唤醒循环。
 */
export class ButlerRuntime {
  private state: ButlerState = 'disabled';
  private reason: string | undefined;
  private error: string | undefined;
  private connection: ButlerConnection | null = null;
  private scheduler: TickerScheduler | null = null;
  private tickerController: TickerController | null = null;
  private mcpController: McpController | null = null;
  private wakeLoop: WakeLoopHandle | null = null;
  /** 唤醒循环是否已停（stop() 后 status() 要如实反映，不能还报 running）。 */
  private wakeStopped = false;
  private wakeGovernor: ReturnType<typeof createWakeGovernor> | null = null;
  private startPromise: Promise<void> | null = null;
  private readonly logger: ButlerLogger;

  constructor(
    private readonly config: ButlerConfig,
    private readonly deps: ButlerRuntimeDeps = {},
  ) {
    this.logger = deps.logger ?? defaultLogger;
  }

  status(): ButlerStatus {
    return {
      state: this.state,
      enabled: this.config.enabled,
      ticker: this.scheduler === null ? (this.config.enabled ? 'off' : 'disabled') : this.scheduler.running ? 'running' : 'off',
      wakeLoop:
        this.wakeLoop === null
          ? this.config.enabled
            ? 'not-assembled'
            : 'disabled'
          : // 停完还留着句柄只为回显 durable 名，状态要如实说「已停」（真机冒烟抓到：stop 后仍报 running）
            this.wakeStopped
            ? 'stopped'
            : 'running',
      durableName: this.wakeLoop?.durableName ?? null,
      ...(this.reason === undefined ? {} : { reason: this.reason }),
      ...(this.error === undefined ? {} : { error: this.error }),
    };
  }

  /** 定时器统计（`/healthz`、演示看板直接读）。 */
  tickerStats(): unknown {
    return this.scheduler?.stats ?? null;
  }

  /**
   * 唤醒治理器（I45 的上限闸 + 死信记账）。**I44 的 runner 从这里取，不要自己 new**：
   * 两处构造会让「每小时上限」和「死信」各算各的账。未启动时为 null。
   */
  governor(): ReturnType<typeof createWakeGovernor> | null {
    return this.wakeGovernor;
  }

  /** 幂等启动：重复调用返回同一个 promise（Nest 热重启 / 冒烟重复触发都不会建出第二个消费者）。 */
  start(): Promise<void> {
    if (this.startPromise !== null) return this.startPromise;
    this.startPromise = this.startOnce().catch((error: unknown) => {
      this.state = 'failed';
      this.error = error instanceof Error ? error.message : String(error);
      this.logger.error(`[butler] 启动失败：${this.error}`);
      throw error;
    });
    return this.startPromise;
  }

  private async startOnce(): Promise<void> {
    for (const warning of this.config.deprecatedEnvWarnings ?? []) {
      this.logger.warn(`[butler] 废弃配置忽略：${warning}`);
    }
    if (!this.config.enabled) {
      this.state = 'disabled';
      this.reason = 'BUTLER_ENABLED!=true'; 
      this.logger.log('[butler] 休眠（BUTLER_ENABLED 未开启）：不连 NATS、不建流、不起定时器');
      return;
    }
    this.state = 'starting';
    if (this.config.pgUrl === '') {
      // fail-fast：没有组织库，扫描器/仓储/唤醒记账全都无从谈起，宁可起不来也不要半残运行
      throw new Error('BUTLER_ENABLED=true 但组织库连接串为空（须注入 DSH__SESSION__PG__URL）');
    }
    const pool = this.deps.pool ?? (await createDefaultPool(this.config));
    const connectNats = this.deps.connectNats ?? defaultConnectNats;
    const ensureStream = this.deps.ensureStream ?? ((connection: ButlerConnection) => ensureOrgEventsStream(connection as unknown as Pick<NatsConnection, 'jetstreamManager'>));

    /* ① 连 NATS */
    const connection = await connectNats(this.config.natsUrl);
    this.connection = connection;

    /* ② 建/对齐流——**必须在任何发布/消费之前**（否则 ticker 先 markFired、事件全落 publish-failed） */
    const stream = await ensureStream(connection);
    this.logger.log(`[butler] ${ORG_EVENTS_STREAM} 已就绪：${JSON.stringify(stream)}`);

    /* ③ 仓储与领域件 */
    const schedules = new ScheduleRepository(pool);
    const tasks = new TaskRepository(pool);
    const orgs = new OrgConfigRepository(pool);
    const wakeLog = new WakeLogRepository(pool);
    const dedupe = new ProcessedEventRepository(pool);
    const publisher = new OrgEventPublisher(() => connection.jetstream() as JetStreamPublishLike);
    const scanner = new DueScanner({ schedules, tasks, orgs });

    /* ④ ticker（I37）：手动触发永远可用；定时轮受 BUTLER_TICKER_ENABLED 管 */
    this.scheduler = new TickerScheduler(
      { scanner, publisher },
      {
        intervalMs: this.config.tickerIntervalMs,
        logger: { log: (m) => this.logger.log(m), warn: (m) => this.logger.warn(m) },
      },
    );
    if (this.config.tickerEnabled) this.scheduler.start();
    else this.logger.warn('[butler] 定时轮已关闭（BUTLER_TICKER_ENABLED=false）：只能手动 POST /v1/ticker/fire');

    this.tickerController = new TickerController({
      auth: staticTickerTokenAuth(this.config.tickerToken),
      scheduler: this.scheduler,
      onError: (error) => this.logger.warn(`[butler] ticker.fire：${error.message}`),
    });

    /* ⑤ /mcp 面（I40）：工具来自 I38/I39，组织与主体由请求头注入 */
    this.mcpController = new McpController({
      auth: staticServiceTokenAuth(this.config.mcpServiceToken),
      taskTools: new TaskTools(tasks),
      orgTools: new OrgTools(schedules, orgs),
      serverInfo: { name: 'dsh-butler', version: 'b29' },
      onError: (error) => this.logger.warn(`[butler] mcp：${error.message}`),
    });

    /* ⑥ 死信出口（I45）：默认只落库；这里接一条 error 日志，否则死信静默。
       governor 同时**暴露给 I44 的 runner**（`runtime.governor()`）——上限闸与死信记账只在这里构造一份，
       runner 里再 new 一个就会出现「两套账、两个上限」。 */
    this.wakeGovernor = createWakeGovernor(wakeLog, {
      maxPerHour: this.config.maxWakesPerHour,
      maxAttempts: this.config.maxWakeAttempts,
      sink: this.deps.deadLetterSink ?? ((record) => {
        this.logger.error(
          `[butler] 死信 org=${record.orgId} event=${record.triggerEventId} attempts=${String(record.attempts)} reason=${record.reason} lastError=${record.lastError ?? '-'}`,
        );
      }),
      onError: (error) => this.logger.warn(`[butler] 死信记账失败：${error.message}`),
    });

    /* ⑥.6 I45b：管家绑 agent 服务。测试替身 `deps.butlerAgentService` 优先；生产由本运行时按本池仓储
       自建一份（与 ScheduleRepository 等同池同口径），模型取值由服务内部四级兜底。 */
    const butlerAgentService =
      this.deps.butlerAgentService ??
      createButlerAgentService({
        agents: new IdentityRepository(pool),
        presets: new PresetRepository(pool),
        config: {
          model: this.config.butlerAgentModel,
          defaultModel: this.config.facadeModel,
          echoProvider: this.config.echoProvider,
        },
      });

    /* ⑥.5 装配生产 runner——B30-I49 起只剩 session 一面（唤醒在会话里跑一轮，结论取 stream.done.text；
       不再二次调 facade，构建 #16 的 MISSING_INPUT 根因就此消掉）。显式 `deps.wakeRunner` 优先；
       未给则按配置组装，缺内部令牌 / 管家绑 agent 服务返回 `null`，走下面的「未装配」守卫。 */
    const assembly = assembleButlerRunner({
      config: this.config,
      wakeLog,
      pool,
      ...(this.deps.sessionPort === undefined ? {} : { sessionPort: this.deps.sessionPort }),
      butlerAgentService,
    });
    const wakeRunner: WakeRunner | undefined = this.deps.wakeRunner ?? assembly?.runner;

    /* ⑦ 唤醒循环（I43）——**唯一一处** `startWakeLoop`，`org-wake` 只挂这一个消费者 */
    if (wakeRunner === undefined) {
      this.reason = 'wake-runner-not-assembled';
      this.logger.warn(
        '[butler] 唤醒循环未启动：WakeRunner 还没装配（缺 session 内部令牌或管家绑 agent 服务；' +
          '**不得**再起第二个 org-wake 消费者）。ticker 与 /mcp 已可用。',
      );
    } else {
      const starter = this.deps.wakeLoopStarter ?? startWakeLoop;
      this.wakeLoop = await starter(
        {
          name: DEFAULT_WAKE_CONSUMER_NAME,
          maxConcurrentOrgs: this.config.maxConcurrentOrgs,
          consumer: { maxDeliver: this.config.maxWakeAttempts },
          ...(this.config.orgAllowList === undefined ? {} : { orgAllowList: this.config.orgAllowList }),
          ...(this.config.selfPrincipals.length === 0 ? {} : { selfPrincipals: this.config.selfPrincipals }),
          onError: (error, context) =>
            this.logger.warn(`[butler] 唤醒循环：${error.message} org=${context.orgId ?? '-'} event=${context.eventId ?? '-'}`),
        },
        {
          connection: connection as unknown as Pick<NatsConnection, 'jetstream' | 'jetstreamManager'>,
          dedupe,
          runner: wakeRunner,
        },
      );
      this.logger.log(
        `[butler] 唤醒循环已启动 durable=${this.wakeLoop.durableName}` +
          `（每次唤醒最多试 ${String(this.config.maxWakeAttempts)} 次，每小时每 org 上限 ${String(this.config.maxWakesPerHour)} 次）`,
      );
    }

    this.state = 'running';
    this.logger.log(`[butler] 就绪 state=running ticker=${this.status().ticker} wake=${this.status().wakeLoop}`);
  }

  /** 停：定时器 → 唤醒循环 → 连接。顺序反过来会让「停了定时器还在拉」的一瞬发事件给已停的消费者。 */
  async stop(): Promise<void> {
    if (this.scheduler !== null) await this.scheduler.stop();
    if (this.wakeLoop !== null) {
      this.wakeLoop.stop();
      await this.wakeLoop.done();
      this.wakeStopped = true;
    }
    const connection = this.connection;
    this.connection = null;
    if (connection !== null) {
      await connection.drain().catch(() => connection.close());
    }
    if (this.state !== 'failed') this.state = 'stopped';
  }

  /** 给中间件用的 node 薄壳（懒建，一次一份）。 */
  handleMcpRequest(): ((req: IncomingMessage, res: ServerResponse) => void) | null {
    return this.mcpController === null ? null : createMcpNodeHandler(this.mcpController);
  }

  handleTickerRequest(): ((req: IncomingMessage, res: ServerResponse) => void) | null {
    return this.tickerController === null ? null : createTickerNodeHandler(this.tickerController);
  }
}

async function createDefaultPool(config: ButlerConfig): Promise<PgPoolLike> {
  // 与 session-binding 同款：`pg` 无类型包，require + 显式形状（不强推 @types/pg 进离线包）
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pg = require('pg') as { Pool: new (opts: Record<string, unknown>) => PgPoolLike };
  return new pg.Pool({ connectionString: config.pgUrl, max: config.pgPoolMax });
}

async function defaultConnectNats(url: string): Promise<ButlerConnection> {
  // 同上：`nats` 在 tsc 侧有类型，但这里只用最小面，显式形状免得把整包类型带进来
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nats = require('nats') as {
    connect(options: { servers: string; timeout?: number; waitOnFirstConnect?: boolean; maxReconnectAttempts?: number }): Promise<ButlerConnection>;
  };
  return nats.connect({ servers: url, timeout: 10_000, waitOnFirstConnect: true, maxReconnectAttempts: 10 });
}

/* ───────────────────────────── Nest 装配 ───────────────────────────── */

export const BUTLER_CONFIG = Symbol('BUTLER_CONFIG');
export const BUTLER_RUNTIME = Symbol('BUTLER_RUNTIME');

/**
 * 生命周期壳：启动/停止交给 `ButlerRuntime`，这里只负责在 Nest 生命周期上调用它。
 * 启动失败**不**吞：让 Pod 起不来（`BUTLER_ENABLED=true` 却连不上库/NATS 时，半残运行比 CrashLoop 更难查）。
 */
@Injectable()
export class ButlerBootstrap implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('ButlerBootstrap');

  constructor(@Inject(BUTLER_RUNTIME) private readonly runtime: ButlerRuntime) {}

  async onModuleInit(): Promise<void> {
    await this.runtime.start();
  }

  async onModuleDestroy(): Promise<void> {
    try {
      await this.runtime.stop();
      this.logger.log('butler 已停止');
    } catch (error) {
      this.logger.warn(`butler 停止时出错：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * HTTP 挂载：`/mcp` 与 `/v1/ticker/fire` 都是**框架无关控制器 + node 薄壳**，用中间件接最省事，
 * 也避免为了两个端点去改 `main.ts`（I60 的白名单）。
 * 未启用/未启动时直接 `next()`，不吞请求。
 */
@Injectable()
export class ButlerHttpMiddleware {
  constructor(@Inject(BUTLER_RUNTIME) private readonly runtime: ButlerRuntime) {}

  use(req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void): void {
    const path = (req.url ?? '').split('?')[0] ?? '';
    const mcp = path === MCP_ENDPOINT_PATH ? this.runtime.handleMcpRequest() : null;
    if (mcp !== null) {
      mcp(req, res);
      return;
    }
    const ticker = path === TICKER_FIRE_PATH ? this.runtime.handleTickerRequest() : null;
    if (ticker !== null) {
      ticker(req, res);
      return;
    }
    next();
  }
}

@Module({
  providers: [
    { provide: BUTLER_CONFIG, useFactory: (): ButlerConfig => parseButlerConfig() },
    {
      provide: BUTLER_RUNTIME,
      inject: [BUTLER_CONFIG],
      useFactory: (config: ButlerConfig): ButlerRuntime => new ButlerRuntime(config),
    },
    ButlerBootstrap,
    ButlerHttpMiddleware,
  ],
  exports: [BUTLER_CONFIG, BUTLER_RUNTIME],
})
export class ButlerModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(ButlerHttpMiddleware).forRoutes({ path: '*', method: RequestMethod.ALL });
  }
}
