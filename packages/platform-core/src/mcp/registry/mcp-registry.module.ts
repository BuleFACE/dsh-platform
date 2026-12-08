/**
 * B32-I13 · MCP 登记模块（段 1 装配）。
 *
 * 分工：仓储端口与测试连接端口在此注册；控制器由后续集成段接进挂载运行时
 * （本条不改 `app.module.ts` / `mount.runtime.ts`，那两条线的归属见台账串行对）。
 *
 * 段 1 口径：
 *   - 仓储为内存实现；PG 表结构与迁移归后续 issue。
 *   - 测试连接适配器为 deferred 占位：真实 MCP `initialize` + `tools/list` 客户端
 *     归集成段装配；未装配时 test 回 `MCP_TEST_CONNECT_FAILED`，不伪造成功。
 */

import { Module } from '@nestjs/common';
import {
  InMemoryMcpRegistryRepository,
  type McpRegistryRepository,
} from './mcp-registry.repository.js';
import {
  McpTestConnectError,
  type McpConnectionTester,
  type McpTestSuccess,
} from './mcp-registry.controller.js';

export const MCP_REGISTRY_REPOSITORY = 'MCP_REGISTRY_REPOSITORY';
export const MCP_CONNECTION_TESTER = 'MCP_CONNECTION_TESTER';

/** 占位适配器：真实连接客户端归集成段；这里不连进程、不引 MCP SDK 运行时依赖。 */
class DeferredMcpConnectionTester implements McpConnectionTester {
  async test(): Promise<McpTestSuccess> {
    throw new McpTestConnectError('真实 MCP 连接适配器未装配（归集成段）');
  }
}

@Module({
  providers: [
    {
      provide: MCP_REGISTRY_REPOSITORY,
      useFactory: (): McpRegistryRepository => new InMemoryMcpRegistryRepository(),
    },
    { provide: MCP_CONNECTION_TESTER, useFactory: (): McpConnectionTester => new DeferredMcpConnectionTester() },
  ],
  exports: [MCP_REGISTRY_REPOSITORY, MCP_CONNECTION_TESTER],
})
export class McpRegistryModule {}
