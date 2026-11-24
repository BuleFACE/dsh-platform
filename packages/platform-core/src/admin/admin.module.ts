import { Module } from '@nestjs/common';
import { SessionModule } from '../session/session.module.js';
import { McpModule } from '../mcp/mcp.module.js';
import { EngineModule } from '../engine/engine.module.js';
import { AdminController } from './admin.controller.js';
import { RuntimeAdminService } from './runtime-admin.service.js';

/**
 * 平台管理端模块：聚合运行时快照/强制回收、四库台账、MCP 绑定与令牌台账。
 * 数据全部来自既有模块装配（SessionService / McpModule / GatewayModule 四库服务），
 * 不另起数据库连接、不另起调度器/MCPHub 客户端。
 */
@Module({
  imports: [SessionModule, McpModule, EngineModule],
  controllers: [AdminController],
  providers: [RuntimeAdminService],
})
export class AdminModule {}
