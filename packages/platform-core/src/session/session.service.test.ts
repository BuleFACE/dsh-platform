import { describe, expect, it } from 'vitest';
import { EngineError, type EngineAdapter, type EngineEvent, type SessionHandle, type TurnRequest } from '@dsh/shared';
import { SessionService } from './session.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { PlatformConfig } from '../config/config.loader.js';
import type { FourLibGateway } from '../gateway/ports.js';
import type { MergedEntry } from '../fourlib/fourlib.types.js';
import { SessionBindStore, type SessionBindRecord } from '../mcp/bind.js';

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

describe('SessionService 四库上下文注入', () => {
  it('每轮检索四库，命中条目进入 system prompt，并落 gateway.context 审计', async () => {
    const captured: TurnRequest[] = [];
    const adapter = {
      kind: 'stub',
      capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
      async openSession() {
        return makeHandle('s-ctx');
      },
      async closeSession() {},
      async *streamTurn(_handle: SessionHandle, turn: TurnRequest) {
        captured.push(turn);
        yield { type: 'stream.delta', sessionId: 's-ctx', text: 'ok' };
        yield { type: 'stream.done', sessionId: 's-ctx', text: 'ok' };
      },
    } as unknown as EngineAdapter;

    const entry: MergedEntry = {
      key: 'kb-project-p1',
      status: 'unique',
      layers: [],
      active: {
        resourceType: 'knowledge',
        scope: 'project',
        scopeId: 'p1',
        key: 'kb-project-p1',
        value: '项目知识',
        createdAt: '2026-11-23T10:00:00.000Z',
        updatedAt: '2026-11-23T10:00:00.000Z',
      },
    };
    const gateway = {
      memory: { add: async () => undefined, recall: async () => [] },
      knowledge: { list: async () => [entry] },
      rule: { list: async () => [] },
      param: { resolve: async () => new Map() },
    } as FourLibGateway;
    const records: Recorded[] = [];
    const audit = {
      record: async (event: { status: string; action: string; payload?: Record<string, unknown> }) => {
        records.push({ status: event.status, action: event.action, payload: event.payload });
      },
    } as unknown as AuditService;
    const config = { gateway: { context: { maxMemory: 20, maxKnowledge: 10, maxRules: 20, maxValueChars: 2000 } } } as PlatformConfig;
    const service = new SessionService(adapter, audit, config, gateway);

    const handle = await service.open({ userId: 'u1', projectId: 'p1', model: 'dsh-default' });
    await Array.fromAsync(service.stream(handle.sessionId, { messages: [{ role: 'user', content: 'hi' }] }));

    expect(captured[0]?.messages[0]?.role).toBe('system');
    expect(String(captured[0]?.messages[0]?.content)).toContain('kb-project-p1');
    expect(String(captured[0]?.messages[0]?.content)).toContain('项目知识');
    const contextAudit = records.find((r) => r.action === 'gateway.context');
    expect(contextAudit?.status).toBe('success');
    expect(contextAudit?.payload?.knowledge).toBe(1);
  });

  it('CR-012：有绑定记录时当轮 turn 携带 patch-synth 合成产物；无记录则不带 patch', async () => {
    const captured: TurnRequest[] = [];
    const adapter = {
      kind: 'stub',
      capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
      async openSession() {
        return makeHandle('s-patch');
      },
      async closeSession() {},
      async *streamTurn(_handle: SessionHandle, turn: TurnRequest) {
        captured.push(turn);
        yield { type: 'stream.done', sessionId: 's-patch', text: 'ok' };
      },
    } as unknown as EngineAdapter;

    const record: SessionBindRecord = {
      sessionId: 's-patch',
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
    const store = new SessionBindStore();
    store.put(record);

    const audit = { record: async () => undefined } as unknown as AuditService;
    const service = new SessionService(adapter, audit, undefined, undefined, store);
    const handle = await service.open({ userId: 'u1', model: 'dsh-default' });
    await Array.fromAsync(service.stream(handle.sessionId, { messages: [{ role: 'user', content: 'hi' }] }));

    expect(captured).toHaveLength(1);
    expect(captured[0]?.patch).toContain('dsh-mcp-client');
    expect(captured[0]?.patch).toContain('mcp:hub:weknora-key');
    expect(captured[0]?.patch).toContain('search');

    // 无绑定记录：turn 不带 patch 字段
    const captured2: TurnRequest[] = [];
    const emptyStore = new SessionBindStore();
    const adapter2 = {
      kind: 'stub',
      capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
      async openSession() {
        return makeHandle('s-empty');
      },
      async closeSession() {},
      async *streamTurn(_h: SessionHandle, turn: TurnRequest) {
        captured2.push(turn);
        yield { type: 'stream.done', sessionId: 's-empty', text: 'ok' };
      },
    } as unknown as EngineAdapter;
    const service2 = new SessionService(adapter2, audit, undefined, undefined, emptyStore);
    const handle2 = await service2.open({ userId: 'u1', model: 'dsh-default' });
    await Array.fromAsync(service2.stream(handle2.sessionId, { messages: [] }));
    expect(captured2[0]?.patch).toBeUndefined();
  });

  it('四库检索失败不阻断对话，落 gateway.context failure 审计', async () => {
    const failingGateway = {
      memory: { add: async () => undefined, recall: async () => [] },
      knowledge: { list: async () => Promise.reject(new Error('FOURLIB_UNAUTHORIZED')) },
      rule: { list: async () => [] },
      param: { resolve: async () => new Map() },
    } as FourLibGateway;
    const records: Recorded[] = [];
    const audit = {
      record: async (event: { status: string; action: string; payload?: Record<string, unknown> }) => {
        records.push({ status: event.status, action: event.action, payload: event.payload });
      },
    } as unknown as AuditService;
    const service = new SessionService(makeAdapter('ok'), audit, undefined, failingGateway);
    const handle = await service.open({ userId: 'u1', model: 'dsh-default' });
    await Array.fromAsync(service.stream(handle.sessionId, { messages: [] }));
    const contextAudit = records.find((r) => r.action === 'gateway.context');
    expect(contextAudit?.status).toBe('failure');
    expect(String(contextAudit?.payload?.errorMessage)).toContain('FOURLIB_UNAUTHORIZED');
  });
});
