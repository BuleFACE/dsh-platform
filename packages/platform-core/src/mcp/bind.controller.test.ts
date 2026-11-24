import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { EngineAdapter, SessionHandle } from '@dsh/shared';
import type { PlatformConfig } from '../config/config.loader.js';
import { BindError, BindService } from './bind-service.js';
import type { BindRequestEntry, SessionBindRecord } from './bind.js';
import { BindController } from './bind.controller.js';
import type { SessionService } from '../session/session.service.js';

const INTERNAL_TOKEN = 'internal-secret-123';

function makeConfig(): PlatformConfig {
  return { archive: { internalToken: INTERNAL_TOKEN } } as unknown as PlatformConfig;
}

const RECORD: SessionBindRecord = {
  sessionId: 's-1',
  principal: 'u1',
  plugins: [
    {
      pluginId: 'p-dsh',
      server: 'mcp-hub',
      tokenRef: 'mcp:hub:weknora-key',
      tokenId: 'dt-abc',
      allowedTools: ['read', 'search'],
      lazy: true,
      timeout: 5000,
      boundAt: new Date().toISOString(),
    },
  ],
  patchGeneration: 1,
  boundAt: new Date().toISOString(),
};

function makeService(impl: Partial<Record<'bind' | 'getRecord', unknown>> = {}): BindService {
  return {
    bind: impl.bind ?? (() => RECORD),
    getRecord: impl.getRecord ?? (() => RECORD),
  } as unknown as BindService;
}

describe('BindController 鉴权与错误映射', () => {
  it.each([
    ['缺头', undefined],
    ['空串', ''],
    ['错值', 'wrong-secret'],
    ['多段/空白', 'two words token'],
  ])('bind %s → 401 fail-closed', async (_label, token) => {
    const controller = new BindController(makeConfig(), makeService());
    await expect(
      controller.bind(token, 's-1', { principal: 'u1', entries: [] }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('正确内部令牌：bind 200 返回绑定视图（不含明文）', async () => {
    const controller = new BindController(makeConfig(), makeService());
    const body = await controller.bind(INTERNAL_TOKEN, 's-1', {
      principal: 'u1',
      entries: [],
    });
    expect(body.sessionId).toBe('s-1');
    expect(body.patchGeneration).toBe(1);
    expect(body.plugins[0]?.tokenId).toBe('dt-abc');
  });

  it.each([
    [400, 'INVALID_BODY', BadRequestException],
    [403, 'FORBIDDEN_TOOL', ForbiddenException],
    [404, 'SESSION_NOT_FOUND', NotFoundException],
    [409, 'SESSION_BUSY', ConflictException],
  ])('BindError %i %s → 对应 HTTP 异常', async (status, code, ExCtor) => {
    const service = makeService({
      bind: () => {
        throw new BindError(status as number, code as string, '演示错误');
      },
    });
    const controller = new BindController(makeConfig(), service);
    await expect(
      controller.bind(INTERNAL_TOKEN, 's-1', { principal: 'u1', entries: [] }),
    ).rejects.toBeInstanceOf(ExCtor);
  });

  it('GET inspect：已绑定返回视图；未绑定 404', async () => {
    const found = new BindController(makeConfig(), makeService());
    const view = found.inspect(INTERNAL_TOKEN, 's-1');
    expect(view.sessionId).toBe('s-1');

    const missing = new BindController(
      makeConfig(),
      makeService({ getRecord: () => undefined }),
    );
    expect(() => missing.inspect(INTERNAL_TOKEN, 's-404')).toThrow(NotFoundException);
  });

  it('CR-012：本地绑定成功后下推桥，bindSession 收到 principal 与原始 entries', async () => {
    const handle: SessionHandle = {
      sessionId: 's-1',
      engineRef: 'mock://s-1',
      userId: 'u1',
      status: 'ready',
      createdAt: new Date().toISOString(),
    };
    const pushed: Array<{ principal: string; entries: BindRequestEntry[] }> = [];
    const adapter = {
      async bindSession(_h: SessionHandle, principal: string, entries: BindRequestEntry[]) {
        pushed.push({ principal, entries });
      },
    } as unknown as EngineAdapter;
    const sessions = { getHandle: () => handle } as unknown as SessionService;
    const controller = new BindController(makeConfig(), makeService(), sessions, adapter);

    const entries: BindRequestEntry[] = [
      {
        pluginId: 'p-dsh',
        fragment: {
          pluginId: 'p-dsh',
          fragment: {
            endpoint: 'mcp-hub',
            tokenRef: 'mcp:hub:weknora-key',
            allowedTools: ['read'],
            lazy: true,
            timeout: 5000,
            nonce: 'n1',
            expiresAt: Date.now() + 60_000,
            principal: 'u1',
          },
          signature: 'sig',
        },
        token: 'dt-1',
        requestedTools: ['search'],
      },
    ];
    const body = await controller.bind(INTERNAL_TOKEN, 's-1', { principal: 'u1', entries });

    expect(body.sessionId).toBe('s-1');
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.principal).toBe('u1');
    expect(pushed[0]?.entries).toBe(entries);
  });

  it('CR-012：桥推送失败不阻断本地绑定响应，落 error 日志不静默', async () => {
    const handle: SessionHandle = {
      sessionId: 's-1',
      engineRef: 'mock://s-1',
      userId: 'u1',
      status: 'ready',
      createdAt: new Date().toISOString(),
    };
    const adapter = {
      async bindSession() {
        throw new Error('bridge 500');
      },
    } as unknown as EngineAdapter;
    const sessions = { getHandle: () => handle } as unknown as SessionService;
    const controller = new BindController(makeConfig(), makeService(), sessions, adapter);

    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const body = await controller.bind(INTERNAL_TOKEN, 's-1', { principal: 'u1', entries: [] });
    expect(body.patchGeneration).toBe(1); // 本地记录仍返回成功
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
