import {
  ConsumerDebugEvents,
  ConsumerEvents,
  DeliverPolicy,
  ReplayPolicy,
  connect,
  millis,
  type Consumer,
  type ConsumerMessages,
  type JetStreamClient,
  type NatsConnection,
} from 'nats';
import type {
  C7CatchUpResult,
  C7CatchUpSource,
  C7Config,
  C7EventSource,
  C7SourceHandler,
  C7SourceHooks,
  C7SourceMessage,
} from './c7.types.js';

/**
 * ordered consumer 的 inactive_threshold，单位毫秒。
 * nats.js v2.29.3 OrderedPullConsumerImpl.getConsumerOpts 内部会对该值再执行一次 nanos()，
 * 故此处必须传原始毫秒；若误传 nanos(ms) 会被双重换算成 ~9.5 年（根因见 13 号报告）。
 */
export const C7_INACTIVE_THRESHOLD_MS = 5 * 60 * 1000;
const LIVE_CONSUME_EXPIRES_MS = 30_000;
const CATCH_UP_FETCH_BATCH = 500;
const CATCH_UP_FETCH_EXPIRES_MS = 1_000;

/** 单测 seam：不改变生产默认行为。 */
export interface NatsC7SourceOptions {
  connect?: typeof connect;
  now?: () => number;
}

/**
 * C7 的 NATS 源。
 *
 * 只读：不 publish、不修改 KV、不建/改 stream。使用 ordered ephemeral consumer
 * 从 DeliverPolicy.StartSequence（默认 opt_start_seq=1，等价「从头回放再 live tail」）开始消费，
 * 避免依赖 M1 的 at-most-once live subscribe。
 * 注意：nats.js v2.29.3 的 ordered consumer 总会设置 opt_start_seq，且仅在
 * LastPerSubject/New/Last 时删除它；DeliverPolicy.All 会与 opt_start_seq 冲突被 server 拒绝
 * （400 "delivery policy is deliver all, but optional start sequence is also set"），导致
 * consume() 在 resetConsumer 退避重试中阻塞 ~15min 后随连接关闭抛 CONNECTION_CLOSED
 * （根因探针 c7-probe.log / 修复验证 c7-probe2.log，见 13 号报告）。
 * consumer reset / 心跳丢失由 hooks.onReset 通知上层，从 lastSequence 做 catch-up。
 *
 * live filter 必须使用 `>`：sessionId 允许点号（tenant.session.1），
 * NATS 的 `*` 只匹配单个 token，会漏掉这类 subject。
 */
export class NatsC7Source implements C7EventSource, C7CatchUpSource {
  private connection: NatsConnection | undefined;
  private jetstream: JetStreamClient | undefined;
  private messages: ConsumerMessages | undefined;
  private consumer: Consumer | undefined;
  private stopped = false;
  private readonly connectFn: typeof connect;
  private readonly now: () => number;

  constructor(
    private readonly config: C7Config,
    options: NatsC7SourceOptions = {},
  ) {
    this.connectFn = options.connect ?? connect;
    this.now = options.now ?? (() => Date.now());
  }

  async start(handler: C7SourceHandler, hooks: C7SourceHooks): Promise<void> {
    if (this.connection !== undefined) throw new Error('C7 NATS source already started');
    this.stopped = false;
    const nats = this.config.nats;
    this.connection = await this.connectFn({
      servers: nats.url,
      timeout: nats.connectTimeoutMs,
      reconnect: true,
      maxReconnectAttempts: nats.maxReconnectAttempts,
      reconnectTimeWait: nats.reconnectWaitMs,
      waitOnFirstConnect: true,
    });
    this.jetstream = this.connection.jetstream();
    const manager = await this.connection.jetstreamManager();
    await manager.streams.info(nats.stream);

    const consumer = await this.jetstream.consumers.get(nats.stream, {
      name_prefix: 'c7',
      filterSubjects: `${nats.subjectPrefix}.>`,
      // StartSequence + 默认 opt_start_seq=1：从头回放再 live tail。
      // DeliverPolicy.All 会被 ordered consumer 拒绝（见类注释与 13 号报告）。
      deliver_policy: DeliverPolicy.StartSequence,
      replay_policy: ReplayPolicy.Instant,
      // 传原始毫秒：nats.js 内部会再 nanos() 一次（见 C7_INACTIVE_THRESHOLD_MS 注释）。
      inactive_threshold: C7_INACTIVE_THRESHOLD_MS,
    });
    this.consumer = consumer;
    const messages = await consumer.consume({
      max_messages: nats.consumeMaxMessages,
      expires: LIVE_CONSUME_EXPIRES_MS,
    });
    this.messages = messages;

    void this.run(messages, handler, hooks);
  }

