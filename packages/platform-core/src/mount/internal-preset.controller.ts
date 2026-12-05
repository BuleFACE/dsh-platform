/**
 * B30-I21 · 内部读预设口（仅供引擎桥使用，不对外）。
 *
 * 起因：I18 返工留的洞——桥 `presetResolver` 有注入缝但生产没接线，带预设的会话在生产装配下
 * 会直接 `PRESET_NOT_FOUND`。桥手里只有 `X-Internal-Token` 与平台地址、没有服务账号令牌，
 * 所以平台侧开一条内部读口把预设（含 `manifest` 原文）回给桥。
 *
 * 鉴权与 `internal/sessions` **同一套**：`PLATFORM_CONFIG.archive.internalToken`，常量时间比较，
 * 空配置 / 缺头 / 空串 / 多段空白一律 fail-closed 401；绝不复用 `facade.apiKey`（两套凭据分离）。
 *
 * 仓储复用 mount 运行时那一份 org 仓储（`createMountRuntime()` 装配的唯一 PG 真相源），
 * 不再自建池；PG 未配置（休眠）时回 503。
 */

import { timingSafeEqual } from 'node:crypto';
import {
  Controller,
  Get,
  Headers,
  Inject,
  NotFoundException,
  Param,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { MOUNT_RUNTIME, type MountRuntime } from './mount.runtime.js';

/**
 * 常量时间比较；配置内部令牌为空时 fail-closed 返回 false。
 * 与 `session/session.controller.ts` 的守卫逐字同源（派单纪律：照抄既有守卫，不自创鉴权）。
 */
function safeTokenEqual(provided: string | undefined, expected: string): boolean {
  if (!expected || provided === undefined || provided === '') return false;
  if (/\s/.test(provided)) return false; // 多段/空白一律拒绝
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * `GET /internal/presets/:presetId`：读预设单条（含 `manifest` 原文）。
 * 出参 `state` 即仓储 `status`（`draft` / `published`）；`manifest` 原样回，不裁剪、不改结构。
 */
@Controller('internal/presets')
export class InternalPresetController {
  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    @Inject(MOUNT_RUNTIME) private readonly runtime: MountRuntime,
  ) {}

  @Get(':presetId')
  async read(
    @Headers('x-internal-token') token: string | undefined,
    @Param('presetId') presetId: string,
  ): Promise<{ presetId: string; name: string; orgId: string | null; state: string; manifest: Record<string, unknown> }> {
    this.assertInternalToken(token);

    const repository = this.runtime.presetRepository;
    if (repository === undefined) {
      throw new ServiceUnavailableException({
        error: { code: 'UPSTREAM_UNAVAILABLE', message: '预设仓储不可用（PG 未配置）' },
      });
    }

    const preset = await repository.get(presetId);
    if (preset === null) {
      // 错误码沿用既有预设端点 `PRESET_NOT_FOUND`，信封走 §1.3 既有风格。
      throw new NotFoundException({
        error: { code: 'PRESET_NOT_FOUND', message: `预设不存在（${presetId}）` },
      });
    }

    return {
      presetId: preset.presetId,
      name: preset.name,
      orgId: preset.orgId,
      state: preset.status,
      manifest: preset.manifest,
    };
  }

  private assertInternalToken(provided: string | undefined): void {
    if (!safeTokenEqual(provided, this.config.archive.internalToken)) {
      throw new UnauthorizedException({ error: { code: 'UNAUTHORIZED', message: '无效的内部令牌' } });
    }
  }
}
