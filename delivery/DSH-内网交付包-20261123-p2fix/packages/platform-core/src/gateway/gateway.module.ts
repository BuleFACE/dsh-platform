/**
 * 四库网关模块（BLK-4 / BLK-5 / IMP-5 / IMP-6）。
 *
 * 真实装配：
 * - fourlib 存储底座按 `config.fourlib.pg.enabled` 选择 PG provider 或内存 provider；
 * - 归属注册表同路径选择 PG / 内存实现，注入 FourLibService 做组装侧 + 写入侧归属断言；
 * - mnemon 客户端按 `config.gateway` 装配（endpoint 留空为 no-op 通路）；
 * - 越界召回命中经审计 sink 下沉 AuditService（未装配审计时 no-op）。
 *
 * 模块自身不读 process.env、不硬编码地址/端口/凭据；环境差异全走 config overlay 与
 * DSH__<SECTION>__<KEY> 覆盖。MCP 模块不在本模块接线。
 */
import { Global, Module } from '@nestjs/common';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { MemoryFourLibProvider } from '../fourlib/memory-provider.js';
import { PgFourLibProvider } from '../fourlib/pg-provider.js';
import {
  MemoryOwnershipRegistry,
  type OwnershipRegistry,
} from '../fourlib/ownership.js';
import { PgOwnershipRegistry } from '../fourlib/pg-ownership.js';
import { createFourLibPgPool, type PgPoolLike } from '../fourlib/pg-pool.js';
import type { FourLibProvider } from '../fourlib/provider.js';
import { FourLibService } from '../fourlib/fourlib.service.js';
import { AuditService } from '../audit/audit.service.js';
import { createMnemonClient } from './gateway-factory.js';
import { createGateway } from './gateway.js';
import type { FourLibGateway } from './ports.js';
import type { GatewayAuditSink } from './audit-sink.js';

export const FOURLIB_GATEWAY = 'FOURLIB_GATEWAY';
export const FOURLIB_SERVICE = 'FOURLIB_SERVICE';

const FOURLIB_POOL = 'FOURLIB_POOL';
const FOURLIB_PROVIDER = 'FOURLIB_PROVIDER';
const FOURLIB_OWNERSHIP = 'FOURLIB_OWNERSHIP';
const GATEWAY_AUDIT_SINK = 'GATEWAY_AUDIT_SINK';

@Global()
@Module({
  providers: [
    {
      provide: FOURLIB_POOL,
      inject: [PLATFORM_CONFIG],
      useFactory: (config: PlatformConfig): PgPoolLike | null => {
        if (!config.fourlib.pg.enabled) return null;
        const url = config.fourlib.pg.url.trim();
        if (!url) {
          throw new Error(
            'fourlib.pg.enabled=true 但未注入 DSH__FOURLIB__PG__URL：生产禁止回落内存 provider（fail-closed）',
          );
        }
        return createFourLibPgPool(url, config.fourlib.pg.poolMax);
      },
    },
    {
      provide: FOURLIB_PROVIDER,
      inject: [FOURLIB_POOL],
      useFactory: (pool: PgPoolLike | null): FourLibProvider =>
        pool ? new PgFourLibProvider(pool) : new MemoryFourLibProvider(),
    },
    {
      provide: FOURLIB_OWNERSHIP,
      inject: [FOURLIB_POOL],
      useFactory: (pool: PgPoolLike | null): OwnershipRegistry =>
        pool ? new PgOwnershipRegistry(pool) : new MemoryOwnershipRegistry(),
    },
    {
      provide: FOURLIB_SERVICE,
      inject: [FOURLIB_PROVIDER, FOURLIB_OWNERSHIP],
      useFactory: (provider: FourLibProvider, ownership: OwnershipRegistry) =>
        new FourLibService(provider, { ownership }),
    },
    {
      provide: GATEWAY_AUDIT_SINK,
      inject: [AuditService],
      useFactory: (audit: AuditService): GatewayAuditSink => ({
        record: (record) =>
          audit.record({
            actor: record.actor,
            scope: record.scope,
            action: record.action,
            resourceType: record.resourceType,
            resourceId: record.resourceId,
            status: record.status,
            payload: record.payload,
          }),
      }),
    },
    {
      provide: FOURLIB_GATEWAY,
      inject: [FOURLIB_SERVICE, PLATFORM_CONFIG, GATEWAY_AUDIT_SINK],
      useFactory: (fourlib: FourLibService, config: PlatformConfig, sink: GatewayAuditSink): FourLibGateway =>
        createGateway({
          fourlib,
          mnemon: createMnemonClient(config.gateway),
          auditSink: sink,
        }),
    },
  ],
  exports: [FOURLIB_GATEWAY, FOURLIB_SERVICE],
})
export class GatewayModule {}
