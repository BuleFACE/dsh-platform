import { describe, expect, it } from 'vitest';
import {
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { SessionHandle } from '@dsh/shared';
import type { PlatformConfig } from '../config/config.loader.js';
import type { SessionService } from './session.service.js';
import { SessionController, PlatformSessionController } from './session.controller.js';
import { SessionRegistryError } from './session.service.js';
import type { SessionRegistryEntry, SessionState } from './session-binding.js';

const INTERNAL_TOKEN = 'internal-secret-123';
const FACADE_KEY = 'facade-key-abc';

function makeConfig(): PlatformConfig {
  return {
    archive: { internalToken: INTERNAL_TOKEN },
  } as unknown as PlatformConfig;
}

interface SessionCalls {
  open: Array<Record<string, unknown>>;
  close: string[];
  stream: string[];
}

function makeSessions(): { sessions: SessionService; calls: SessionCalls } {
  const calls: SessionCalls = { open: [], close: [], stream: [] };
  const sessions = {
    async open(request: { userId: string }) {
      calls.open.push(request);
      return {
        sessionId: 's-1',
        engineRef: 'mock://engine/s-1',
        userId: request.userId,
        status: 'ready' as const,
        createdAt: new Date().toISOString(),
      };
    },
    async close(sessionId: string) {
      calls.close.push(sessionId);
    },
    async *stream(sessionId: string) {
      calls.stream.push(sessionId);
      yield { type: 'stream.done', sessionId, finishReason: 'stop' as const };
    },
  } as unknown as SessionService;
  return { sessions, calls };
}

describe('SessionController 内部令牌鉴权（BLK-1）', () => {
  it.each([
    ['缺头', undefined],
    ['空串', ''],
    ['错值', 'wrong-secret'],
    ['多段/空白', 'two words token'],
    ['facade apiKey 不得充当内部令牌', FACADE_KEY],
  ])('open %s → 401 fail-closed', async (_label, token) => {
    const { sessions, calls } = makeSessions();
    const controller = new SessionController(makeConfig(), sessions);
    await expect(controller.open(token, { userId: 'u' })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(calls.open).toHaveLength(0);
  });

  it.each([
    ['缺头', undefined],
    ['空串', ''],
    ['错值', 'wrong-secret'],
    ['多段/空白', 'two words token'],
    ['facade apiKey 不得充当内部令牌', FACADE_KEY],
  ])('close %s → 401 fail-closed', async (_label, token) => {
    const { sessions, calls } = makeSessions();
    const controller = new SessionController(makeConfig(), sessions);
    await expect(controller.close(token, 's-1')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(calls.close).toHaveLength(0);
  });

  it.each([
    ['缺头', undefined],
    ['空串', ''],
    ['错值', 'wrong-secret'],
    ['多段/空白', 'two words token'],
    ['facade apiKey 不得充当内部令牌', FACADE_KEY],
  ])('turns %s → 401 fail-closed', async (_label, token) => {
    const { sessions, calls } = makeSessions();
    const controller = new SessionController(makeConfig(), sessions);
    const res = { setHeader: () => undefined, write: () => true, end: () => undefined };
    await expect(controller.turn(token, 's-1', { messages: [] }, res)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(calls.stream).toHaveLength(0);
  });

  it('正确内部令牌：open 放行并登记会话', async () => {
    const { sessions, calls } = makeSessions();
    const controller = new SessionController(makeConfig(), sessions);
    const handle = await controller.open(INTERNAL_TOKEN, { userId: 'u-1' });
    expect(handle.sessionId).toBe('s-1');
    expect(calls.open).toHaveLength(1);
  });

  it('正确内部令牌：close 放行（reason 走 query，不依赖请求体）', async () => {
    const { sessions, calls } = makeSessions();
    const controller = new SessionController(makeConfig(), sessions);
    await controller.close(INTERNAL_TOKEN, 's-1', 'client-request');
    expect(calls.close).toEqual(['s-1']);
  });

  it('正确内部令牌：turns 放行并把事件写入 NDJSON 响应', async () => {
    const { sessions, calls } = makeSessions();
    const controller = new SessionController(makeConfig(), sessions);
    const lines: string[] = [];
    const res = {
      setHeader: () => undefined,
      write: (chunk: string) => {
        lines.push(chunk);
        return true;
      },
      end: () => undefined,
    };
    await controller.turn(INTERNAL_TOKEN, 's-1', { messages: [] }, res);
    expect(calls.stream).toEqual(['s-1']);
    expect(lines.some((l) => l.includes('stream.done'))).toBe(true);
  });
});

// ───────────────────────── B32-I15 平台侧会话登记接口 ─────────────────────────

function registryEntryFixture(overrides: Partial<SessionRegistryEntry> = {}): SessionRegistryEntry {
  return {
    sessionId: 'sess-1',
    orgId: 'org-1',
    principalType: 'user',
    principalId: 'u-1',
    executorId: 'local',
    homeId: 'legacy',
    state: 'active',
    lastSeq: 12,
    presetVersion: 3,
    sourceVersion: 2,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

interface RegistryCalls {
  list: Array<{ state?: SessionState; limit: number; offset: number }>;
  get: string[];
  remove: string[];
  resume: string[];
}

function makeRegistryService(options: {
  entries?: SessionRegistryEntry[];
  resumeError?: SessionRegistryError;
} = {}) {
  const calls: RegistryCalls = { list: [], get: [], remove: [], resume: [] };
  const entries = options.entries ?? [registryEntryFixture()];
  const service = {
    async listSessions(opts: { state?: SessionState; limit: number; offset: number }) {
      calls.list.push(opts);
      return { items: entries, total: entries.length };
    },
    async getSession(id: string) {
      calls.get.push(id);
      return entries.find((e) => e.sessionId === id) ?? null;
    },
    async deleteSession(id: string) {
      calls.remove.push(id);
      if (!entries.find((e) => e.sessionId === id)) {
        throw new SessionRegistryError(404, 'SESSION_NOT_FOUND', `会话不存在: ${id}`);
      }
    },
    async resumeSession(id: string): Promise<SessionHandle> {
      calls.resume.push(id);
      if (options.resumeError) throw options.resumeError;
      const entry = entries.find((e) => e.sessionId === id);
      if (!entry) throw new SessionRegistryError(404, 'SESSION_NOT_FOUND', `会话不存在: ${id}`);
      return {
        sessionId: entry.sessionId,
        engineRef: `mock://${entry.sessionId}`,
        userId: entry.principalId,
        status: 'ready',
        createdAt: entry.createdAt,
      };
    },
  } as unknown as SessionService;
  return { service, calls };
}

describe('PlatformSessionController 鉴权（X-Internal-Token，fail-closed）', () => {
  it('列表缺头/错令牌 → 401，service 不被调用', async () => {
    const { service, calls } = makeRegistryService();
    const controller = new PlatformSessionController(makeConfig(), service);

    await expect(controller.list(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(controller.list('wrong')).rejects.toBeInstanceOf(UnauthorizedException);

    expect(calls.list).toHaveLength(0);
  });

  it('详情/删除/续接错令牌 → 401', async () => {
    const { service, calls } = makeRegistryService();
    const controller = new PlatformSessionController(makeConfig(), service);

    await expect(controller.detail('wrong', 'sess-1')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(controller.remove('wrong', 'sess-1')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(controller.resume('wrong', 'sess-1')).rejects.toBeInstanceOf(UnauthorizedException);

    expect(calls.get).toHaveLength(0);
    expect(calls.remove).toHaveLength(0);
    expect(calls.resume).toHaveLength(0);
  });
});

describe('PlatformSessionController 列表（分页 + 状态过滤，不回正文/消息体）', () => {
  it('分页与状态过滤透传到 service，响应回显 limit/offset/total', async () => {
    const { service, calls } = makeRegistryService();
    const controller = new PlatformSessionController(makeConfig(), service);

    const body = await controller.list(INTERNAL_TOKEN, 'active', '20', '40');

    expect(calls.list).toEqual([{ state: 'active', limit: 20, offset: 40 }]);
    expect(body.limit).toBe(20);
    expect(body.offset).toBe(40);
    expect(body.total).toBe(1);
    expect(body.items).toHaveLength(1);
  });

  it('缺省分页：limit=50、offset=0；非法数字回落缺省', async () => {
    const { service, calls } = makeRegistryService();
    const controller = new PlatformSessionController(makeConfig(), service);

    await controller.list(INTERNAL_TOKEN, undefined, undefined, undefined);
    expect(calls.list[0]).toMatchObject({ limit: 50, offset: 0 });

    await controller.list(INTERNAL_TOKEN, undefined, 'abc', '-3');
    expect(calls.list[1]).toMatchObject({ limit: 50, offset: 0 });
  });

  it('limit 超硬顶 200 被截断', async () => {
    const { service, calls } = makeRegistryService();
    const controller = new PlatformSessionController(makeConfig(), service);

    await controller.list(INTERNAL_TOKEN, undefined, '500', undefined);
    expect(calls.list[0]?.limit).toBe(200);
  });

  it('非法 state → 400 INVALID_ARGUMENT，service 不被调用', async () => {
    const { service, calls } = makeRegistryService();
    const controller = new PlatformSessionController(makeConfig(), service);

    await expect(controller.list(INTERNAL_TOKEN, 'nope')).rejects.toBeInstanceOf(BadRequestException);
    expect(calls.list).toHaveLength(0);
  });

  it('条目视图不含正文/消息体/patch 字段', async () => {
    const { service } = makeRegistryService();
    const controller = new PlatformSessionController(makeConfig(), service);

    const body = await controller.list(INTERNAL_TOKEN);
    const serialized = JSON.stringify(body);
    for (const forbidden of ['messages', 'content', 'body', 'patch', 'text']) {
      expect(serialized).not.toContain(`"${forbidden}"`);
    }
    expect(body.items[0]).toMatchObject({ lastSeq: 12, presetVersion: 3 });
  });
});

describe('PlatformSessionController 详情 / 删除 / 续接', () => {
  it('详情命中 → 返回台账视图；未命中 → 404 SESSION_NOT_FOUND', async () => {
    const { service } = makeRegistryService();
    const controller = new PlatformSessionController(makeConfig(), service);

    const detail = await controller.detail(INTERNAL_TOKEN, 'sess-1');
    expect(detail.sessionId).toBe('sess-1');

    await expect(controller.detail(INTERNAL_TOKEN, 'missing')).rejects.toMatchObject({
      response: { error: { code: 'SESSION_NOT_FOUND' } },
    });
  });

  it('删除在册会话 → 204 无返回；不存在 → 404', async () => {
    const { service, calls } = makeRegistryService();
    const controller = new PlatformSessionController(makeConfig(), service);

    await expect(controller.remove(INTERNAL_TOKEN, 'sess-1')).resolves.toBeUndefined();
    expect(calls.remove).toEqual(['sess-1']);

    await expect(controller.remove(INTERNAL_TOKEN, 'ghost')).rejects.toBeInstanceOf(NotFoundException);
    expect(calls.remove).toEqual(['sess-1', 'ghost']);
  });

  it('续接成功 → resumed:true，回句柄会话标识', async () => {
    const { service, calls } = makeRegistryService();
    const controller = new PlatformSessionController(makeConfig(), service);

    const body = await controller.resume(INTERNAL_TOKEN, 'sess-1');

    expect(calls.resume).toEqual(['sess-1']);
    expect(body).toMatchObject({ resumed: true, sessionId: 'sess-1', status: 'ready' });
  });

  it('停用/退役智能体续接 → 409 AGENT_NOT_ACTIVE（既有错误信封形状）', async () => {
    const blocked = new SessionRegistryError(
      409,
      'AGENT_NOT_ACTIVE',
      '智能体 agent-1 状态为 retired，不能续接',
    );
    const { service } = makeRegistryService({ resumeError: blocked });
    const controller = new PlatformSessionController(makeConfig(), service);

    await expect(controller.resume(INTERNAL_TOKEN, 'sess-1')).rejects.toMatchObject({
      response: { error: { code: 'AGENT_NOT_ACTIVE' } },
    });
  });

  it('续接不存在会话 → 404 SESSION_NOT_FOUND', async () => {
    const { service } = makeRegistryService();
    const controller = new PlatformSessionController(makeConfig(), service);

    await expect(controller.resume(INTERNAL_TOKEN, 'ghost')).rejects.toBeInstanceOf(NotFoundException);
  });
});
