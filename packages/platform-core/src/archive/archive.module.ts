import { Module } from '@nestjs/common';
import type { PlatformConfig } from '../config/config.loader.js';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import { LocalArchiveStore } from './local-archive-store.js';
import { WorkspaceArchiveService } from './workspace-archive.service.js';
import { ArchiveController } from './archive.controller.js';
import { ARCHIVE_INTERNAL_TOKEN } from './archive.tokens.js';

/**
 * 存档模块（M2.6，段 1）。
 *
 * 可调值统一由 `PLATFORM_CONFIG.archive` 注入（store 类型/本地路径/字节上限/保留代数/
 * 工作区与状态根/internal token），模块自身不读 process.env；环境差异全走 config overlay
 * 与 DSH__<SECTION>__<KEY> 覆盖。段 2 接 MinIO 时：替换 LocalArchiveStore 为远端实现，
 * 端口与控制器不变。
 */
@Module({
  controllers: [ArchiveController],
  providers: [
    {
      provide: LocalArchiveStore,
      inject: [PLATFORM_CONFIG],
      useFactory: (config: PlatformConfig) =>
        new LocalArchiveStore({ root: config.archive.store.localPath }),
    },
    {
      provide: WorkspaceArchiveService,
      inject: [LocalArchiveStore, PLATFORM_CONFIG],
      useFactory: (store: LocalArchiveStore, config: PlatformConfig) =>
        new WorkspaceArchiveService({
          workspaceRoot: config.archive.workspaceRoot,
          stateRoot: config.archive.stateRoot,
          store,
          maxArchiveBytes: config.archive.maxArchiveBytes,
          retainedGenerations: config.archive.retainedGenerations,
        }),
    },
    {
      provide: ARCHIVE_INTERNAL_TOKEN,
      inject: [PLATFORM_CONFIG],
      useFactory: (config: PlatformConfig) => config.archive.internalToken,
    },
  ],
  exports: [WorkspaceArchiveService, LocalArchiveStore],
})
export class ArchiveModule {}
