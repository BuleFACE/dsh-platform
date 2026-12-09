import { Module } from '@nestjs/common';
import { AdminModule } from './admin/admin.module.js';
import { BootstrapModule } from './bootstrap/bootstrap.module.js';
import { ArchiveModule } from './archive/archive.module.js';
import { AuditModule } from './audit/audit.module.js';
import { ButlerModule } from './butler/butler.module.js';
import { C7Module } from './c7/c7.module.js';
import { CommandsModule } from './commands/commands.module.js';
import { ConfigModule } from './config/config.module.js';
import { EngineModule } from './engine/engine.module.js';
import { FacadeController } from './facade/facade.controller.js';
import { GatewayModule } from './gateway/gateway.module.js';
import { HealthController } from './health/health.controller.js';
import { McpModule } from './mcp/mcp.module.js';
import { MountModule } from './mount/mount.module.js';
import { EventsModule } from './org/events/events.module.js';
import { PluginModule } from './plugin/plugin.module.js';
import { SessionModule } from './session/session.module.js';

/**
 * B29-`I18-挂载` 起，五组框架无关控制器连到 server 上（都是中间件，不是 `@Controller`）：
 *
 * | 路径 | 由谁接 |
 * |---|---|
 * | `/v1/orgs/*` `/v1/presets*` `/v1/tasks*` `/v1/agents` `/v1/auth/*` `/v1/bootstrap` | `MountModule`（I28/I18-挂载；bootstrap 端点复用挂载运行时仓储，`BootstrapModule` 只导出端点 token） |
 * | `/v1/events` | `EventsModule`（I35，模块自己 `apply` 中间件） |
 * | `/mcp` `/v1/ticker/fire` | `ButlerModule`（I46） |
 *
 * 三个中间件路径**互不重叠**，且都是"不匹配就 `next()`"，所以先后顺序不改变行为；
 * 但顺序仍按**挂载面从窄到宽**排（Mount → Events → Butler），这样日志里中间件链的顺序
 * 与 `src/mount/route-table.ts` 的 `MOUNT_PATHS` 声明顺序读起来是同一件事。
 *
 * **刻意不 import `OrgModule` / `IdentityModule`**：它们的 provider 会各自再建一套运行时与连接池，
 * 与 `createMountRuntime()` 里的那份重复；挂载只认 mount 运行时这一份真相。
 * `EventsModule` 不在此列——它是**独立**的运行时（自己的 NATS 连接、自己的静态令牌），
 * 不被 mount 复刻，所以必须在这里注册（I60 之前它是个没插上的插头）。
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
    BootstrapModule,
    EventsModule,
    ButlerModule,
    // B33-I08：命令化门面（turns 202 + commandId / commands 查询；flag 默认 off，legacy 通道不动）
    CommandsModule,
    // B32-I12：插件登记（`/v1/plugins*` 由模块自己的中间件接，见 plugin.module.ts）
    PluginModule,
  ],
  controllers: [HealthController, FacadeController],
})
export class AppModule {}
