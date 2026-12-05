import { describe, expect, it } from 'vitest';
import {
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { PlatformConfig } from '../config/config.loader.js';
import type { Preset } from '../org/preset.repository.js';
import type { MountRuntime } from './mount.runtime.js';
import { InternalPresetController } from './internal-preset.controller.js';

const INTERNAL_TOKEN = 'internal-secret-123';
const FACADE_KEY = 'facade-key-abc';

function makeConfig(): PlatformConfig {
  return { archive: { internalToken: INTERNAL_TOKEN } } as unknown as PlatformConfig;
}

const MANIFEST = {
  systemPrompt: '你是管家',
  model: 'qwen-flash',
  mcp: [{ name: 'kb', url: 'http://kb.local' }],
  tools: ['read'],
};

const PRESET: Preset = {
  presetId: 'ps_test1',
  name: 'default-butler',
  orgId: 'org-a',
  version: 2,
  manifest: MANIFEST,
  status: 'published',
  publishedAt: '2026-12-06T00:00:00.000Z',
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
};

interface FakeRepo {
  get: (presetId: string) => Promise<Preset | null>;
  calls: string[];
}

function makeRepository(lookup: (presetId: string) => Preset | null): FakeRepo {
  const calls: string[] = [];
  return {
    calls,
    async get(presetId: string) {
      calls.push(presetId);
      return lookup(presetId);
    },
  };
}

function makeController(runtime: MountRuntime): InternalPresetController {
  return new InternalPresetController(makeConfig(), runtime);
}

describe('InternalPresetController · 内部读预设口（B30-I21）', () => {
  it.each([
    ['缺头', undefined],
    ['空串', ''],
    ['错值', 'wrong-secret'],
    ['多段/空白', 'two words token'],
    ['facade apiKey 不得充当内部令牌', FACADE_KEY],
  ])('%s → 401 fail-closed，且不调仓储', async (_label, token) => {
    const repo = makeRepository(() => PRESET);
    const controller = makeController({ presetRepository: repo } as unknown as MountRuntime);
    await expect(controller.read(token, 'ps_test1')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(repo.calls).toHaveLength(0);
  });

  it('正确内部令牌 → 200 形状，manifest 与库里一致（原样不裁剪）', async () => {
    const repo = makeRepository(() => PRESET);
    const controller = makeController({ presetRepository: repo } as unknown as MountRuntime);

    const body = await controller.read(INTERNAL_TOKEN, 'ps_test1');

    expect(body).toEqual({
      presetId: PRESET.presetId,
      name: PRESET.name,
      orgId: PRESET.orgId,
      state: PRESET.status,
      manifest: MANIFEST,
    });
    // manifest 必须是库里那份对象的原样回带（深相等，不重排、不裁剪字段）。
    expect(body.manifest).toStrictEqual(PRESET.manifest);
    expect(repo.calls).toEqual(['ps_test1']);
  });

  it('预设不存在 → 404 PRESET_NOT_FOUND（错误码沿用既有预设端点）', async () => {
    const repo = makeRepository(() => null);
    const controller = makeController({ presetRepository: repo } as unknown as MountRuntime);

    let error: unknown;
    await controller.read(INTERNAL_TOKEN, 'ps_missing').catch((caught) => {
      error = caught;
    });
    expect(error).toBeInstanceOf(NotFoundException);
    const response = (error as NotFoundException).getResponse() as { error: { code: string } };
    expect(response.error.code).toBe('PRESET_NOT_FOUND');
    expect(repo.calls).toEqual(['ps_missing']);
  });

  it('PG 休眠（仓储未装配）→ 503 UPSTREAM_UNAVAILABLE', async () => {
    const controller = makeController({} as unknown as MountRuntime);
    await expect(controller.read(INTERNAL_TOKEN, 'ps_test1')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
