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
 *
 * 租户绑定（B35-I13）：四库 provider 与归属注册表在**装配期**钉死到部署级组织
 * （`config.org.orgId` ← `DSH__ORG__ORGID`），见 `fourLibOrgIdFromConfig` / `createFourLibProvider`。
 * 不绑的后果就是 #393 的原始故障：写入落 `org_id = NULL`，而任何真实组织的读谓词都命中不了 NULL 行。
 */
import { Global, Module } from '@nestjs/common';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { normalizeOrgId } from '../fourlib/fourlib.types.js';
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
import { createGatewayFromConfig } from './gateway-factory.js';
import type { FourLibGateway } from './ports.js';
import type { GatewayAuditSink } from './audit-sink.js';

export const FOURLIB_GATEWAY = 'FOURLIB_GATEWAY';
export const FOURLIB_SERVICE = 'FOURLIB_SERVICE';

const FOURLIB_POOL = 'FOURLIB_POOL';
const FOURLIB_PROVIDER = 'FOURLIB_PROVIDER';
const FOURLIB_OWNERSHIP = 'FOURLIB_OWNERSHIP';
const GATEWAY_AUDIT_SINK = 'GATEWAY_AUDIT_SINK';

/**
 * 四库租户来源（B35-I13）：`PlatformConfig.org.orgId`，即 `DSH__ORG__ORGID`。
 *
 * 为什么选**部署级**而不是请求级：
 * - 本模块的 provider 是 Nest 单例，`useFactory` 在容器启动时执行一次，装配期**拿不到请求上下文**
 *   （没有 `REQUEST` scope，`FourLibService` / `FourLibGateway` 也都是单例）；
 * - 要按请求取组织，得让请求 orgId 从鉴权中间件一路透传到 `ScopeContext`（identity/* / gateway 控制器），
 *   这些都不在本条白名单内；
 * - 与 org 面同源同键：`org/org.module.ts` 的 `readOrgAuthEnv` 读的就是 `DSH__ORG__ORGID`，
 *   部署清单 `deploy/platform-core/01-config.yaml` 里配的是单值 `"org-a"` —— 一个部署 = 一个组织，
 *   装配层绑定与请求层判定用的是**同一个事实来源**，不会出现"授权按 org-a、存储按 NULL"的错位。
 *
 * 空串/纯空白 → null（未配置组织），由 `requirePgOrgId` 在 PG 模式下 fail-closed。
 */
export function fourLibOrgIdFromConfig(config: PlatformConfig): string | null {
  return normalizeOrgId(config.org.orgId);
}

/** PG 模式（生产路径）下没组织就拒绝装配：见 `createFourLibProvider` 注释。 */
function requirePgOrgId(orgId: string | null): string {
  if (orgId === null) {
    throw new Error(
      'fourlib.pg.enabled=true 但 DSH__ORG__ORGID 为空：四库写入会落 NULL 组织空间（任何真实组织都读不到自己的数据），拒绝启动（fail-closed）',
    );
  }
  return orgId;
}

/**
 * 装配四库 provider 并绑定组织。
 *
 * fail-closed 口径：PG 模式下 orgId 为空直接抛错，不允许"起来但写进 NULL 组织"——
 * 那正是 #393 描述的故障形态，隔离照旧成立，但谁都读不到自己写的数据。
 * 内存 provider 是本地/mock 形态（不落库、进程内可见），允许不绑定组织；
 * 但仍把 orgId 传下去，让本地与生产的租户口径一致（`orgId: 'org-a'` 时本地也只读写 org-a）。
 */
export function createFourLibProvider(pool: PgPoolLike | null, orgId: string | null): FourLibProvider {
  if (pool === null) return new MemoryFourLibProvider({ orgId });
  return new PgFourLibProvider(pool, { orgId: requirePgOrgId(orgId) });
}

/**
 * 归属注册表同口径装配：必须与 provider 绑同一个组织。
 *
 * 否则登记写 `org_id = NULL`、断言的 `findAssistant` 却按 org-a 查，生产上所有写入都会被判成
 * "未登记/跨组织"——归属闸门从"拦越权"退化成"谁都拦"。
 */
export function createOwnershipRegistry(pool: PgPoolLike | null, orgId: string | null): OwnershipRegistry {
  if (pool === null) return new MemoryOwnershipRegistry();
  return new PgOwnershipRegistry(pool, { orgId: requirePgOrgId(orgId) });
}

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
      inject: [FOURLIB_POOL, PLATFORM_CONFIG],
      useFactory: (pool: PgPoolLike | null, config: PlatformConfig): FourLibProvider =>
        createFourLibProvider(pool, fourLibOrgIdFromConfig(config)),
    },
    {
      provide: FOURLIB_OWNERSHIP,
      inject: [FOURLIB_POOL, PLATFORM_CONFIG],
      useFactory: (pool: PgPoolLike | null, config: PlatformConfig): OwnershipRegistry =>
        createOwnershipRegistry(pool, fourLibOrgIdFromConfig(config)),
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
        createGatewayFromConfig(config, fourlib, { auditSink: sink }),
    },
  ],
  exports: [FOURLIB_GATEWAY, FOURLIB_SERVICE],
})
export class GatewayModule {}
