import { Module } from '@nestjs/common';
import type { PlatformConfig } from '../config/config.loader.js';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import { ENGINE_ADAPTER, EngineModule } from '../engine/engine.module.js';
import type { ArchiveStore } from './archive.types.js';
import { LocalArchiveStore } from './local-archive-store.js';
import { MinioArchiveStore } from './minio-archive-store.js';
import { WorkspaceArchiveService } from './workspace-archive.service.js';
import { ArchiveController } from './archive.controller.js';
import { ARCHIVE_INTERNAL_TOKEN, ARCHIVE_STORE } from './archive.tokens.js';

/** MinIO 启动守卫入参结构（与 config.loader 档案 store 段对齐）。 */
export interface MinioBootstrapCredentials {
  accessKey: string;
  secretKey: string;
  secretRef: string;
}

/**
 * IMP-10 启动守卫：本版运行期不解析 secretRef（部署层 Secret 注入尚未接线）。
 * - 内联 AK/SK 齐备：放行；
 * - secretRef-only：非 local 环境直接拒启，避免工厂直注空 AK/SK、首次 S3 调用才炸；
 * - local 环境 secretRef-only 仅打 WARN 占位，禁止用于生产。
 */
export function assertMinioStoreBootstrap(cfg: MinioBootstrapCredentials, env: string): void {
  const inlineCredentials = cfg.accessKey.trim() !== '' && cfg.secretKey.trim() !== '';
  const secretRefOnly = !inlineCredentials && cfg.secretRef.trim() !== '';
  if (secretRefOnly && env !== 'local') {
    throw new Error(
      'archive.store(minio) 仅配置 secretRef：本版运行期不解析 secretRef，请由部署层将 Secret 注入 ' +
        'DSH__ARCHIVE__STORE__ACCESSKEY/SECRETKEY 后启动；secretRef-only 非 local 环境拒绝启动',
    );
  }
  if (secretRefOnly) {
    console.warn('[warn] archive.store(minio) secretRef-only 占位配置：运行期不解析 secretRef，仅限 local 联调，禁止用于生产');
  }
}

/**
 * 存档模块（M2.6，段 1 本地实现 + 段 2 MinIO 实现）。
 *
 * 可调值统一由 `PLATFORM_CONFIG.archive` 注入（store 类型/本地路径/MinIO 端点凭据/字节上限/
 * 保留代数/工作区与状态根/internal token），模块自身不读 process.env；环境差异全走 config overlay
 * 与 DSH__<SECTION>__<KEY> 覆盖。store 工厂按 `archive.store.type` 选择 Local / MinIO，
 * 端口（ArchiveStore）与控制器不变。
 */
@Module({
  imports: [EngineModule],
  controllers: [ArchiveController],
  providers: [
    {
      provide: ARCHIVE_STORE,
      inject: [PLATFORM_CONFIG],
      useFactory: (config: PlatformConfig): ArchiveStore => {
        const storeCfg = config.archive.store;
        if (storeCfg.type === 'minio') {
          assertMinioStoreBootstrap(storeCfg, config.app.env);
          return new MinioArchiveStore({
            endpoint: storeCfg.endpoint,
            bucket: storeCfg.bucket,
            accessKey: storeCfg.accessKey,
            secretKey: storeCfg.secretKey,
            secretRef: storeCfg.secretRef,
            region: storeCfg.region,
            prefix: storeCfg.prefix,
          });
        }
        return new LocalArchiveStore({ root: storeCfg.localPath });
      },
    },
    {
      provide: WorkspaceArchiveService,
      inject: [ARCHIVE_STORE, PLATFORM_CONFIG, ENGINE_ADAPTER],
      useFactory: (store: ArchiveStore, config: PlatformConfig, adapter: unknown) =>
        new WorkspaceArchiveService({
          workspaceRoot: config.archive.workspaceRoot,
          stateRoot: config.archive.stateRoot,
          store,
          maxArchiveBytes: config.archive.maxArchiveBytes,
          retainedGenerations: config.archive.retainedGenerations,
          manifestSecret: config.archive.internalToken,
          // 平台 sid → 桥会话 id 别名解析；适配器未暴露该方法（mock 等）时回退原 sid。
          sessionAliasResolver: (platformSid: string): string | undefined => {
            const maybe = adapter as unknown as {
              lookupBridgeSessionId?: (sid: string) => string | undefined;
            };
            return typeof maybe.lookupBridgeSessionId === 'function'
              ? maybe.lookupBridgeSessionId(platformSid)
              : undefined;
          },
        }),
    },
    {
      provide: ARCHIVE_INTERNAL_TOKEN,
      inject: [PLATFORM_CONFIG],
      useFactory: (config: PlatformConfig) => config.archive.internalToken,
    },
  ],
  exports: [WorkspaceArchiveService, ARCHIVE_STORE],
})
export class ArchiveModule {}
