/**
 * B32-I13 · MCP 登记模块（段 1 装配）。
 *
 * 分工：仓储端口与测试连接端口在此注册；控制器 + node 薄壳用**模块自挂中间件**接到
 * `/v1/mcp/servers*`（与 B32-I12 `PluginModule`、I46 `ButlerModule` 同款）。
 *
 * B33-I03 修复：此前本模块只注册了仓储/测试端口 provider，`createMcpRegistryNodeHandler`
 * 写好却没有任何中间件把它 `apply` 上去，导致 `POST /v1/mcp/servers` 落进 Express 默认
 * 404 `Cannot POST ...`。本条补上控制器 provider 与中间件挂载。
 *
 * 段 1 口径：
 *   - 仓储为内存实现；PG 表结构与迁移归后续 issue。
 *   - 测试连接适配器为 deferred 占位：真实 MCP `initialize` + `tools/list` 客户端
 *     归集成段装配；未装配时 test 回 `MCP_TEST_CONNECT_FAILED`，不伪造成功。
 *
 * B39-I01（本条）：仓储 provider 由 `createMcpRegistryRepository(env)` 决定——
 *   - 注入了 `DSH__MCP__PG__URL` → `PgMcpRegistryRepository`（`mcp_server` 表，DDL 见 `migrations/schema.ts`）；
 *   - 没注入 → `InMemoryMcpRegistryRepository`（本地 / e2e 形态，重启即丢，**不是**生产形态）。
 * 端口 `McpRegistryRepository` 与控制器**一个字都没动**：接线只换这一处 provider。
 * 迁移 runner 接入**不在本条**（归 `B39-debt-03`）：表必须先由那条 issue 建好，再注入该键。
 */

import {
  Inject,
  Injectable,
  Logger,
  Module,
  RequestMethod,
  type MiddlewareConsumer,
  type NestModule,
} from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { createPgPool, type PgPoolLike } from '../../audit/pg-pool.js';
import {
  InMemoryMcpRegistryRepository,
  PgMcpRegistryRepository,
  type McpRegistryRepository,
} from './mcp-registry.repository.js';
import {
  McpRegistryController,
  McpTestConnectError,
  staticMcpTokenAuth,
  createMcpRegistryNodeHandler,
  MCP_REGISTRY_PATH_PREFIX,
  type McpConnectionTester,
  type McpSubject,
  type McpTestSuccess,
} from './mcp-registry.controller.js';

export const MCP_REGISTRY_REPOSITORY = 'MCP_REGISTRY_REPOSITORY';
export const MCP_CONNECTION_TESTER = 'MCP_CONNECTION_TESTER';
/** 控制器 DI token（中间件按此注入薄壳）。 */
export const MCP_REGISTRY_CONTROLLER = 'MCP_REGISTRY_CONTROLLER';

/* ───────────────────────────── 配置 ───────────────────────────── */

export interface McpRegistryModuleConfig {
  /** `/v1/mcp/servers` 的服务令牌（未配置即 401，fail-closed）。 */
  serviceToken: string;
}

function pick(env: Record<string, string | undefined>, names: string[]): string {
  for (const name of names) {
    const value = (env[name] ?? '').trim();
    if (value !== '') return value;
  }
  return '';
}

/**
 * 读环境变量（纯函数，便于单测钉默认值）。与 `PluginModule` 同一套兜底键名：
 * 未配置即空串，静态令牌鉴权一律 401，不区分失败原因。
 */
export function parseMcpRegistryConfig(env: Record<string, string | undefined> = process.env): McpRegistryModuleConfig {
  return {
    serviceToken: pick(env, ['DSH_MCP_SERVICE_TOKEN', 'DSH_PLUGIN_SERVICE_TOKEN', 'DSH__ARCHIVE__INTERNALTOKEN', 'DSH_INTERNAL_TOKEN']),
  };
}

/** 占位适配器：真实连接客户端归集成段；这里不连进程、不引 MCP SDK 运行时依赖。 */
class DeferredMcpConnectionTester implements McpConnectionTester {
  async test(): Promise<McpTestSuccess> {
    throw new McpTestConnectError('真实 MCP 连接适配器未装配（归集成段）');
  }
}

/* ───────────────────────────── 仓储装配（B39-I01） ───────────────────────────── */

export interface McpRegistryPersistenceConfig {
  /** PG 连接串；空串 = 不启用 PG（回落内存实现）。 */
  url: string;
  poolMax: number;
}

function readPoolMax(env: Record<string, string | undefined>): number {
  const raw = Number(
    (env.DSH__MCP__PG__POOLMAX ?? '').trim() || (env.DSH__SESSION__PG__POOLMAX ?? '').trim() || '5',
  );
  return Number.isFinite(raw) && raw > 0 ? raw : 5;
}

