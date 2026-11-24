import { Module } from '@nestjs/common';
import { AdminModule } from './admin/admin.module.js';
import { ArchiveModule } from './archive/archive.module.js';
import { AuditModule } from './audit/audit.module.js';
import { ConfigModule } from './config/config.module.js';
import { EngineModule } from './engine/engine.module.js';
import { FacadeController } from './facade/facade.controller.js';
import { GatewayModule } from './gateway/gateway.module.js';
import { HealthController } from './health/health.controller.js';
import { McpModule } from './mcp/mcp.module.js';
import { SessionModule } from './session/session.module.js';
import { PresetModule } from './presets/preset.module.js';

@Module({
  imports: [ConfigModule, EngineModule, AuditModule, SessionModule, ArchiveModule, GatewayModule, McpModule, AdminModule, PresetModule],
  controllers: [HealthController, FacadeController],
})
export class AppModule {}
