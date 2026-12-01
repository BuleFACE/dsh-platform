import { describe, expect, it, vi } from 'vitest';
import { DeliverPolicy } from 'nats';
import type { Consumer, ConsumerMessages, NatsConnection } from 'nats';
import type { C7Config } from './c7.types.js';
import { C7_INACTIVE_THRESHOLD_MS, NatsC7Source } from './nats-source.js';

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

interface FakeMessage {
  subject: string;
  string: () => string;
  info: { timestampNanos: number };
  ack: () => void;
}

function fakeMessage(subject: string, data: unknown): FakeMessage {
  return {
    subject,
    string: () => (typeof data === 'string' ? data : JSON.stringify(data)),
    info: { timestampNanos: 1_700_000_000_000_000 },
    ack: vi.fn(),
  };
}

function asyncIterable<T>(items: readonly T[]): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const item of items) yield item;
    },
  };
}

interface FakeConnectionParts {
  connect: ReturnType<typeof vi.fn>;
  consumersGet: ReturnType<typeof vi.fn>;
  streamInfo: ReturnType<typeof vi.fn>;
  liveMessages: {
    close: ReturnType<typeof vi.fn>;
  };
  liveConsumer: { delete: ReturnType<typeof vi.fn> };
  connectionClose: ReturnType<typeof vi.fn>;
}

function fakeConnection(options: {
  live?: readonly FakeMessage[];
  catchUp?: {
    consumer: Consumer;
    calls: { pending: number[] };
  };
} = {}): { connection: NatsConnection; parts: FakeConnectionParts } {
  const live = options.live ?? [];
  const liveMessages = {
    [Symbol.asyncIterator]: () => asyncIterable(live)[Symbol.asyncIterator](),
    status: async () => asyncIterable<never>([]),
    close: vi.fn(async () => undefined),
  };
  const liveConsumer = { delete: vi.fn(async () => undefined) };
  const consumersGet = vi.fn(async (_stream: string, opts: { name_prefix?: string }) => {
    if (opts.name_prefix === 'c7-catchup') {
      if (options.catchUp === undefined) throw new Error('unexpected catch-up consumer');
      return options.catchUp.consumer;
    }
    return liveConsumer;
  });
  const streamInfo = vi.fn(async () => ({}));
  const connect = vi.fn(async () => connection);
  const connectionClose = vi.fn(async () => undefined);

  const connection = {
    jetstream: () => ({
      consumers: { get: consumersGet },
    }),
    jetstreamManager: async () => ({
      streams: { info: streamInfo },
    }),
    close: connectionClose,
  } as unknown as NatsConnection;

  const messages = liveMessages as unknown as ConsumerMessages;
  const consumer = {
    ...liveConsumer,
    consume: vi.fn(async () => messages),
  };
  // consumers.get 需要返回带 consume 的 live consumer。
  consumersGet.mockImplementation(async (_stream: string, opts: { name_prefix?: string }) => {
    if (opts.name_prefix === 'c7-catchup') {
      if (options.catchUp === undefined) throw new Error('unexpected catch-up consumer');
      return options.catchUp.consumer;
    }
    return consumer;
  });

  return {
    connection,
    parts: {
      connect,
      consumersGet,
      streamInfo,
      liveMessages,
      liveConsumer: consumer,
      connectionClose,
    },
  };
}

function catchUpConsumer(options: {
  pending: () => number;
  batches: Array<readonly FakeMessage[] | Error>;
}): Consumer {
  return {
    info: vi.fn(async () => ({ num_pending: options.pending() })),
    fetch: vi.fn(async () => {
      const next = options.batches.shift();
      if (next === undefined) throw new Error('no more batches');
      if (next instanceof Error) throw next;
      return asyncIterable(next);
    }),
    delete: vi.fn(async () => undefined),
  } as unknown as Consumer;
}