  private async run(
    messages: ConsumerMessages,
    handler: C7SourceHandler,
    hooks: C7SourceHooks,
  ): Promise<void> {
    void this.watchStatus(messages, hooks);
    try {
      for await (const message of messages) {
        try {
          handler({
            subject: message.subject,
            data: message.string(),
            receivedAt: new Date(millis(message.info.timestampNanos)).toISOString(),
          });
        } catch {
          // 单条消息处理失败不得打挂整个 source；C7Service 已按条记录脱敏 reason。
        } finally {
          message.ack();
        }
      }
    } catch (error) {
      if (!this.stopped) hooks.onError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private async watchStatus(messages: ConsumerMessages, hooks: C7SourceHooks): Promise<void> {
    try {
      const statuses = await messages.status();
      for await (const status of statuses) {
        if (status.type === ConsumerDebugEvents.Reset) {
          hooks.onReset('consumer-reset');
        } else if (status.type === ConsumerEvents.HeartbeatsMissed) {
          hooks.onReset('heartbeats-missed');
        }
      }
    } catch (error) {
      if (!this.stopped) hooks.onError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * 分页读取指定 session 的完整事件，并用 consumer pending 证明是否补齐。
   *
   * - complete=true 仅当 consumer 无 pending 且未触上限/超时/读取错误；
   * - 达到 maxEventsPerSession、超时、读取失败都返回 complete=false + hasMore/error；
   * - 调用方必须把 complete 传给 store，不得在未证明补齐时清 resync。
   */
  async fetchSession(sessionId: string): Promise<C7CatchUpResult> {
    const jetstream = this.jetstream;
    const nats = this.config.nats;
    if (jetstream === undefined) {
      return { messages: [], complete: false, hasMore: false, error: 'source-not-started' };
    }

    const messages: C7SourceMessage[] = [];
    const deadline = this.now() + nats.catchUpTimeoutMs;
    let complete = false;
    let hasMore = false;
    let error: string | undefined;
    let consumer: Consumer | undefined;

    try {
      consumer = await jetstream.consumers.get(nats.stream, {
        name_prefix: 'c7-catchup',
        // catch-up 仍使用精确 subject；点号 sessionId 在 NATS 中是多个 token。
        filterSubjects: `${nats.subjectPrefix}.${sessionId}.event`,
        // 同 start()：ordered consumer 不支持 DeliverPolicy.All，用 StartSequence 从头回放。
        deliver_policy: DeliverPolicy.StartSequence,
      });
      let pending = (await consumer.info()).num_pending;
      while (messages.length < this.config.maxEventsPerSession) {
        if (pending <= 0) {
          complete = true;
          break;
        }
        const remaining = deadline - this.now();
        if (remaining <= 0) break;
        const batch = await consumer.fetch({
          max_messages: Math.max(
            1,
            Math.min(CATCH_UP_FETCH_BATCH, this.config.maxEventsPerSession - messages.length),
          ),
          expires: Math.max(1, Math.min(CATCH_UP_FETCH_EXPIRES_MS, remaining)),
        });
        for await (const message of batch) {
          messages.push({
            subject: message.subject,
            data: message.string(),
            receivedAt: new Date(millis(message.info.timestampNanos)).toISOString(),
          });
          if (messages.length >= this.config.maxEventsPerSession) break;
        }
        pending = (await consumer.info()).num_pending;
        if (pending <= 0) {
          complete = true;
          break;
        }
      }

      if (!complete) {
        pending = (await consumer.info()).num_pending;
        if (pending <= 0) complete = true;
        else hasMore = true;
      }
      if (!complete) {
        error = this.now() >= deadline ? 'catch-up-timeout' : 'catch-up-limit';
      }
    } catch {
      complete = false;
      hasMore = false;
      error = 'catch-up-failed';
    } finally {
      if (consumer !== undefined) {
        try {
          await consumer.delete();
        } catch {
          // 临时消费者可能已被 server 回收；catch-up 的读取结果仍然有效。
        }
      }
    }

    return {
      messages,
      complete,
      hasMore,
      ...(error !== undefined ? { error } : {}),
    };
  }

  async close(): Promise<void> {
    this.stopped = true;
    const messages = this.messages;
    this.messages = undefined;
    if (messages !== undefined) {
      try {
        await messages.close();
      } catch {
        // 关闭阶段不再抛出，避免阻断进程退出。
      }
    }
    const consumer = this.consumer;
    this.consumer = undefined;
    if (consumer !== undefined) {
      try {
        await consumer.delete();
      } catch {
        // ordered consumer 可能是 ephemeral，删除失败不影响只读语义。
      }
    }
    const connection = this.connection;
    this.connection = undefined;
    this.jetstream = undefined;
    if (connection !== undefined) {
      try {
        await connection.close();
      } catch {
        // 同上。
      }
    }
  }
}
