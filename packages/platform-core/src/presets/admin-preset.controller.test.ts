import { describe, expect, it } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { PlatformConfig } from '../config/config.loader.js';
import { PresetError, PresetRegistryService } from './preset-registry.service.js';
import { AdminPresetController } from './admin-preset.controller.js';

const ADMIN = 'admin-secret';

function makeConfig(adminToken: string = ADMIN): PlatformConfig {
  return { audit: { adminToken } } as unknown as PlatformConfig;
}

function makeRegistry(stub: Partial<Record<keyof PresetRegistryService, unknown>> = {}): PresetRegistryService {
  return {
    listAdminPresets: () => [],
    adminCreate: (body: unknown) => body,
    adminUpdate: () => ({}),
    adminDelete: () => undefined,
    setPluginState: () => ({}),
    ...stub,
  } as unknown as PresetRegistryService;
}

describe('AdminPresetController 鉴权（X-Admin-Token，fail-closed）', () => {
  it('无头 / 错误令牌 → 401', () => {
    const controller = new AdminPresetController(makeConfig(), makeRegistry());
    expect(() => controller.listAdmin(undefined)).toThrow(UnauthorizedException);
    expect(() => controller.listAdmin('wrong')).toThrow(UnauthorizedException);
  });

  it('配置 adminToken 为空时 fail-closed：任意头一律 401', () => {
    const controller = new AdminPresetController(makeConfig(''), makeRegistry());
    expect(() => controller.listAdmin(undefined)).toThrow(UnauthorizedException);
    expect(() => controller.listAdmin('anything')).toThrow(UnauthorizedException);
  });

  it('正确令牌放行清单查询', () => {
    const controller = new AdminPresetController(
      makeConfig(),
      makeRegistry({ listAdminPresets: () => [{ presetId: 'general' }] }),
    );
    expect(controller.listAdmin(ADMIN).presets).toHaveLength(1);
  });
});

describe('AdminPresetController 预设 CRUD 错误映射', () => {
  it('POST 冲突 → 409 PRESET_CONFLICT', async () => {
    const registry = makeRegistry({
      adminCreate: () => {
        throw new PresetError(409, 'PRESET_CONFLICT', '预设已存在：general');
      },
    });
    const controller = new AdminPresetController(makeConfig(), registry);
    await expect(controller.create(ADMIN, { presetId: 'general' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('PUT 不存在 → 404 PRESET_NOT_FOUND', async () => {
    const registry = makeRegistry({
      adminUpdate: () => {
        throw new PresetError(404, 'PRESET_NOT_FOUND', '预设不存在：missing');
      },
    });
    const controller = new AdminPresetController(makeConfig(), registry);
    await expect(controller.update(ADMIN, 'missing', { name: 'x' })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('DELETE 不存在 → 404 PRESET_NOT_FOUND', async () => {
    const registry = makeRegistry({
      adminDelete: () => {
        throw new PresetError(404, 'PRESET_NOT_FOUND', '预设不存在：missing');
      },
    });
    const controller = new AdminPresetController(makeConfig(), registry);
    await expect(controller.remove(ADMIN, 'missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('POST 插件状态：未知插件 → 404；globallyEnabled 非布尔 → 400', async () => {
    const registry = makeRegistry({
      setPluginState: () => {
        throw new PresetError(404, 'PLUGIN_NOT_FOUND', '插件不存在：nope');
      },
    });
    const controller = new AdminPresetController(makeConfig(), registry);
    await expect(controller.setPluginState(ADMIN, 'nope', { globallyEnabled: false })).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      controller.setPluginState(ADMIN, 'mcp-hub', { globallyEnabled: 'yes' as unknown as boolean }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
