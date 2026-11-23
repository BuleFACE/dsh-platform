import { describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import type { PlatformConfig } from '../config/config.loader.js';
import type { SessionService } from './session.service.js';
import { SessionController } from './session.controller.js';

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