/**
 * 持久化配置（纯函数，便于单测钉默认值）。
 *
 * **只认 `DSH__MCP__PG__URL`，故意不回落 `DSH__SESSION__PG__URL`**——两条理由都是「别静默坏掉」：
 *   1) `mcp_server` 表要等 `B39-debt-03` 接上迁移 runner 才存在；若部署已有 session PG 就自动切 PG，
 *      合并当天 `/v1/mcp/servers` 会从 201 变 500（B35「合入 ≠ 可达」的反向形态）。
 *   2) e2e / 单测机器上常有 session PG：自动回落会让「不连 PG 的用例」忽真忽假。
 * 故启用条件是一次**显式注入**：先建表（debt-03），再给本键。池上限仍可回落 session 的配置。
 */
export function parseMcpRegistryPersistenceConfig(
  env: Record<string, string | undefined> = process.env,
): McpRegistryPersistenceConfig {
  return {
    url: (env.DSH__MCP__PG__URL ?? '').trim(),
    poolMax: readPoolMax(env),
  };
}

/**
 * 仓储装配：有连接串走 PG，否则内存。
 *
 * 为什么返回端口而不是具体类：控制器只依赖 `McpRegistryRepository`，两实现互换是装配细节，
 * 换回内存就是回滚（issue #451「回滚」一节）。
 * 建池函数可注入（测试不连真库），默认复用 `audit/pg-pool.ts` 的既有池，不在本模块自建连接。
 */
export function createMcpRegistryRepository(
  env: Record<string, string | undefined> = process.env,
  deps: { createPool?: (connectionString: string, poolMax: number) => PgPoolLike; now?: () => number } = {},
): McpRegistryRepository {
  const config = parseMcpRegistryPersistenceConfig(env);
  if (config.url === '') return new InMemoryMcpRegistryRepository(deps.now ?? Date.now);
  const pool = (deps.createPool ?? createPgPool)(config.url, config.poolMax);
  return new PgMcpRegistryRepository(pool, deps.now ?? Date.now);
}

/* ───────────────────────────── HTTP 挂载 ───────────────────────────── */

/** 只认 `/v1/mcp/servers` 及其子路径（目录边界；`/v1/mcp/serversfoo` 不吞，交给别人 `next()`）。 */
export function isMcpRegistryPath(path: string): boolean {
  return path === MCP_REGISTRY_PATH_PREFIX || path.startsWith(`${MCP_REGISTRY_PATH_PREFIX}/`);
}

@Injectable()
export class McpRegistryHttpMiddleware {
  constructor(@Inject(MCP_REGISTRY_CONTROLLER) private readonly controller: McpRegistryController) {}

  use(req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void): void {
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (!isMcpRegistryPath(path)) {
      next();
      return;
    }
    createMcpRegistryNodeHandler(this.controller)(req, res);
  }
}

/* ───────────────────────────── Nest 装配 ───────────────────────────── */

const STATIC_SUBJECT: McpSubject = { uid: 'service:mcp', scopes: ['mcp:rw'], typ: 'service' };

/** 装配期一行日志：用的是 PG 还是内存，起服务时就能看见（不靠猜表建没建）。 */
@Injectable()
export class McpRegistryBootstrap {
  private readonly log = new Logger(McpRegistryBootstrap.name);

  constructor(@Inject(MCP_REGISTRY_REPOSITORY) private readonly repository: McpRegistryRepository) {}

  onModuleInit(): void {
    const backend = this.repository instanceof PgMcpRegistryRepository ? 'PG（mcp_server）' : '内存（重启即丢）';
    this.log.log(`MCP 连接登记仓储：${backend}`);
  }
}

@Module({
  providers: [
    {
      provide: MCP_REGISTRY_REPOSITORY,
      // 持久化配置只从 env 读（与 `parseMcpRegistryConfig` 同一手法）：`McpRegistryModule` 也被
      // e2e 测试独立 import（不带 `PLATFORM_CONFIG`），注入配置树会把这个模块变成「必须整机装配」。
      useFactory: (): McpRegistryRepository => createMcpRegistryRepository(),
    },
    { provide: MCP_CONNECTION_TESTER, useFactory: (): McpConnectionTester => new DeferredMcpConnectionTester() },
    {
      provide: MCP_REGISTRY_CONTROLLER,
      inject: [MCP_REGISTRY_REPOSITORY, MCP_CONNECTION_TESTER],
      useFactory: (repository: McpRegistryRepository, tester: McpConnectionTester): McpRegistryController => {
        const config = parseMcpRegistryConfig();
        return new McpRegistryController({
          auth: staticMcpTokenAuth({ token: config.serviceToken, subject: STATIC_SUBJECT }),
          repository,
          tester,
        });
      },
    },
    McpRegistryHttpMiddleware,
    McpRegistryBootstrap,
  ],
  exports: [MCP_REGISTRY_REPOSITORY, MCP_CONNECTION_TESTER, MCP_REGISTRY_CONTROLLER],
})
export class McpRegistryModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // 与 PluginModule 同款：全路径挂一个「不匹配就 next()」的中间件，不为两条路径去改 main.ts。
    consumer.apply(McpRegistryHttpMiddleware).forRoutes({ path: '*', method: RequestMethod.ALL });
  }
}
