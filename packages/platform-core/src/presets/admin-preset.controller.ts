/**
 * 管理侧预设 / 插件接口（契约 §2.2，沿用 `X-Admin-Token` + `assertAdminToken`，fail-closed）。
 *
 * - `GET   /admin/presets`                  全量预设（含 disabled）；
 * - `POST  /admin/presets`                  新增；presetId 冲突 409；
 * - `PUT   /admin/presets/:presetId`        局部更新；不存在 404；
 * - `DELETE /admin/presets/:presetId`       删除；不存在 404；
 * - `POST  /admin/plugins/:pluginId/state`  翻转全局启停；状态变化写审计。
 *
 * 一期限制：增改为进程内覆盖层，**重启回落 yaml**；持久化需另立方案（不新表、不改 loader 语义）。
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
} from '@nestjs/common';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { assertAdminToken } from '../admin/admin-auth.js';
import { PresetError, PresetRegistryService } from './preset-registry.service.js';
import type { PluginStateInput, PresetAdminInput } from './preset.types.js';

function toHttp(error: PresetError): NotFoundException | ConflictException | BadRequestException | ForbiddenException {
  const body = { error: { code: error.code, message: error.message } };
  switch (error.status) {
    case 400:
      return new BadRequestException(body);
    case 403:
      return new ForbiddenException(body);
    case 404:
      return new NotFoundException(body);
    case 409:
      return new ConflictException(body);
    default:
      return new BadRequestException(body);
  }
}

@Controller()
export class AdminPresetController {
  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    private readonly registry: PresetRegistryService,
  ) {}

  private guard(token: string | undefined): void {
    assertAdminToken(token, this.config.audit.adminToken);
  }

  /** 全量预设（含 disabled / 覆盖层状态）。 */
  @Get('admin/presets')
  listAdmin(@Headers('x-admin-token') token: string | undefined) {
    this.guard(token);
    return { presets: this.registry.listAdminPresets() };
  }

  /** 新增预设；id 冲突 409。 */
  @Post('admin/presets')
  async create(@Headers('x-admin-token') token: string | undefined, @Body() body: PresetAdminInput) {
    this.guard(token);
    try {
      const preset = this.registry.adminCreate(body ?? {});
      return { preset };
    } catch (err) {
      if (err instanceof PresetError) throw toHttp(err);
      throw err;
    }
  }

  /** 局部更新；不存在 404。 */
  @Put('admin/presets/:presetId')
  async update(
    @Headers('x-admin-token') token: string | undefined,
    @Param('presetId') presetId: string,
    @Body() body: PresetAdminInput,
  ) {
    this.guard(token);
    try {
      const preset = this.registry.adminUpdate(presetId.trim(), body ?? {});
      return { preset };
    } catch (err) {
      if (err instanceof PresetError) throw toHttp(err);
      throw err;
    }
  }

  /** 删除；不存在 404。 */
  @Delete('admin/presets/:presetId')
  async remove(@Headers('x-admin-token') token: string | undefined, @Param('presetId') presetId: string) {
    this.guard(token);
    try {
      this.registry.adminDelete(presetId.trim());
      return { presetId: presetId.trim(), deleted: true };
    } catch (err) {
      if (err instanceof PresetError) throw toHttp(err);
      throw err;
    }
  }

  /** 翻转插件全局启停；注册表未知 404；状态变化写审计。 */
  @Post('admin/plugins/:pluginId/state')
  async setPluginState(
    @Headers('x-admin-token') token: string | undefined,
    @Param('pluginId') pluginId: string,
    @Body() body: PluginStateInput,
  ) {
    this.guard(token);
    if (typeof body?.globallyEnabled !== 'boolean') {
      throw new BadRequestException({ error: { code: 'INVALID_BODY', message: 'globallyEnabled 必须为布尔值' } });
    }
    try {
      const plugin = this.registry.setPluginState(pluginId.trim(), body.globallyEnabled);
      return { plugin };
    } catch (err) {
      if (err instanceof PresetError) throw toHttp(err);
      throw err;
    }
  }
}
