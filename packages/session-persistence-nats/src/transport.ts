/**
 * B32-I08b-2a · NATS 传输适配层。
 *
 * 分层口径：
 * - {@link NatsConnector} 是可注入连接端口：真实实现由 `nats@2.29.3` 惰性建连，
 *   单测注入内存假 connector，不连真 NATS；
 * - {@link NatsTransport} 在端口之上实现写侧 {@link NatsWriteTransport} 与读侧
 *   {@link NatsReadTransport}，负责主题过滤、stream seq → 0 起连续偏移映射、
 *   前缀被流上限裁掉时的 {@link SESSION_EVENTS_TRIMMED} 判定。
 *
 * 事件主题：`<subjectPrefix>.<sessionId>.event`（现网/设计口径 `dsh.session.<sid>.event`）。
 * header 落 KV（键为会话 id）：写侧 `putHeader`，读侧 `readHeader/listHeaders/putHeaderCas`。
 *
 * 不确定性边界：真实 nats 客户端适配（建连、JetStream 流/消费者、KV CAS、drain）
 * 结构照桥侧已真机验证的 `nats-transport.ts` 写法落地；本地无 `node_modules` 跑不了
 * vitest/tsc，真实链路只能靠 CI + 真机复验，本条不把未验行为写成已验。
 */
import {
  AckPolicy,
  DeliverPolicy,
  ReplayPolicy,
  RetentionPolicy,
  StorageType,
  StringCodec,
  connect,
  nanos,
  type JetStreamClient,
  type JetStreamManager,
  type KV,
  type NatsConnection,
} from 'nats';
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session';
import { mapStreamSeqToOffset, SESSION_EVENTS_TRIMMED } from './types.js';
import type {
  NatsWriteTransport,
  PublishedMessage,
  StoredHeaderRecord,
} from './write-store.js';
import {
  NatsCasConflictError,
  type LeasedHeaderRecord,
  type NatsReadTransport,
  type StoredEvent,
} from './read-store.js';

/** 流内一条原始消息：JetStream 传输序号 + 订阅主题 + Msg-Id + 信封体。 */
export interface RawStreamMessage {
  readonly subject: string;
  readonly msgId: string;
  readonly streamSeq: number;
  readonly body: unknown;
}

/**
 * 连接端口（可注入）。真实实现封装 `nats@2.29.3` 客户端；测试用内存假实现。
 * 端口只暴露 store 需要的原语，不含主题/偏移映射口径（那一层归 {@link NatsTransport}）。
 */
export interface NatsConnector {
  /** 向事件流发布一条消息；返回流序号与是否命中去重窗口。 */
  publish(subject: string, msgId: string, body: unknown): Promise<PublishedMessage>;
  /** 按主题读取该会话的全部保留消息（实现侧按 stream seq 升序返回）。 */
  readStream(subject: string): Promise<readonly RawStreamMessage[]>;
  /** 读取会话 header 记录；不存在返回 `null`。 */
  readHeader(sessionId: SessionId): Promise<LeasedHeaderRecord | null>;
  /**
   * 读取 **canonical（桥侧 I07）header**：`header.<sid>`（v1 形状）。
   *
   * 过渡期（I08b-2c/(b)）canonical 事件的唯一写手是桥侧，因此「流被裁没被裁」
   * 的判定起点只能取这里（BD35 定案 P-a）；本后端 `pheader.<sid>` 只作观测。
   * 不存在返回 `null`（引擎独占写手的 I08b-4 之后才是常态）。
   */
  readCanonicalHeader(sessionId: SessionId): Promise<CanonicalHeaderRecord | null>;
  /** 覆盖写会话 header 记录（非 CAS）。 */
  putHeader(sessionId: SessionId, record: StoredHeaderRecord): Promise<void>;
  /** 列出 KV 中全部会话 header 记录。 */
  listHeaders(): Promise<readonly LeasedHeaderRecord[]>;
  /** CAS 写 header；修订号不符抛 {@link NatsCasConflictError}，返回新修订号。 */
  putHeaderCas(
    sessionId: SessionId,
    record: LeasedHeaderRecord,
    expectedRevision: number,
  ): Promise<number>;
  /** drain 连接：关闭订阅并断开 connector。 */
  close(): Promise<void>;
}

