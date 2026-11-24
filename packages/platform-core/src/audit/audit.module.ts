import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { AuditInterceptor } from './audit.interceptor.js';
import { AuditController } from './audit.controller.js';
import { AuditService, AUDIT_POOL } from './audit.service.js';
import { AuditPruneScheduler } from './audit-prune.scheduler.js';
import { createPgPool, type PgPoolLike } from './pg-pool.js';

@Global()
@Module({
  providers: [
    {
      provide: AUDIT_POOL,
      inject: [PLATFORM_CONFIG],
      useFactory: (cfg: PlatformConfig): PgPoolLike | null =>
        cfg.audit.pg.enabled ? createPgPool(cfg.audit.pg.url, cfg.audit.pg.poolMax) : null,
    },
    AuditService,
    AuditPruneScheduler,
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
  ],
  controllers: [AuditController],
  exports: [AuditService],
})
export class AuditModule {}
