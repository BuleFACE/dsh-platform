/**
 * B32-I09 · bootstrap 模块（Nest 薄壳）。
 *
 * 分工与 `IdentityModule` / `MountModule` 同款：**装配全在 `createMountRuntime()` 纯函数里**，
 * 本文件只做 Nest 才能做的事——拿 DI 值、导出端点 token。
 *
 * 关键口径：**不自建连接池**。引导面复用 `MountRuntime` 装配的那份 org / identity 仓储
 * （单池真相，见 `app.module.ts` 头注）；本模块只从 `MOUNT_RUNTIME` 取已装配好的引导端点。
 * 端点自身的休眠 / fail-closed 判断在控制器里（未配引导令牌 → 403）。
 */

import { Inject, Logger, Module, type OnModuleInit } from '@nestjs/common';
import { MountModule } from '../mount/mount.module.js';
import { MOUNT_RUNTIME, type MountRuntime } from '../mount/mount.runtime.js';
import {
  BOOTSTRAP_PATH,
  type BootstrapEndpoint,
  type BootstrapHttpResponse,
} from './bootstrap.controller.js';

export const BOOTSTRAP_CONTROLLER = 'BOOTSTRAP_CONTROLLER';

function dormantBootstrapEndpoint(): BootstrapEndpoint {
  return {
    async handleHttp() {
      const response: BootstrapHttpResponse = {
        status: 403,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          error: { code: 'FORBIDDEN', message: '引导面不可用：挂载运行时未装配引导端点', details: { endpoint: BOOTSTRAP_PATH } },
        }),
      };
      return response;
    },
  };
}

@Module({
  imports: [MountModule],
  providers: [
    {
      provide: BOOTSTRAP_CONTROLLER,
      inject: [MOUNT_RUNTIME],
      useFactory: (runtime: MountRuntime): BootstrapEndpoint =>
        runtime.bootstrapController ?? dormantBootstrapEndpoint(),
    },
  ],
  exports: [BOOTSTRAP_CONTROLLER],
})
export class BootstrapModule implements OnModuleInit {
  private readonly log = new Logger(BootstrapModule.name);

  constructor(@Inject(BOOTSTRAP_CONTROLLER) private readonly endpoint: BootstrapEndpoint) {}

  onModuleInit(): void {
    this.log.log(`bootstrap 模块已装配：${BOOTSTRAP_PATH}（引导令牌未配置时 fail-closed 403）`);
  }
}
