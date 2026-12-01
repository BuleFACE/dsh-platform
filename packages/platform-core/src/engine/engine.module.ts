import { Inject, Module } from '@nestjs/common';
import { MockEngineAdapter, type EngineAdapter } from '@dsh/shared';
import { AuditService } from '../audit/audit.service.js';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { DshBridgeAdapter } from './dsh-bridge.adapter.js';
import { createResolver } from './resolver.js';
import { AuditingResolver } from './resolver-audit.js';

export const ENGINE_ADAPTER = 'ENGINE_ADAPTER';

/**
 * 适配器模式（engine.adapter: mock | dsh-bridge）与解析模式
 * （engine.resolver: static | scheduler）正交，全部由配置驱动，代码零改动切换。
 * scheduler 解析器外层包审计包装，记录 allocate/release 调度调用。
 */
export function createEngineAdapter(config: PlatformConfig, audit?: AuditService): EngineAdapter {
  const baseResolver = createResolver({
    resolver: config.engine.resolver,
    baseUrl: config.engine.baseUrl,
    schedulerUrl: config.engine.schedulerUrl,
    schedulerToken: config.engine.schedulerToken,
    timeoutMs: config.engine.timeoutMs,
    restoreRetryIntervalMs: config.archive.restoreRetryIntervalMs,
    restoreMaxAttempts: config.archive.restoreMaxAttempts,
  });
  const resolver =
    config.engine.resolver === 'scheduler' && audit ? new AuditingResolver(baseResolver, audit) : baseResolver;

  switch (config.engine.adapter) {
    case 'mock':
      return new MockEngineAdapter({ delayMs: 15 });
    case 'dsh-bridge':
      return new DshBridgeAdapter(
        {
          baseUrl: config.engine.baseUrl,
          timeoutMs: config.engine.timeoutMs,
          idleTimeoutMs: config.engine.stream.idleTimeoutMs,
          workspaceRoot: config.engine.workspaceRoot,
          // 预设下推（dormant 缺省空串＝不传）；非空时 open body 增 agentPreset，桥侧走薄驱动预设通道
          agentPresetDefault: config.engine.agentPresetDefault,
          paths: config.engine.paths,
          // 桥内部端点令牌与平台 archive.internalToken 同源注入（契约 §3.1 / §3.8），不新造鉴权。
          internalToken: config.archive.internalToken,
        },
        resolver,
      );
    default:
      throw new Error(`未知 engine.adapter：${config.engine.adapter}`);
  }
}

@Module({
  providers: [
    {
      provide: ENGINE_ADAPTER,
      inject: [PLATFORM_CONFIG, AuditService],
      useFactory: (cfg: PlatformConfig, audit: AuditService) => createEngineAdapter(cfg, audit),
    },
  ],
  exports: [ENGINE_ADAPTER],
})
export class EngineModule {
  constructor(@Inject(ENGINE_ADAPTER) readonly adapter: EngineAdapter) {}
}
