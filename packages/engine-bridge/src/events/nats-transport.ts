import { randomUUID } from "node:crypto";
import {
  AckPolicy,
  DeliverPolicy,
  RetentionPolicy,
  ReplayPolicy,
  StorageType,
  StringCodec,
  connect,
  nanos,
  type JetStreamClient,
  type JetStreamManager,
  type KV,
  type NatsConnection,
  type Subscription,
} from "nats";
import type { CanonicalEventLike, Unsubscribe } from "./store.js";
import {
  NatsHeaderCasError,
  NatsEventStoreProtocolError,
  type NatsEventStoreTransport,
  type NatsHeaderEntry,
  type NatsPublishResult,
  type NatsSessionHeader,
} from "./nats-store.js";

export interface NatsJetStreamTransportOptions {
  readonly url: string;
  readonly stream: string;
  readonly subjectPrefix: string;
  readonly headerBucket: string;
  readonly timeoutMs: number;
  /** JetStream duplicate window（ms）；默认 120000，与 NATS 默认值一致。 */
  readonly duplicateWindowMs?: number;
  /** 单次 replay 最多读取的事件数，防止异常会话拖垮桥。默认 100000。 */
  readonly maxReplayEvents?: number;
  readonly clientName?: string;
}

const DEFAULT_DUPLICATE_WINDOW_MS = 120_000;
const DEFAULT_MAX_REPLAY_EVENTS = 100_000;
const REPLAY_BATCH = 500;

function headerKey(sessionId: string): string {
  return `header.${sessionId}`;
}

/**
 * JetStream `Nats-Msg-Id` 必须带 session 作用域：eventId 只保证进程内唯一，
 * 跨 session 复用（恢复/重放场景）时若直接用 eventId 会被 duplicate window 误去重。
 */
export function natsMessageId(sessionId: string, eventId: string): string {
  return `${sessionId}:${eventId}`;
}

function eventKey(sessionId: string, eventId: string): string {
  // eventId 来自调用方，可能含 KV key 非法字符；base64url 同时保持确定性与可逆性。
  return `event.${sessionId}.${Buffer.from(eventId, "utf8").toString("base64url")}`;
}

