import { describe, expect, it, vi } from 'vitest';
import type { PlatformConfig } from '../config/config.loader.js';
import type {
  C7CatchUpResult,
  C7CatchUpSource,
  C7Config,
  C7EventSource,
  C7SourceHandler,
  C7SourceHooks,
  C7SourceMessage,
} from './c7.types.js';
import { C7Service } from './c7.service.js';
import { C7SessionStore } from './session-store.js';

function c7Config(overrides: Partial<C7Config> = {}): C7Config {
  return {
    enabled: true,
    internalToken: 'c7-secret-token',
    orgId: 'org-1',
    nats: {
      url: 'nats://127.0.0.1:4222',
      stream: 'DSH_SESSIONS',
      subjectPrefix: 'dsh.session',
      connectTimeoutMs: 1_000,
      reconnectWaitMs: 10,
      maxReconnectAttempts: 1,
      consumeMaxMessages: 10,
      catchUpTimeoutMs: 1_000,
    },
    maxEventsPerSession: 100,
    maxProjectedEventsPerSession: 100,
    deltaPageSize: 100,
    maxDeltaPageSize: 500,
    heartbeatMs: 0,
    maxFrameChars: 1_000_000,
    allowedToolNames: [],
    allowedArgumentKeys: [],
    warnings: [],
    ...overrides,
  };
}

function event(sequence: number, type = 'run.started', sessionId = 'sess-1'): Record<string, unknown> {
  return {
    eventId: `evt-${sequence}`,
    sessionId,
    runId: 'run-1',
    type,
    occurredAt: '2026-11-30T00:00:00.000Z',
    schemaVersion: '1.0',
    producer: 'engine-bridge',
    writerEpoch: 1,
    principal: { type: 'system', id: 'engine-bridge' },
    sensitivity: 'internal',
    traceId: 'trace-1',
    payload: {},
    sequence,
  };
}

function message(raw: Record<string, unknown>, sessionId = 'sess-1'): C7SourceMessage {
  return {
    subject: `dsh.session.${sessionId}.event`,
    data: JSON.stringify(raw),
    receivedAt: '2026-11-30T00:00:01.000Z',
  };
}

class FakeSource implements C7EventSource, C7CatchUpSource {
  handler: C7SourceHandler | undefined;
  hooks: C7SourceHooks | undefined;
  starts = 0;
  closes = 0;
  fetchCalls: string[] = [];
  events: C7SourceMessage[] = [];
  startFailures = 0;
  fetchImpl: ((sessionId: string) => Promise<C7CatchUpResult>) | undefined;

  async start(handler: C7SourceHandler, hooks: C7SourceHooks): Promise<void> {
    this.starts += 1;
    if (this.startFailures > 0) {
      this.startFailures -= 1;
      throw new Error('nats still down');
    }
    this.handler = handler;
    this.hooks = hooks;
  }

  async close(): Promise<void> {
    this.closes += 1;
  }

  async fetchSession(sessionId: string): Promise<C7CatchUpResult> {
    this.fetchCalls.push(sessionId);
    if (this.fetchImpl !== undefined) return this.fetchImpl(sessionId);
    return { messages: this.events, complete: true, hasMore: false };
  }
}

function setup(overrides: Partial<C7Config> = {}) {
  const config = { c7: c7Config(overrides) } as unknown as PlatformConfig;
  const store = new C7SessionStore({ maxEventsPerSession: 100, maxProjectedEventsPerSession: 100 });
  const source = new FakeSource();
  const service = new C7Service(config, store, source, source);
  return { config, store, source, service };
}

