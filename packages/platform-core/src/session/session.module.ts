import { Inject, Injectable, Logger, Module, OnModuleInit, Optional } from '@nestjs/common';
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
import { SessionController, PlatformSessionController } from './session.controller.js';
import { SessionService } from './session.service.js';
import { BindController } from '../mcp/bind.controller.js';
import {
  SESSION_BINDING_REPO,
  SessionBindingRepository,
  createSessionPgPool,
} from './session-binding.js';
import {
  NatsSessionKvStore,
  SessionKvProjector,
} from './session-projector.js';

/**
 * 序4 · DP-4：PG 支撑的会话归属仓储 provider（休眠优先）。
 * 仅当环境变量 DSH__SESSION__PG__URL 非空时创建真实连接池；否则返回 undefined，
 * 消费方（SessionService / C7Authorizer）以 @Optional() 注入并回退现有进程内行为。
 * 连接串不写死；未走 config 模块以保持本批最小改动面（promote 到 config schema 为后续项）。
 */
function createSessionBindingRepo(): SessionBindingRepository | undefined {
  const url = process.env.DSH__SESSION__PG__URL?.trim();
  if (!url) return undefined;
  const rawPoolMax = Number(process.env.DSH__SESSION__PG__POOLMAX ?? '5');
  const poolMax = Number.isFinite(rawPoolMax) && rawPoolMax > 0 ? rawPoolMax : 5;
  return new SessionBindingRepository(createSessionPgPool(url, poolMax));
}

/**
 * 序6-c①：SESSION_KV_PROJECTOR 布线（休眠优先，env 激活）。
 * 仅当 DSH__SESSION__KV__PROJECTOR=true 且 PG 仓储存在时创建；NATS 地址/桶名走环境变量，
 * 缺省 nats://127.0.0.1:4222 / dsh_session_headers。未激活时返回 undefined，全链路零副作用。
 */
export const SESSION_KV_PROJECTOR = Symbol('SESSION_KV_PROJECTOR');

async function createSessionKvProjector(
  repo: SessionBindingRepository | undefined,
): Promise<SessionKvProjector | undefined> {
  const enabled = (process.env.DSH__SESSION__KV__PROJECTOR || '').trim() === 'true';
  if (!enabled || !repo) return undefined;
  const url = (process.env.DSH__SESSION__KV__NATSURL || 'nats://127.0.0.1:4222').trim();
  const bucket = (process.env.DSH__SESSION__KV__BUCKET || 'dsh_session_headers').trim();
  const kv = await NatsSessionKvStore.create(url, bucket);
  return new SessionKvProjector(repo, kv);
}

/**
 * 序6-c①：启动时全量重建（restart 后从 PG 真相源重投影）。
 * 休眠时仅记录一行日志；激活时 rebuildAll 逐个走 CAS（同/更新版本自动跳过，幂等）。
 */
@Injectable()
export class SessionKvProjectorBootstrap implements OnModuleInit {
  private readonly log = new Logger(SessionKvProjectorBootstrap.name);

  constructor(
    @Optional()
    @Inject(SESSION_KV_PROJECTOR)
    private readonly projector?: SessionKvProjector,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!this.projector) {
      this.log.log('序6-c① KV 投影器休眠（DSH__SESSION__KV__PROJECTOR 未启用或 PG 仓储缺失）');
      return;
    }
    const result = await this.projector.rebuildAll();
    this.log.log(
      `序6-c① 启动全量重建完成 projected=${result.projected} skipped=${result.skipped}（CAS 仅更大 sourceVersion 覆盖）`,
    );
  }
}

@Module({
  imports: [EngineModule, McpModule],
  controllers: [SessionController, BindController, PlatformSessionController],
  providers: [
    {
      provide: SESSION_BINDING_REPO,
      useFactory: createSessionBindingRepo,
    },
    {
      provide: SESSION_KV_PROJECTOR,
      inject: [SESSION_BINDING_REPO],
      useFactory: createSessionKvProjector,
    },
    SessionKvProjectorBootstrap,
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
  exports: [SessionService, BindService, SESSION_BINDING_REPO, SESSION_KV_PROJECTOR],
})
export class SessionModule {}