function parseJson<T>(raw: string, label: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new NatsEventStoreProtocolError(
      `${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function isNotFound(error: unknown): boolean {
  const candidate = error as { code?: unknown; api_error?: { code?: unknown; err_code?: unknown }; message?: unknown };
  const code = candidate?.code;
  const apiCode = candidate?.api_error?.err_code ?? candidate?.api_error?.code;
  if (code === "404" || code === 404 || apiCode === 404) return true;
  return typeof candidate?.message === "string" && /stream not found|bucket not found|no such stream|not found/i.test(candidate.message);
}

function isCasConflict(error: unknown): boolean {
  const candidate = error as {
    code?: unknown;
    api_error?: { code?: unknown; err_code?: unknown; description?: unknown };
    message?: unknown;
  };
  const apiCode = candidate?.api_error?.err_code ?? candidate?.api_error?.code;
  // 10071 = wrong last sequence (KV CAS)；10058/10059 = key exists / no message found。
  if (apiCode === 10071 || apiCode === 10058) return true;
  if (typeof candidate?.message === "string" && /wrong last sequence|wronglastsequence|key exists/i.test(candidate.message)) {
    return true;
  }
  return false;
}

/**
 * 真实 NATS JetStream 传输实现。
 *
 * - stream 只保存事件；Subject 为 `${subjectPrefix}.${sessionId}.event`。
 * - Header KV 保存 writer/lease/lastSequence/pending，以及 eventId -> event 索引。
 * - `Msg-Id=${sessionId}:${eventId}` 由 `publish` 的 msgID 设置，去重窗口由 stream 配置。
 */
export class NatsJetStreamTransport implements NatsEventStoreTransport {
  private readonly options: NatsJetStreamTransportOptions;
  private readonly codec = StringCodec();
  private connection: NatsConnection | null = null;
  private jetstream: JetStreamClient | null = null;
  private manager: JetStreamManager | null = null;
  private headerKv: KV | null = null;
  private ensurePromise: Promise<void> | null = null;
  private closed = false;

  constructor(options: NatsJetStreamTransportOptions) {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) {
      throw new TypeError("timeoutMs must be a positive safe integer");
    }
    this.options = options;
  }

  async ensure(): Promise<void> {
    if (this.closed) throw new Error("NATS transport is closed");
    // 客户端进入 closed（重连预算耗尽/服务端关闭）后允许下一次操作重新建连。
    if (this.connection !== null && this.connection.isClosed()) {
      this.connection = null;
      this.jetstream = null;
      this.manager = null;
      this.headerKv = null;
      this.ensurePromise = null;
    }
    if (this.ensurePromise === null) {
      this.ensurePromise = this.ensureInternal().catch((error: unknown) => {
        this.ensurePromise = null;
        throw error;
      });
    }
    await this.ensurePromise;
  }

  private async ensureInternal(): Promise<void> {
    if (this.connection === null || this.connection.isClosed()) {
      this.connection = await connect({
        servers: this.options.url,
        timeout: this.options.timeoutMs,
        reconnect: true,
        // 初次连接不能无限等待：启动期连不上要快速失败，由 main 决定是否退出。
        maxReconnectAttempts: 10,
        reconnectTimeWait: 500,
        waitOnFirstConnect: true,
        name: this.options.clientName ?? `dsh-engine-bridge-${randomUUID()}`,
      });
      this.jetstream = this.connection.jetstream();
      this.manager = await this.connection.jetstreamManager();
    }
    const manager = this.manager;
    const jetstream = this.jetstream;
    if (manager === null || jetstream === null) throw new Error("NATS JetStream manager is unavailable");

    const streamSubject = `${this.options.subjectPrefix}.>`;
    try {
      await manager.streams.info(this.options.stream);
    } catch (error) {
      if (!isNotFound(error)) throw error;
      try {
        await manager.streams.add({
          name: this.options.stream,
          subjects: [streamSubject],
          retention: RetentionPolicy.Limits,
          storage: StorageType.File,
          duplicate_window: nanos(this.options.duplicateWindowMs ?? DEFAULT_DUPLICATE_WINDOW_MS),
        });
      } catch (addError) {
        // 两个 bridge 同时启动时可能都先看到 404，后创建者在这里失败；
        // 只要另一个实例已成功建出 stream，就按成功处理。
        try {
          await manager.streams.info(this.options.stream);
        } catch {
          throw addError;
        }
      }
    }

    if (this.headerKv === null) {
      // views.kv 是 get-or-create；两个 bridge 同时启动也不会互相覆盖配置。
      this.headerKv = await jetstream.views.kv(this.options.headerBucket, {
        history: 1,
        storage: StorageType.File,
      });
    }
  }

  async readHeader(sessionId: string): Promise<NatsHeaderEntry | null> {
    await this.ensure();
    const kv = this.requireKv();
    const entry = await kv.get(headerKey(sessionId));
    if (entry === null) return null;
    const header = parseJson<NatsSessionHeader>(entry.string(), `header for ${sessionId}`);
    return { revision: entry.revision, header };
  }

  async createHeader(sessionId: string, header: NatsSessionHeader): Promise<NatsHeaderEntry> {
    await this.ensure();
    const kv = this.requireKv();
    try {
      const revision = await kv.create(headerKey(sessionId), this.codec.encode(JSON.stringify(header)));
      return { revision, header };
    } catch (error) {
      if (isCasConflict(error)) {
        throw new NatsHeaderCasError(`header for session ${sessionId} already exists`);
      }
      throw error;
    }
  }

  async updateHeader(
    sessionId: string,
    header: NatsSessionHeader,
    revision: number,
  ): Promise<NatsHeaderEntry> {
    await this.ensure();
    const kv = this.requireKv();
    try {
      const nextRevision = await kv.update(
        headerKey(sessionId),
        this.codec.encode(JSON.stringify(header)),
        revision,
      );
      return { revision: nextRevision, header };
    } catch (error) {
      if (isCasConflict(error)) {
        throw new NatsHeaderCasError(`header for session ${sessionId} revision ${revision} is stale`);
      }
      throw error;
    }
  }

  async getEventIndex(sessionId: string, eventId: string): Promise<CanonicalEventLike | null> {
    await this.ensure();
    const entry = await this.requireKv().get(eventKey(sessionId, eventId));
    if (entry === null) return null;
    return parseJson<CanonicalEventLike>(
      entry.string(),
      `event index for ${sessionId}/${eventId}`,
    );
  }

  async putEventIndex(event: CanonicalEventLike): Promise<void> {
    await this.ensure();
    await this.requireKv().put(
      eventKey(event.sessionId, event.eventId),
      this.codec.encode(JSON.stringify(event)),
    );
  }

  async publish(sessionId: string, event: CanonicalEventLike): Promise<NatsPublishResult> {
    await this.ensure();
    const js = this.jetstream;
    if (js === null) throw new Error("NATS JetStream client is unavailable");
    const ack = await js.publish(this.eventSubject(sessionId), this.codec.encode(JSON.stringify(event)), {
      msgID: natsMessageId(sessionId, event.eventId),
      timeout: this.options.timeoutMs,
      expect: { streamName: this.options.stream },
    });
    return { duplicate: ack.duplicate, streamSequence: ack.seq };
  }

  async fetchEvents(sessionId: string): Promise<readonly unknown[]> {
    await this.ensure();
    const manager = this.manager;
    const jetstream = this.jetstream;
    if (manager === null || jetstream === null) throw new Error("NATS JetStream is unavailable");

    const subject = this.eventSubject(sessionId);
    const info = await manager.consumers.add(this.options.stream, {
      filter_subject: subject,
      deliver_policy: DeliverPolicy.All,
      ack_policy: AckPolicy.Explicit,
      replay_policy: ReplayPolicy.Instant,
      max_ack_pending: 1_000,
      inactive_threshold: nanos(60_000),
    });
    const consumer = await jetstream.consumers.get(this.options.stream, info.name);
    const events: unknown[] = [];
    const max = this.options.maxReplayEvents ?? DEFAULT_MAX_REPLAY_EVENTS;

    try {
      // 不以 num_pending 作为唯一终止条件（ack 传播有延迟）；读到空批次才结束。
      while (true) {
        const remaining = max - events.length;
        const batch = Math.min(REPLAY_BATCH, remaining > 0 ? remaining : 1);
        const messages = await consumer.fetch({ max_messages: batch, expires: 1_000 });
        let count = 0;
        for await (const message of messages) {
          count += 1;
          events.push(parseJson<unknown>(message.string(), `event in stream for ${sessionId}`));
          message.ack();
        }
        if (count === 0) break;
        if (events.length > max) {
          throw new NatsEventStoreProtocolError(
            `session ${sessionId} has more than ${max} events; replay limit exceeded`,
          );
        }
      }
    } finally {
      try {
        await consumer.delete();
      } catch {
        // ephemeral consumer 清理失败不改变已读取数据。
      }
    }
    return events;
  }

  async subscribeLive(
    sessionId: string,
    onEvent: (event: unknown) => void,
    onError: (error: unknown) => void,
  ): Promise<Unsubscribe> {
    await this.ensure();
    const connection = this.connection;
    if (connection === null || connection.isClosed()) throw new Error("NATS connection is closed");

    const subscription: Subscription = connection.subscribe(this.eventSubject(sessionId), {
      callback: (error, message) => {
        if (error !== null) {
          onError(error);
          return;
        }
        try {
          onEvent(parseJson<unknown>(this.codec.decode(message.data), "live event"));
        } catch (parseError) {
          onError(parseError);
        }
      },
    });

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      subscription.unsubscribe();
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const connection = this.connection;
    this.connection = null;
    this.jetstream = null;
    this.manager = null;
    this.headerKv = null;
    this.ensurePromise = null;
    if (connection !== null && !connection.isClosed()) {
      try {
        await connection.flush();
      } catch {
        // 关闭前 flush 失败不应阻止 close。
      }
      await connection.close();
    }
  }

  private requireKv(): KV {
    if (this.headerKv === null) throw new Error("NATS header KV is not initialized");
    return this.headerKv;
  }

  private eventSubject(sessionId: string): string {
    return `${this.options.subjectPrefix}.${sessionId}.event`;
  }
}
