import { Module } from '@nestjs/common';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { McpFragmentService } from '../mcp/fragment.js';
import { McpAuditLog } from '../mcp/audit.js';
import {
  MCP_AUDIT_LOG,
  MCP_BIND_STORE,
  MCP_TOKEN_SERVICES,
  McpModule,
} from '../mcp/mcp.module.js';
import type { McpTokenServices } from '../mcp/mcp-factory.js';
import { BindService, type SessionBindPort } from '../mcp/bind-service.js';
import type { SessionBindStore } from '../mcp/bind.js';
import { EngineModule } from '../engine/engine.module.js';
import { SessionController } from './session.controller.js';
import { SessionService } from './session.service.js';
import { BindController } from '../mcp/bind.controller.js';

@Module({
  imports: [EngineModule, McpModule],
  controllers: [SessionController, BindController],
  providers: [
    SessionService,
    {
      provide: BindService,
      inject: [
        PLATFORM_CONFIG,
        McpFragmentService,
        MCP_TOKEN_SERVICES,
        MCP_BIND_STORE,
        MCP_AUDIT_LOG,
        SessionService,
      ],
      useFactory: (
        cfg: PlatformConfig,
        fragment: McpFragmentService,
        tokens: McpTokenServices,
        store: SessionBindStore,
        audit: McpAuditLog,
        sessions: SessionService,
      ): BindService => {
        const port: SessionBindPort = {
          has: (sid) => sessions.getHandle(sid) !== undefined,
          // 平台侧无在途 turn 注册表；忙锁以桥 runner.hasActiveTurn 为准（运行时）。
          isBusy: () => false,
        };
        return new BindService(store, fragment, tokens.derived, audit, port, {
          platformAllow: cfg.mcp.bind.platformToolAllowlist,
        });
      },
    },
  ],
  exports: [SessionService, BindService],
})
export class SessionModule {}
