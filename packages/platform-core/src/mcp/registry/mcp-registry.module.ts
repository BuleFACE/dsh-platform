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
 */

import {
  Inject,
  Injectable,
  Module,
  RequestMethod,
  type MiddlewareConsumer,
  type NestModule,
} from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  InMemoryMcpRegistryRepository,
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

@Module({
  providers: [
    {
      provide: MCP_REGISTRY_REPOSITORY,
      useFactory: (): McpRegistryRepository => new InMemoryMcpRegistryRepository(),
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
  ],
  exports: [MCP_REGISTRY_REPOSITORY, MCP_CONNECTION_TESTER, MCP_REGISTRY_CONTROLLER],
})
export class McpRegistryModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // 与 PluginModule 同款：全路径挂一个「不匹配就 next()」的中间件，不为两条路径去改 main.ts。
    consumer.apply(McpRegistryHttpMiddleware).forRoutes({ path: '*', method: RequestMethod.ALL });
  }
}
