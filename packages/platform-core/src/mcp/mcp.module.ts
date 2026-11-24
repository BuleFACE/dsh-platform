import { Module } from '@nestjs/common';
import type { PlatformConfig } from '../config/config.loader.js';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import { McpFragmentService } from './fragment.js';
import {
  createFragmentService,
  createMcpTokenServices,
  type McpTokenServices,
} from './mcp-factory.js';
import { SessionBindStore } from './bind.js';

/** 令牌服务聚合 DI token。 */
export const MCP_TOKEN_SERVICES = 'MCP_TOKEN_SERVICES';
/** 会话绑定记录库存 DI token。 */
export const MCP_BIND_STORE = 'MCP_BIND_STORE';

/**
 * MCP 模块（片段验签/nonce 一次性消费 + 主/派生令牌联动）。
 *
 * 说明：按评审边界，本模块**不修改 `app.module.ts`**；由最终集成阶段统一注册，
 * 避免与四库线接线冲突。片段服务的 nonce 持久化路径取 `config.archive.stateRoot`，
 * 工厂不在代码内硬编码绝对路径。
 */
@Module({
  providers: [
    {
      provide: McpFragmentService,
      inject: [PLATFORM_CONFIG],
      useFactory: (config: PlatformConfig): McpFragmentService =>
        createFragmentService(config.mcp, config.archive.stateRoot),
    },
    {
      provide: MCP_TOKEN_SERVICES,
      inject: [PLATFORM_CONFIG],
      useFactory: (config: PlatformConfig): McpTokenServices => createMcpTokenServices(config.mcp),
    },
    { provide: MCP_BIND_STORE, useFactory: (): SessionBindStore => new SessionBindStore() },
  ],
  exports: [McpFragmentService, MCP_TOKEN_SERVICES, MCP_BIND_STORE],
})
export class McpModule {}
