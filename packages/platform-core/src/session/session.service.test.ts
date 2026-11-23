import { describe, expect, it } from 'vitest';
import { EngineError, type EngineAdapter, type EngineEvent, type SessionHandle, type TurnRequest } from '@dsh/shared';
import { SessionService } from './session.service.js';
import { AuditService } from '../audit/audit.service.js';

function makeHandle(sessionId: string, userId = 'u1'): SessionHandle {
  return {
    sessionId,
    engineRef: `mock://${sessionId}`,
    userId,
    status: 'ready',
    createdAt: new Date().toISOString(),
  };
}

function makeAdapter(behavior: 'ok' | 'aborted'): EngineAdapter {
  const handle = makeHandle('s1');
  return {
    kind: 'stub',
    capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
    async openSession() {
      return handle;
    },
    async closeSession() {},
    async *streamTurn(_handle: SessionHandle, _turn: TurnRequest, signal?: AbortSignal): AsyncIterable<EngineEvent> {
      if (behavior === 'aborted') {
        throw new EngineError('CLIENT_ABORTED', '客户端断开连接，轮次已中止', false);
      }
      if (signal?.aborted) {
        throw new EngineError('CLIENT_ABORTED', '客户端断开连接，轮次已中止', false);
      }
      yield { type: 'stream.delta', sessionId: 's1', text: 'hi' };
      yield { type: 'stream.done', sessionId: 's1', text: 'hi' };
    },
  } as unknown as EngineAdapter;
}

interface Recorded {
  status: string;
  action: string;
  payload?: Record<string, unknown>;
}

function makeSession(adapter: EngineAdapter) {
  const records: Recorded[] = [];
  const audit = {
    record: async (event: { status: string; action: string; payload?: Record<string, unknown> }) => {
      records.push({ status: event.status, action: event.action, payload: event.payload });
    },
  } as unknown as AuditService;
  const service = new SessionService(adapter, audit);
  return { service, records };
}

function makeFailingAdapter(): EngineAdapter {
  return {
    kind: 'stub',
    capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
    async openSession() {
      throw new EngineError('ENGINE_UNAVAILABLE', '引擎桥返回 HTTP 500', true);
    },
    async closeSession() {},
    async *streamTurn() {},
  } as unknown as EngineAdapter;
}

describe('SessionService.open 失败审计（IMP-2）', () => {
  it('open 失败落 session.open failure 审计并保留错误码，原始错误原样上抛', async () => {
    const records: Recorded[] = [];
    const audit = {
      record: async (event: { status: string; action: string; payload?: Record<string, unknown> }) => {
        records.push({ status: event.status, action: event.action, payload: event.payload });
      },
    } as unknown as AuditService;
    const service = new SessionService(makeFailingAdapter(), audit);

    await expect(service.open({ userId: 'u1', model: 'dsh-default' })).rejects.toMatchObject({
      code: 'ENGINE_UNAVAILABLE',
    });

    const open = records.find((r) => r.action === 'session.open');
    expect(open?.status).toBe('failure');
    expect(open?.payload?.errorCode).toBe('ENGINE_UNAVAILABLE');
    expect(open?.payload?.errorMessage).toContain('500');
  });
});

describe('SessionService.stream 审计归类（I-12）', () => {
  it('客户端断连（CLIENT_ABORTED）记 failure，并带 errorCode，不记 success', async () => {
    const { service, records } = makeSession(makeAdapter('aborted'));
    const handle = await service.open({ userId: 'u1', model: 'dsh-default' });

    await expect(service.stream(handle.sessionId, { messages: [] }).next()).rejects.toMatchObject({
      code: 'CLIENT_ABORTED',
    });

    const turn = records.find((r) => r.action === 'session.turn');
    expect(turn?.status).toBe('failure');
    expect(turn?.payload?.errorCode).toBe('CLIENT_ABORTED');
  });

  it('正常流记 success，不带 errorCode', async () => {
    const { service, records } = makeSession(makeAdapter('ok'));
    const handle = await service.open({ userId: 'u1', model: 'dsh-default' });

    await Array.fromAsync(service.stream(handle.sessionId, { messages: [] }));

    const turn = records.find((r) => r.action === 'session.turn');
    expect(turn?.status).toBe('success');
    expect(turn?.payload?.errorCode).toBeUndefined();
  });
});