describe('NatsC7Source', () => {
  it('live filter 使用 > 覆盖点号 sessionId；ordered consumer 用 StartSequence（非 All）且 inactive_threshold 传原始 ms', async () => {
    const { connection, parts } = fakeConnection();
    const source = new NatsC7Source(c7Config(), {
      connect: parts.connect as unknown as typeof import('nats').connect,
    });
    await source.start(vi.fn(), { onError: vi.fn(), onReset: vi.fn() });

    expect(parts.connect).toHaveBeenCalledWith(
      expect.objectContaining({ servers: 'nats://127.0.0.1:4222' }),
    );
    expect(parts.streamInfo).toHaveBeenCalledWith('DSH_SESSIONS');
    expect(parts.consumersGet).toHaveBeenCalledWith(
      'DSH_SESSIONS',
      expect.objectContaining({
        filterSubjects: 'dsh.session.>',
        // P0 回归守卫：ordered consumer 必须用 StartSequence。DeliverPolicy.All 会与 nats.js
        // 内部 opt_start_seq 冲突被 server 拒绝（400 "deliver all ... optional start sequence"），
        // 致 consume() 在退避重试中阻塞 ~15min（根因/修复探针见 13 号报告）。
        deliver_policy: DeliverPolicy.StartSequence,
        // nats.js 内部对 inactive_threshold 再 nanos() 一次，故传原始毫秒，避免双重换算。
        inactive_threshold: C7_INACTIVE_THRESHOLD_MS,
      }),
    );
    await source.close();
    expect(parts.liveMessages.close).toHaveBeenCalledTimes(1);
    expect(parts.liveConsumer.delete).toHaveBeenCalledTimes(1);
    expect(parts.connectionClose).toHaveBeenCalledTimes(1);
    expect(connection).toBeDefined();
  });

  it('点号 sessionId 的 live 消息进入 handler；单条 handler 异常不终止 source', async () => {
    const first = fakeMessage('dsh.session.tenant.session.1.event', { eventId: 'evt-1' });
    const second = fakeMessage('dsh.session.sess-1.event', { eventId: 'evt-2' });
    const { parts } = fakeConnection({ live: [first, second] });
    const source = new NatsC7Source(c7Config(), {
      connect: parts.connect as unknown as typeof import('nats').connect,
    });
    const handler = vi.fn();
    handler.mockImplementationOnce(() => {
      throw new Error('poison message');
    });
    const hooks = { onError: vi.fn(), onReset: vi.fn() };

    await source.start(handler, hooks);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));

    expect(handler).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        subject: 'dsh.session.tenant.session.1.event',
        data: '{"eventId":"evt-1"}',
      }),
    );
    expect(first.ack).toHaveBeenCalledTimes(1);
    expect(second.ack).toHaveBeenCalledTimes(1);
    expect(hooks.onError).not.toHaveBeenCalled();
    await source.close();
  });

  it('start 重复调用失败，close 后 fetchSession 返回 source-not-started', async () => {
    const { parts } = fakeConnection();
    const source = new NatsC7Source(c7Config(), {
      connect: parts.connect as unknown as typeof import('nats').connect,
    });
    await source.start(vi.fn(), { onError: vi.fn(), onReset: vi.fn() });
    await expect(source.start(vi.fn(), { onError: vi.fn(), onReset: vi.fn() })).rejects.toThrow(
      /already started/,
    );
    await source.close();
    await expect(source.fetchSession('sess-1')).resolves.toMatchObject({
      messages: [],
      complete: false,
      error: 'source-not-started',
    });
  });

  it('catch-up 使用精确 subject，并按 pending 分页补齐到 complete=true', async () => {
    let pending = 2;
    const batches = [
      [fakeMessage('dsh.session.tenant.session.1.event', { sequence: 1 })],
      [fakeMessage('dsh.session.tenant.session.1.event', { sequence: 2 })],
    ];
    const consumer = catchUpConsumer({
      pending: () => pending,
      batches,
    });
    const fetchMock = consumer.fetch as ReturnType<typeof vi.fn>;
    fetchMock.mockImplementation(async () => {
      const batch = batches.shift() ?? [];
      pending = Math.max(0, pending - batch.length);
      return asyncIterable(batch);
    });
    const { parts } = fakeConnection({ catchUp: { consumer, calls: { pending: [] } } });
    const source = new NatsC7Source(c7Config(), {
      connect: parts.connect as unknown as typeof import('nats').connect,
    });
    await source.start(vi.fn(), { onError: vi.fn(), onReset: vi.fn() });

    const result = await source.fetchSession('tenant.session.1');
    const catchUpCall = parts.consumersGet.mock.calls.find(
      (call) => (call[1] as { name_prefix?: string }).name_prefix === 'c7-catchup',
    );
    expect(catchUpCall?.[1]).toMatchObject({
      filterSubjects: 'dsh.session.tenant.session.1.event',
      deliver_policy: DeliverPolicy.StartSequence,
    });
    expect(result.messages).toHaveLength(2);
    expect(result.complete).toBe(true);
    expect(result.hasMore).toBe(false);
    expect(result.error).toBeUndefined();
    expect((consumer.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2);
    expect(consumer.delete).toHaveBeenCalledTimes(1);
    await source.close();
  });

  it('达到 maxEventsPerSession 时返回 complete=false + catch-up-limit', async () => {
    let pending = 5;
    const makeBatch = (start: number): FakeMessage[] => [
      fakeMessage('dsh.session.sess-1.event', { sequence: start }),
      fakeMessage('dsh.session.sess-1.event', { sequence: start + 1 }),
    ];
    const consumer = catchUpConsumer({
      pending: () => pending,
      batches: [makeBatch(1), makeBatch(3), makeBatch(5)],
    });
    const { parts } = fakeConnection({ catchUp: { consumer, calls: { pending: [] } } });
    // fetch 消费后递减 pending。
    const originalFetch = consumer.fetch as ReturnType<typeof vi.fn>;
    originalFetch.mockImplementation(async () => {
      const batch = makeBatch(pending - 1);
      pending = Math.max(0, pending - 2);
      return asyncIterable(batch);
    });
    const source = new NatsC7Source(c7Config({ maxEventsPerSession: 2 }), {
      connect: parts.connect as unknown as typeof import('nats').connect,
    });
    await source.start(vi.fn(), { onError: vi.fn(), onReset: vi.fn() });

    const result = await source.fetchSession('sess-1');
    expect(result.messages).toHaveLength(2);
    expect(result.complete).toBe(false);
    expect(result.hasMore).toBe(true);
    expect(result.error).toBe('catch-up-limit');
    expect(consumer.delete).toHaveBeenCalledTimes(1);
    await source.close();
  });

  it('超过 catch-up 截止时间时返回 complete=false + catch-up-timeout', async () => {
    const pending = 5;
    const consumer = catchUpConsumer({
      pending: () => pending,
      batches: [],
    });
    const { parts } = fakeConnection({ catchUp: { consumer, calls: { pending: [] } } });
    let clockReads = 0;
    const source = new NatsC7Source(c7Config(), {
      connect: parts.connect as unknown as typeof import('nats').connect,
      now: () => (clockReads++ === 0 ? 10_000 : 20_000),
    });
    await source.start(vi.fn(), { onError: vi.fn(), onReset: vi.fn() });

    const result = await source.fetchSession('sess-1');
    expect(result.messages).toHaveLength(0);
    expect(result.complete).toBe(false);
    expect(result.hasMore).toBe(true);
    expect(result.error).toBe('catch-up-timeout');
    await source.close();
  });

  it('catch-up 读取异常时返回 catch-up-failed 并删除临时 consumer', async () => {
    const pending = 1;
    const consumer = catchUpConsumer({
      pending: () => pending,
      batches: [new Error('nats read failed')],
    });
    const { parts } = fakeConnection({ catchUp: { consumer, calls: { pending: [] } } });
    const source = new NatsC7Source(c7Config(), {
      connect: parts.connect as unknown as typeof import('nats').connect,
    });
    await source.start(vi.fn(), { onError: vi.fn(), onReset: vi.fn() });

    const result = await source.fetchSession('sess-1');
    expect(result).toMatchObject({
      messages: [],
      complete: false,
      hasMore: false,
      error: 'catch-up-failed',
    });
    expect(consumer.delete).toHaveBeenCalledTimes(1);
    await source.close();
  });
});
