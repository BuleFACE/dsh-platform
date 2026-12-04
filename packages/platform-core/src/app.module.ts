import { Module } from '@nestjs/common';
import { AdminModule } from './admin/admin.module.js';
import { ArchiveModule } from './archive/archive.module.js';
import { AuditModule } from './audit/audit.module.js';
import { ButlerModule } from './butler/butler.module.js';
import { C7Module } from './c7/c7.module.js';
import { ConfigModule } from './config/config.module.js';
import { EngineModule } from './engine/engine.module.js';
import { FacadeController } from './facade/facade.controller.js';
import { GatewayModule } from './gateway/gateway.module.js';
import { HealthController } from './health/health.controller.js';
import { McpModule } from './mcp/mcp.module.js';
import { MountModule } from './mount/mount.module.js';
import { SessionModule } from './session/session.module.js';

/**
 * B29-`I18-挂载` 起，四组框架无关控制器终于连到 server 上（都是中间件，不是 `@Controller`）：
 *   `/v1/orgs/*` `/v1/presets*` `/v1/tasks*` `/v1/agents` `/v1/auth/*`  ← `MountModule`
 *   `/mcp` `/v1/ticker/fire`                                            ← `ButlerModule`（I46）
 *
 * 两个中间件路径互不重叠，且都是"不匹配就 `next()`"，所以先后顺序不影响行为。
 * **刻意不 import `OrgModule` / `IdentityModule`**：它们的 provider 会各自再建一套运行时与连接池，
 * 与 `createMountRuntime()` 里的那份重复；挂载只认 mount 运行时这一份真相。
 */
@Module({
  imports: [
    ConfigModule,
    EngineModule,
    AuditModule,
    SessionModule,
    ArchiveModule,
    GatewayModule,
    McpModule,
    AdminModule,
    C7Module,
    MountModule,
    ButlerModule,
  ],
  controllers: [HealthController, FacadeController],
})
export class AppModule {}
