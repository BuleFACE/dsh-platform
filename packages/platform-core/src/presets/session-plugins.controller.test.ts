import { describe, expect, it } from 'vitest';
import { BadRequestException, ConflictException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { PlatformConfig } from '../config/config.loader.js';
import type { SessionService } from '../session/session.service.js';
import { BindError } from '../mcp/bind-service.js';
import type { SessionBindRecord } from '../mcp/bind.js';
import { PresetError } from './preset-registry.service.js';
import { PluginToggleService } from './plugin-toggle.service.js';
import { SessionPluginsController } from './session-plugins.controller.js';

const INTERNAL = 'internal-secret';

const RECORD: SessionBindRecord = {
  sessionId: 's-1',
  principal: 'u1',
  plugins: [
    {
      pluginId: 'agent-memory',
      server: 'agent-memory',
      tokenRef: 'mcp:hub:agent-memory',
      allowedTools: ['memory.write'],
      tokenId: 'der-1',
      lazy: true,
      timeout: 5000,
      boundAt: '2026-11-25T00:00:00.000Z',
    },
  ],
  patchGeneration: 2,
  boundAt: '2026-11-25T00:00:00.000Z',
};

function makeConfig(): PlatformConfig {
  return {
    archive: { internalToken: INTERNAL },
  } as unknown as PlatformConfig;
}

function makeHarness(overrides: { record?: SessionBindRecord | undefined; toggle?: PluginToggleService } = {}) {
  const bindService = { getRecord: () => overrides.record } as unknown as import('../mcp/bind-service.js').BindService;
  const convCalls: Array<[string, string]> = [];
  const sessions = {
    listHandlesByPrincipal: (principal: string) =>
      principal === 'u1' || principal === 'user:u1'
        ? [{ sessionId: 's-1', userId: 'user:u1', status: 'active', createdAt: '2026-11-25T00:00:00.000Z' }]
        : [],
    getSessionByConversation: (conversationId: string, principal: string) => {
      convCalls.push([conversationId, principal]);
      const principalOk = principal === 'u1' || principal === 'user:u1';
      return conversationId === 'c-1' && principalOk ? 's-1' : undefined;
    },
    getHandle: () => ({ sessionId: 's-1' }),
  } as unknown as SessionService;
  const toggle =
    overrides.toggle ??
    ({ toggle: () => ({ record: RECORD, entries: [] }) } as unknown as PluginToggleService);
  const controller = new SessionPluginsController(makeConfig(), sessions, bindService, toggle);
  return { controller, bindService, sessions, convCalls };
}

describe('SessionPluginsController 鉴权（X-Internal-Token）', () => {
  it('无头 / 错误令牌 → 401', () => {
    const { controller } = makeHarness();
    expect(() => controller.listMine(undefined, 'u1')).toThrow(UnauthorizedException);
    expect(() => controller.listMine('wrong', 'u1')).toThrow(UnauthorizedException);
  });

  it('mine 缺少 X-DSH-Principal → 400 INVALID_PRINCIPAL', () => {
    const { controller } = makeHarness();
    expect(() => controller.listMine(INTERNAL, undefined)).toThrow(BadRequestException);
    expect(() => controller.listMine(INTERNAL, '')).toThrow(BadRequestException);
  });
});

describe('SessionPluginsController 只读接口', () => {
  it('GET /v1/sessions/mine 返回当前主体会话及绑定摘要（裸 id）', () => {
    const { controller } = makeHarness({ record: RECORD });
    const result = controller.listMine(INTERNAL, 'u1');
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      sessionId: 's-1',
      principal: 'user:u1',
      patchGeneration: 2,
      plugins: RECORD.plugins,
    });
  });

  it('GET /v1/sessions/mine 主体前缀写法 user:<id> 同样命中', () => {
    const { controller } = makeHarness({ record: RECORD });
    const bare = controller.listMine(INTERNAL, 'u1');
    const prefixed = controller.listMine(INTERNAL, 'user:u1');
    expect(bare.sessions).toHaveLength(1);
    expect(prefixed.sessions).toHaveLength(1);
  });

  it('GET /v1/conversations/:cid/session 未知映射 → sessionId:null', () => {
    const { controller } = makeHarness();
    const result = controller.getByConversation(INTERNAL, 'u1', 'c-9');
    expect(result).toEqual({ sessionId: null, plugins: [] });
  });

  it('GET /v1/conversations/:cid/session 缺 X-DSH-Principal → 400 INVALID_PRINCIPAL', () => {
    const { controller } = makeHarness();
    expect(() => controller.getByConversation(INTERNAL, undefined, 'c-1')).toThrow(BadRequestException);
  });

  it('GET /v1/conversations/:cid/session 已知映射（裸 id / user:<id>）→ 回填 sessionId 与插件', () => {
    const { controller } = makeHarness({ record: RECORD });
    const bare = controller.getByConversation(INTERNAL, 'u1', 'c-1');
    expect(bare.sessionId).toBe('s-1');
    expect(bare.plugins).toHaveLength(1);
    const prefixed = controller.getByConversation(INTERNAL, 'user:u1', 'c-1');
    expect(prefixed.sessionId).toBe('s-1');
  });

  it('GET /v1/conversations/:cid/session 跨主体 → sessionId:null，不回别人的 sid', () => {
    const { controller, convCalls } = makeHarness({ record: RECORD });
    const result = controller.getByConversation(INTERNAL, 'u2', 'c-1');
    expect(result).toEqual({ sessionId: null, plugins: [] });
    expect(convCalls).toContainEqual(['c-1', 'u2']);
  });

  it('GET /v1/sessions/:sid/plugins 无记录 → 404 SESSION_NOT_FOUND', () => {
    const { controller } = makeHarness({ record: undefined });
    expect(() => controller.inspect(INTERNAL, 's-9')).toThrow(NotFoundException);
  });

  it('GET /v1/sessions/:sid/plugins 返回绑定快照', () => {
    const { controller } = makeHarness({ record: RECORD });
    const result = controller.inspect(INTERNAL, 's-1');
    expect(result).toMatchObject({ sessionId: 's-1', patchGeneration: 2, plugins: RECORD.plugins });
  });
});

describe('SessionPluginsController POST 启停', () => {
  it('成功：返回最新记录与 patchGeneration', async () => {
    const { controller } = makeHarness({ record: RECORD });
    const result = await controller.toggle(INTERNAL, 's-1', {
      principal: 'u1',
      plugins: [{ pluginId: 'agent-memory', enabled: true }],
    });
    expect(result.patchGeneration).toBe(2);
    expect(result.plugins).toHaveLength(1);
  });

  it('BindError 409 → 409；PresetError 404 → 404', async () => {
    const busyToggle = {
      toggle: () => {
        throw new BindError(409, 'SESSION_BUSY', '在途 turn');
      },
    } as unknown as PluginToggleService;
    const busy = makeHarness({ toggle: busyToggle });
    await expect(
      busy.controller.toggle(INTERNAL, 's-1', { principal: 'u1', plugins: [] }),
    ).rejects.toBeInstanceOf(ConflictException);

    const missingToggle = {
      toggle: () => {
        throw new PresetError(404, 'PLUGIN_NOT_FOUND', '插件不存在');
      },
    } as unknown as PluginToggleService;
    const missing = makeHarness({ toggle: missingToggle });
    await expect(
      missing.controller.toggle(INTERNAL, 's-1', { principal: 'u1', plugins: [] }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