describe('C7Service NATS ingest / reconcile', () => {
  it('disabled 时不启动 source', async () => {
    const { service, source } = setup({ enabled: false });
    await service.onModuleInit();
    expect(source.starts).toBe(0);
    expect(service.enabled).toBe(false);
    await service.onModuleDestroy();
  });

  it('enabled 时启动 source；合法消息进入内存 store，非法消息不建 session', async () => {
    const { service, source, store } = setup();
    await service.onModuleInit();
    expect(source.starts).toBe(1);
    expect(source.handler).toBeDefined();

    source.handler!(message(event(0)));
    expect(store.snapshot('sess-1').canonicalSequence).toBe(0);
    expect(store.snapshot('sess-1').state.runStatus).toBe('running');

    const invalid = event(1);
    delete invalid['sensitivity'];
    source.handler!(message(invalid, 'sess-2'));
    expect(store.hasSession('sess-2')).toBe(false);
    await service.onModuleDestroy();
    expect(source.closes).toBe(1);
  });

  it('sequence 缺口触发 catch-up，补齐后清除 resync', async () => {
    const { service, source, store } = setup();
    await service.onModuleInit();
    source.handler!(message(event(0)));
    source.events = [message(event(1)), message(event(2))];

    source.handler!(message(event(2)));
    expect(store.snapshot('sess-1').resyncRequired).toBe(true);
    await service.catchUpSession('sess-1');

    const snapshot = store.snapshot('sess-1');
    expect(snapshot.resyncRequired).toBe(false);
    expect(snapshot.canonicalSequence).toBe(2);
    expect(source.fetchCalls).toContain('sess-1');
    await service.onModuleDestroy();
  });

  it('source error/reset 标记全部 session resync 并触发 catch-up', async () => {
    const { service, source, store } = setup();
    await service.onModuleInit();
    source.handler!(message(event(0)));
    source.fetchImpl = () => new Promise<C7CatchUpResult>(() => undefined);

    source.hooks!.onError(new Error('nats down'));
    expect(store.snapshot('sess-1').resyncRequired).toBe(true);
    expect(source.fetchCalls).toContain('sess-1');
    await service.onModuleDestroy();

    const second = setup();
    await second.service.onModuleInit();
    second.source.handler!(message(event(0)));
    second.source.fetchImpl = () => new Promise<C7CatchUpResult>(() => undefined);
    second.source.hooks!.onReset('consumer-reset');
    expect(second.store.snapshot('sess-1').resyncRequired).toBe(true);
    await second.service.onModuleDestroy();
  });

  it('NATS 断线后按退避重启 source，并在重连成功后 catch-up', async () => {
    vi.useFakeTimers();
    try {
      const { service, source, store } = setup();
      await service.onModuleInit();
      source.handler!(message(event(0)));
      source.events = [message(event(0))];
      source.startFailures = 1;

      source.hooks!.onError(new Error('nats down'));
      expect(store.snapshot('sess-1').resyncRequired).toBe(true);

      await vi.advanceTimersByTimeAsync(500);
      expect(source.starts).toBe(2);
      expect(source.closes).toBe(1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(source.starts).toBe(3);
      expect(source.handler).toBeDefined();
      expect(source.fetchCalls).toContain('sess-1');
      await service.onModuleDestroy();
      // 两次重启各 close 一次，销毁时再 close 一次。
      expect(source.closes).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('enabled 但 nats.url 为空时启动失败（fail-fast）', async () => {
    const { service } = setup({ nats: { ...c7Config().nats, url: '' } });
    await expect(service.onModuleInit()).rejects.toThrow(/nats\.url/);
  });

  it('shutdown 后不再处理 source error 或重启', async () => {
    const { service, source, store } = setup();
    await service.onModuleInit();
    source.handler!(message(event(0)));
    await service.onModuleDestroy();
    source.hooks!.onError(new Error('late error'));
    expect(store.snapshot('sess-1').resyncRequired).toBe(false);
  });

  it('点号 sessionId（tenant.session.1）可正常 ingest', async () => {
    const { service, source, store } = setup();
    await service.onModuleInit();
    source.handler!(message(event(0, 'run.started', 'tenant.session.1'), 'tenant.session.1'));
    expect(store.hasSession('tenant.session.1')).toBe(true);
    expect(store.snapshot('tenant.session.1').canonicalSequence).toBe(0);
    await service.onModuleDestroy();
  });

  it('malformed 消息被丢弃但不重启 source，后续 valid 消息继续消费', async () => {
    const { service, source, store } = setup();
    await service.onModuleInit();
    source.handler!(message(event(0)));
    const startsBefore = source.starts;

    source.handler!({
      subject: 'dsh.session.sess-1.event',
      data: '{not-json',
      receivedAt: '2026-11-30T00:00:02.000Z',
    });
    expect(source.starts).toBe(startsBefore);

    source.handler!(message(event(1)));
    expect(store.snapshot('sess-1').canonicalSequence).toBe(1);
    expect(source.starts).toBe(startsBefore);
    await service.onModuleDestroy();
  });

  it('毒消息按 sequence 隔离并保持 resync，后续 valid 消息仍应用', async () => {
    const { service, source, store } = setup();
    await service.onModuleInit();
    source.handler!(message(event(0)));
    const poisoned = event(1);
    poisoned['principal'] = { type: 'system', id: 'engine-bridge', token: 'sk-live-secret' };
    source.handler!(message(poisoned));
    expect(source.starts).toBe(1);

    source.handler!(message(event(2)));
    const snapshot = store.snapshot('sess-1');
    expect(snapshot.canonicalSequence).toBe(2);
    expect(snapshot.resyncRequired).toBe(true);
    expect(store.diagnostics('sess-1').quarantinedEvents).toBe(1);
    await service.onModuleDestroy();
  });

  it('取消契约：requested + finished(cancelled) 经 normalize 后只产生一个取消终态', async () => {
    const { service, source, store } = setup();
    await service.onModuleInit();
    source.handler!(message({ ...event(0), type: 'run.started' }));
    source.handler!(message({ ...event(1), type: 'run.cancel.requested', payload: { reason: 'user' } }));
    source.handler!(
      message({ ...event(2), type: 'run.finished', payload: { outcome: { type: 'cancelled' } } }),
    );

    store.ensureProjection(
      'sess-1',
      { orgId: 'org-1', principal: { type: 'user', id: 'user-1' } },
      { maxSensitivity: 'sensitive' },
    );

    expect(store.snapshot('sess-1').state.runStatus).toBe('cancelled');
    expect(store.snapshot('sess-1').resyncRequired).toBe(false);
    expect(store.diagnostics('sess-1').terminalConflicts).toBe(0);
    const finished = store
      .delta('sess-1', 0, 10)
      .events.filter((projected) => projected.type === 'RUN_FINISHED');
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ type: 'RUN_FINISHED', outcome: { type: 'cancelled' } });
    await service.onModuleDestroy();
  });

  it('catch-up 未证明补齐时保持 resync，不误清', async () => {
    const { service, source, store } = setup();
    await service.onModuleInit();
    source.handler!(message(event(0)));
    source.handler!(message(event(2)));
    expect(store.snapshot('sess-1').resyncRequired).toBe(true);

    source.fetchImpl = async () => ({
      messages: [message(event(1)), message(event(2))],
      complete: false,
      hasMore: true,
      error: 'catch-up-timeout',
    });
    await service.catchUpSession('sess-1');
    const snapshot = store.snapshot('sess-1');
    expect(snapshot.canonicalSequence).toBe(2);
    expect(snapshot.resyncRequired).toBe(true);
    expect(store.diagnostics('sess-1').resyncReason).toBe('catch-up-incomplete');
    await service.onModuleDestroy();
  });
});