/**
 * canonical header 的读侧投影：过渡期只需要 `lastSequence`（桥侧 0 起自增的
 * 最后一条事件序号），据此得到该会话应有的事件条数 `lastSequence + 1`。
 */
export interface CanonicalHeaderRecord {
  readonly lastSequence: number;
}

/**
 * 前缀事件已被流上限裁掉：保留下来的日志与 KV header 登记的水位对不上，
 * 拒绝进入半截回放（BD20，设计 v2.4 §3.4.5）。错误码固定为
 * {@link SESSION_EVENTS_TRIMMED}。
 */
export class NatsEventsTrimmedError extends Error {
  readonly code = SESSION_EVENTS_TRIMMED;

  constructor(
    readonly sessionId: SessionId,
    readonly expectedEventCount: number,
    readonly retainedCount: number,
  ) {
    super(
      `session "${sessionId}": events trimmed by stream retention ` +
        `(expected ${expectedEventCount}, retained ${retainedCount}); refusing half-log replay`,
    );
    this.name = 'NatsEventsTrimmedError';
  }
}

/** 读/写传输共用的静态配置。 */
export interface NatsTransportConfig {
  /** 主题前缀，拼接为 `<prefix>.<sid>.event`。 */
  readonly subjectPrefix: string;
}

/** 真实 nats 连接器选项。 */
export interface NatsJetStreamConnectorOptions {
  /** NATS 服务地址，如 `nats://nats:4222`。 */
  readonly url: string;
  /** 会话事件流名（现网 `DSH_SESSIONS`）。 */
  readonly stream: string;
  /** header KV 桶名（现网 `dsh_session_headers`）。 */
  readonly kvBucket: string;
  /** 主题前缀，拼接为 `<prefix>.<sid>.event`。 */
  readonly subjectPrefix: string;
  /** 客户端连接名（诊断用）。 */
  readonly clientName?: string;
  /** 首连/操作超时 ms；默认 5000。 */
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const REPLAY_BATCH = 500;
const DEFAULT_MAX_REPLAY_EVENTS = 100_000;

function eventSubject(prefix: string, sessionId: SessionId): string {
  return `${prefix}.${String(sessionId)}.event`;
}

/**
 * 本后端在 header KV 桶里的键前缀（B32-I08b-2c / BD33 过渡态）。
 *
 * 同一 KV 桶 `dsh_session_headers` 里存在三套键：
 * - `header.<sid>`：**桥侧自研 `NatsEventStore` 的写者租约记录（v1 形状）**，是
 *   resume / `eventCount` / `lastSequence` 的唯一权威，本后端**只读不写**（本归属
 *   在 I08b-4 才翻转为引擎独占）；
 * - `event.<sid>.<b64>`：桥侧 msgId 去重键，与本后端无关；
 * - `pheader.<sid>`：**本后端的记账命名空间**（seam header 快照 + eventCount，
 *   v4 形状）。与桥侧键空间分离，避免两侧对同一个键写入互不兼容的 schema（BD33）。
 *
 * 为什么同桶改前缀而不是新开桶：桶名在 `NatsJetStreamConnectorOptions.kvBucket`
 * 里全链路透传，新开桶要动装配配置与既有桶初始化路径；同桶换前缀只改键构造一
 * 处，可逆、单点，失败也只影响本后端自身条目（BD33 决断的过渡方案 ②）。
 */
const PERSIST_HEADER_KEY_PREFIX = 'pheader.';

/**
 * 桥侧 canonical header 键前缀（`header.<sid>`，v1 写者租约 + `lastSequence`）。
 *
 * 本后端**只读不写**：它是 resume / canonical 事件条数的唯一权威（BD33 ② / BD35 P-a）。
 * 与 `pheader.`、`event.` 同桶共存，读侧按前缀区分。
 */
const CANONICAL_HEADER_KEY_PREFIX = 'header.';

/** 本后端 header 键（导出以便单测断言命名空间，防止回退成 `header.`）。 */
export function persistHeaderKey(sessionId: SessionId): string {
  return `${PERSIST_HEADER_KEY_PREFIX}${String(sessionId)}`;
}

function kvKey(sessionId: SessionId): string {
  return persistHeaderKey(sessionId);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 记录形状校验：header 必须是带字符串 id 的对象，否则不是本后端的 header 记录。 */
function isHeaderRecordShape(record: LeasedHeaderRecord): boolean {
  const value: unknown = record;
  if (!isPlainRecord(value)) return false;
  const header = value.header;
  return isPlainRecord(header) && typeof header.id === 'string' && header.id.length > 0;
}

/** 写侧事件信封体为 `{ sessionId, seq, event }`；兼容直传事件体的假连接。 */
function extractEvent(body: unknown): SessionEvent {
  if (isPlainRecord(body) && isPlainRecord(body.event)) {
    return body.event as SessionEvent;
  }
  return body as SessionEvent;
}

function parseJson<T>(raw: string, label: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (error: unknown) {
    throw new Error(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parseLeasedRecord(parsed: Record<string, unknown>, revision: number): LeasedHeaderRecord {
  return {
    header: parsed.header as SessionHeader,
    inheritedEventCount: Number(parsed.inheritedEventCount ?? 0),
    eventCount: Number(parsed.eventCount ?? 0),
    materialized: parsed.materialized === true,
    owner: typeof parsed.owner === 'string' ? parsed.owner : null,
    leaseExpiresAt: typeof parsed.leaseExpiresAt === 'number' ? parsed.leaseExpiresAt : null,
    revision,
  };
}

/**
 * store 端口适配层：在 {@link NatsConnector} 之上补主题过滤、偏移映射与
 * TRIMMED 判定。不直接持有 nats 客户端，便于单测注入假 connector。
 */
export class NatsTransport implements NatsWriteTransport, NatsReadTransport {
  constructor(
    private readonly connector: NatsConnector,
    private readonly config: NatsTransportConfig,
  ) {}

  async publish(subject: string, msgId: string, body: unknown): Promise<PublishedMessage> {
    return this.connector.publish(subject, msgId, body);
  }

  async readHeader(sessionId: SessionId): Promise<LeasedHeaderRecord | null> {
    return this.connector.readHeader(sessionId);
  }

  async putHeader(sessionId: SessionId, record: StoredHeaderRecord): Promise<void> {
    return this.connector.putHeader(sessionId, record);
  }

  async listHeaders(): Promise<readonly LeasedHeaderRecord[]> {
    const records = await this.connector.listHeaders();
    // 同桶混住桥 event store 的去重键（BD32）：键空间已在真实 connector 侧按前缀过滤，
    // 这里再挡一道形状不对的记录，避免把非本后端条目喂给 read-store 的 list()。
    return records.filter(isHeaderRecordShape);
  }

  async putHeaderCas(
    sessionId: SessionId,
    record: LeasedHeaderRecord,
    expectedRevision: number,
  ): Promise<number> {
    return this.connector.putHeaderCas(sessionId, record, expectedRevision);
  }

  /**
   * 读回该会话事件：按 `<prefix>.<sid>.event` 主题过滤，stream seq 升序后映射为
   * 0 起连续偏移。
   *
   * **TRIMMED 判定权（BD35 定案 P-a）**：判定基准取 canonical（桥侧 `header.<sid>`）
   * 的 `lastSequence + 1`，与实读条数、流首条业务 seq（必须从 0 起）互校；本后端
   * `pheader.<sid>` 的 `eventCount` **不参与判定**——它是引擎侧会话日志长度（含不透传
   * 的增量事件），与 canonical 落流条数本来就不是同一集合，拿它当 expected 属越权。
   * 仅在无 canonical header（引擎独占写手的 I08b-4 之后才是常态）时退回本包水位兜底。
   */
  async readEvents(sessionId: SessionId): Promise<readonly StoredEvent[]> {
    const own = await this.connector.readHeader(sessionId);
    const canonical = await this.connector.readCanonicalHeader(sessionId);
    const subject = eventSubject(this.config.subjectPrefix, sessionId);
    const raw = await this.connector.readStream(subject);
    const ordered = [...raw].sort((a, b) => a.streamSeq - b.streamSeq);

    if (canonical !== null) {
      const expected = canonical.lastSequence + 1;
      if (ordered.length !== expected) {
        throw new NatsEventsTrimmedError(sessionId, expected, ordered.length);
      }
      const first = ordered[0];
      if (first !== undefined) {
        const firstSeq = extractEvent(first.body).seq;
        // canonical 序号从 0 起（桥侧按会话内计数），首条 seq 大于 0 即前缀已被裁掉。
        if (firstSeq !== 0) {
          throw new NatsEventsTrimmedError(sessionId, 0, firstSeq);
        }
      }
    } else if (own !== null) {
      // 兜底：无桥侧 header 时按本包记账水位判（I08b-4 后本包成为唯一写手，此路径转正）。
      if (ordered.length !== own.eventCount) {
        throw new NatsEventsTrimmedError(sessionId, own.eventCount, ordered.length);
      }
      const first = ordered[0];
      if (first !== undefined) {
        const firstEvent = extractEvent(first.body);
        if (firstEvent.seq !== own.inheritedEventCount) {
          throw new NatsEventsTrimmedError(sessionId, own.inheritedEventCount, firstEvent.seq);
        }
      }
    }

    return ordered.map((item, index) => ({
      seq: mapStreamSeqToOffset(index),
      event: extractEvent(item.body),
    }));
  }

  /** drain：交回 connector 关闭连接与订阅。 */
  async close(): Promise<void> {
    await this.connector.close();
  }
}

/**
 * 真实 NATS JetStream 连接器（`nats@2.29.3`）。
 *
 * 连接惰性建立：构造只存选项，首次操作才 `connect()`；插件挂载（apply）阶段
 * 不阻塞、不连真 NATS。流/KV 取 get-or-create 口径，与桥侧真机实现一致。
 *
 * 真机待验项：JetStream 消费者拉取批量、KV 键列举、CAS 错误码匹配、drain 顺序
 * 在生产流（8 GiB / discard=old）下的实际行为，需 I08b-2 真机段复验。
 */
export class NatsJetStreamConnector implements NatsConnector {
  private readonly options: NatsJetStreamConnectorOptions;
  private readonly codec = StringCodec();
  private connection: NatsConnection | null = null;
  private jetstream: JetStreamClient | null = null;
  private manager: JetStreamManager | null = null;
  private headerKv: KV | null = null;
  private ensurePromise: Promise<void> | null = null;
  private closed = false;

  constructor(options: NatsJetStreamConnectorOptions) {
    this.options = options;
  }

  async publish(subject: string, msgId: string, body: unknown): Promise<PublishedMessage> {
    await this.ensure();
    const js = this.jetstream;
    if (js === null) throw new Error('NATS JetStream client is unavailable');
    const ack = await js.publish(subject, this.codec.encode(JSON.stringify(body)), {
      msgID: msgId,
      timeout: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      expect: { streamName: this.options.stream },
    });
    return { streamSeq: ack.seq, duplicate: ack.duplicate };
  }

  async readStream(subject: string): Promise<readonly RawStreamMessage[]> {
    await this.ensure();
    const manager = this.manager;
    const jetstream = this.jetstream;
    if (manager === null || jetstream === null) throw new Error('NATS JetStream is unavailable');

    const info = await manager.consumers.add(this.options.stream, {
      filter_subject: subject,
      deliver_policy: DeliverPolicy.All,
      ack_policy: AckPolicy.Explicit,
      replay_policy: ReplayPolicy.Instant,
      max_ack_pending: 1_000,
      inactive_threshold: nanos(60_000),
    });
    const consumer = await jetstream.consumers.get(this.options.stream, info.name);
    const messages: RawStreamMessage[] = [];
    const max = DEFAULT_MAX_REPLAY_EVENTS;

    try {
      // 不以 num_pending 作为唯一终止条件（ack 传播有延迟）；读到空批次才结束。
      while (true) {
        const remaining = max - messages.length;
        const batch = Math.min(REPLAY_BATCH, remaining > 0 ? remaining : 1);
        const batchMessages = await consumer.fetch({ max_messages: batch, expires: 1_000 });
        let count = 0;
        for await (const message of batchMessages) {
          count += 1;
          const headers = message.headers;
          messages.push({
            subject: message.subject,
            msgId: headers?.get('Nats-Msg-Id') ?? '',
            streamSeq: message.info?.streamSequence ?? 0,
            body: parseJson(message.string(), `event in stream for ${subject}`),
          });
          message.ack();
        }
        if (count === 0) break;
        if (messages.length > max) {
          throw new Error(`subject ${subject} has more than ${max} events; replay limit exceeded`);
        }
      }
    } finally {
      try {
        await consumer.delete();
      } catch {
        // 临时消费者清理失败不改变已读取数据。
      }
    }
    return messages;
  }

  async readHeader(sessionId: SessionId): Promise<LeasedHeaderRecord | null> {
    await this.ensure();
    const entry = await this.requireKv().get(kvKey(sessionId));
    if (entry === null) return null;
    return parseLeasedRecord(parseJson(entry.string(), `header for ${sessionId}`), entry.revision);
  }

  /**
   * 读桥侧 canonical header（`header.<sid>`，v1 形状）的 `lastSequence`。
   *
   * 只读、不写、不做 schema 校验（v1 与 v4 不同源，BD33）：拿不到数值就返回 `null`，
   * 由 {@link NatsTransport.readEvents} 退回本包水位兜底，绝不在这里猜。
   */
  async readCanonicalHeader(sessionId: SessionId): Promise<CanonicalHeaderRecord | null> {
    await this.ensure();
    const key = `${CANONICAL_HEADER_KEY_PREFIX}${String(sessionId)}`;
    let entry: { string(): string } | null;
    try {
      entry = await this.requireKv().get(key);
    } catch {
      return null; // 键不存在（部分 nats.js 版本 get 缺键会抛）——按「无 canonical」处理。
    }
    if (entry === null) return null;
    const parsed = parseJson(entry.string(), `canonical header for ${sessionId}`) as Record<
      string,
      unknown
    >;
    const lastSequence = Number(parsed.lastSequence);
    if (!Number.isFinite(lastSequence) || lastSequence < 0) return null;
    return { lastSequence };
  }

  async putHeader(sessionId: SessionId, record: StoredHeaderRecord): Promise<void> {
    await this.ensure();
    await this.requireKv().put(kvKey(sessionId), this.codec.encode(JSON.stringify(record)));
  }

  async listHeaders(): Promise<readonly LeasedHeaderRecord[]> {
    await this.ensure();
    const kv = this.requireKv();
    const keys = await kv.keys();
    const records: LeasedHeaderRecord[] = [];
    for await (const key of keys) {
      // 同桶里另住桥侧 event store 的 `header.<sid>`（写者租约，v1 形状）与
      // `event.<sid>.<msgId>`（去重键）；本后端只认自己的 `pheader.<sid>` 键空间，
      // 其余一律跳过（BD32 读侧过滤 + BD33 命名空间分离）。
      if (!key.startsWith(PERSIST_HEADER_KEY_PREFIX)) continue;
      const entry = await kv.get(key);
      if (entry === null) continue;
      records.push(parseLeasedRecord(parseJson(entry.string(), `header for ${key}`), entry.revision));
    }
    return records;
  }

  async putHeaderCas(
    sessionId: SessionId,
    record: LeasedHeaderRecord,
    expectedRevision: number,
  ): Promise<number> {
    await this.ensure();
    const kv = this.requireKv();
    try {
      return await kv.update(kvKey(sessionId), this.codec.encode(JSON.stringify(record)), expectedRevision);
    } catch (error: unknown) {
      if (isCasConflict(error)) throw new NatsCasConflictError(sessionId, expectedRevision);
      throw error;
    }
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

  private async ensure(): Promise<void> {
    if (this.closed) throw new Error('NATS transport is closed');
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
        timeout: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        reconnect: true,
        maxReconnectAttempts: 10,
        reconnectTimeWait: 500,
        waitOnFirstConnect: true,
        name: this.options.clientName ?? 'dsh-session-persistence-nats',
      });
      this.jetstream = this.connection.jetstream();
      this.manager = await this.connection.jetstreamManager();
    }
    const manager = this.manager;
    const jetstream = this.jetstream;
    if (manager === null || jetstream === null) throw new Error('NATS JetStream manager is unavailable');

    const streamSubject = `${this.options.subjectPrefix}.>`;
    try {
      await manager.streams.info(this.options.stream);
    } catch (error: unknown) {
      if (!isNotFound(error)) throw error;
      await manager.streams.add({
        name: this.options.stream,
        subjects: [streamSubject],
        retention: RetentionPolicy.Limits,
        storage: StorageType.File,
        duplicate_window: nanos(120_000),
      });
    }

    if (this.headerKv === null) {
      this.headerKv = await jetstream.views.kv(this.options.kvBucket, {
        history: 1,
        storage: StorageType.File,
      });
    }
  }

  private requireKv(): KV {
    if (this.headerKv === null) throw new Error('NATS header KV is not initialized');
    return this.headerKv;
  }
}

/**
 * 装配工厂：惰性构造真实连接器并包成 store 端口适配层。apply 阶段只构造对象，
 * 不建连；首次发布/读操作才触发连接器 `ensure()`。
 */
export function createNatsTransport(options: NatsJetStreamConnectorOptions): NatsTransport {
  return new NatsTransport(new NatsJetStreamConnector(options), {
    subjectPrefix: options.subjectPrefix,
  });
}

function isNotFound(error: unknown): boolean {
  const candidate = error as {
    code?: unknown;
    api_error?: { code?: unknown; err_code?: unknown };
    message?: unknown;
  };
  const code = candidate?.code;
  const apiCode = candidate?.api_error?.err_code ?? candidate?.api_error?.code;
  return (
    code === '404' ||
    code === 404 ||
    apiCode === 404 ||
    (typeof candidate?.message === 'string' &&
      /stream not found|bucket not found|no such stream|not found/i.test(candidate.message))
  );
}

function isCasConflict(error: unknown): boolean {
  const candidate = error as {
    api_error?: { code?: unknown; err_code?: unknown };
    message?: unknown;
  };
  const apiCode = candidate.api_error?.err_code ?? candidate.api_error?.code;
  // 10071 = wrong last sequence（KV CAS）；10058/10059 = key exists / no message found。
  return (
    apiCode === 10071 ||
    apiCode === 10058 ||
    (typeof candidate?.message === 'string' &&
      /wrong last sequence|wronglastsequence|key exists/i.test(candidate.message))
  );
}
