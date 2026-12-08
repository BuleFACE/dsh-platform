/**
 * B32-I05 · NATS 持久化后端写路径。
 *
 * 实现 seam 写侧契约：`create` 建档取写属主、`append` 续接连续批次、
 * `flush` 是唯一持久屏障；同一事件标识重复 append 不产生重复序号（幂等）。
 *
 * 传输约定（设计 v2.5 §3.3 第 7 条）：
 * - 事件主题 `<subjectPrefix>.<sessionId>.event`；
 * - `Nats-Msg-Id` = `<sessionId>:seq:<seq>`。seam 事件体没有 `eventId` 字段
 *   （envelope 校验拒绝额外键），会话内稳定标识取事件自带的 `seq`，与 G-3
 *   门桩 `msgID=<sid>:<seq>` 口径一致；
 * - header / 水位落 header KV（键为会话 id），读路径与租约归 I06。
 *
 * 本文件只依赖下面的 {@link NatsWriteTransport} 端口，真实 nats 客户端适配
 * 由装配层注入；测试用内存假传输驱动，不连 JetStream。`src/index.ts` 导出归
 * I04 一次性列全，本条不改。
 */
import {
  assertContiguous,
  assertStoredId,
  assertVersion,
  materializeAppendBatch,
  materializeCreateHeader,
  SessionAlreadyExistsError,
  SessionHandleClosedError,
  type SessionHandle,
  type SessionHandleReadResult,
  type SessionPersistenceCreateOptions,
} from '@deepseek-ai/dsh-session-persistence';
import {
  SessionLogOffset,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
  type SessionSeedEventState,
} from '@deepseek-ai/dsh-session';
import { composeMsgId } from './types.js';

/** 一条已发布事件的传输回执。`duplicate` 表示命中流去重窗口，未分配新序号。 */
export interface PublishedMessage {
  readonly streamSeq: number;
  readonly duplicate: boolean;
}

/**
 * 写路径传输端口：事件发布与 header KV 读写。真实 nats 适配与内存假传输都
 * 实现这组方法；租约 CAS、open/stat/list 归 I06，不在写路径端口内。
 */
export interface NatsWriteTransport {
  /** 向事件流发布一条会话事件；返回流序号与是否重复。 */
  publish(subject: string, msgId: string, body: unknown): Promise<PublishedMessage>;
  /** 读取会话 header 记录；不存在返回 `null`。 */
  readHeader(sessionId: SessionId): Promise<StoredHeaderRecord | null>;
  /** 写入（覆盖）会话 header 记录。 */
  putHeader(sessionId: SessionId, record: StoredHeaderRecord): Promise<void>;
}

/** header KV 中持久化的会话元数据记录。 */
export interface StoredHeaderRecord {
  /** 已校验、深快照的不可变会话头。 */
  readonly header: SessionHeader;
  /** 分叉继承前缀长度（未分叉为 0）。 */
  readonly inheritedEventCount: number;
  /** 已持久化的事件条数（逻辑水位）。 */
  readonly eventCount: number;
  /** 是否已经 `flush` 屏障物化，对其他进程可见。 */
  readonly materialized: boolean;
}

/** 写路径配置。 */
export interface NatsWriteStoreConfig {
  /** 主题前缀，拼接为 `<prefix>.<sid>.event`。 */
  readonly subjectPrefix: string;
}

/** 事件主题：`<prefix>.<sessionId>.event`。 */
function eventSubject(prefix: string, sessionId: SessionId): string {
  return `${prefix}.${String(sessionId)}.event`;
}

/** 写入流的消息体信封；`event` 为已深快照的 seam 事件。 */
function eventBody(sessionId: SessionId, event: SessionEvent): Record<string, unknown> {
  return {
    sessionId: String(sessionId),
    seq: event.seq,
    event,
  };
}

/**
 * 写句柄：一个会话的单一写通道。读侧 `read` 只读本句柄已接受的日志
 * （写句柄读自己写入的前缀）；`append` 最佳尽力，`flush` 才是持久屏障。
 */
export class NatsWriteHandle implements SessionHandle {
  readonly access = 'write' as const;
  /** 本句柄已接受（已入本后端实例可见前缀）的事件，按逻辑 seq 升序。 */
  private events: SessionEvent[];
  /** 已接受事件的 seq 集合，用于重复 append 幂等识别。 */
  private readonly committedSeqs = new Set<number>();
  private closed = false;

  constructor(
    private readonly transport: NatsWriteTransport,
    private readonly subjectPrefix: string,
    readonly header: SessionHeader,
    readonly inheritedEventCount: SessionLogOffset,
    /** 句柄关闭时从所属 store 的注册表摘除。 */
    private readonly release: () => void,
    /**
     * 续接种子事件：从已存会话恢复时，用已校验的历史事件初始化句柄日志。
     * 默认空数组（建档路径）；可选入参，向后兼容既有调用与断言。
     */
    seed: readonly SessionEvent[] = [],
  ) {
    this.events = [...seed];
    for (const event of seed) this.committedSeqs.add(event.seq);
  }

  get id(): SessionId {
    return this.header.id;
  }

  async read(offset = 0, length?: number): Promise<SessionHandleReadResult> {
    this.assertOpen();
    const start = Number(offset);
    const slice = length === undefined
      ? this.events.slice(start)
      : this.events.slice(start, start + Number(length));
    // 外层数组归调用方；事件值来自 materialize 深快照，按 detached 交付。
    const eventState: SessionSeedEventState = 'detached';
    return { eventState, events: [...slice] };
  }

  async append(events: readonly SessionEvent[], _options?: { signal?: AbortSignal }): Promise<void> {
    this.assertOpen();
    const batch = materializeAppendBatch(events);
    // 幂等：同一 seq 的事件标识已接受过，跳过且不分配新序号；剩余新批次仍须
    // 从当前水位连续续接（缺口由 assertContiguous 拒绝，不静默跳过）。
    const fresh = batch.filter((event) => !this.committedSeqs.has(event.seq));
    assertContiguous(this.id, fresh, this.events.length);
    for (const event of fresh) {
      const subject = eventSubject(this.subjectPrefix, this.id);
      const msgId = composeMsgId(this.id, `seq:${event.seq}`);
      await this.transport.publish(subject, msgId, eventBody(this.id, event));
      this.events.push(event);
      this.committedSeqs.add(event.seq);
    }
  }

  async flush(_options?: { signal?: AbortSignal }): Promise<void> {
    this.assertOpen();
    // 持久屏障：header KV 落事件水位与物化标记；事件已随 publish 应答入流，
    // 此处保证元数据与前缀一致落盘，空会话也据此变为可 list。
    await this.transport.putHeader(this.id, {
      header: this.header,
      inheritedEventCount: Number(this.inheritedEventCount),
      eventCount: this.events.length,
      materialized: true,
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // close 完成在飞持久化后释放属主；屏障失败不阻断关闭（句柄不再可用）。
    await this.flush().catch(() => undefined);
    this.release();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private assertOpen(): void {
    if (this.closed) throw new SessionHandleClosedError(this.id, 'operation');
  }
}

/**
 * 写路径服务侧入口：建档、句柄注册表（同实例单写者）与服务级 `flush`。
 * `open`/`stat`/`list` 与跨进程租约归 I06；本类只承载写侧。
 */
export class NatsWriteStore {
  private readonly handles = new Map<SessionId, NatsWriteHandle>();

  constructor(
    private readonly transport: NatsWriteTransport,
    private readonly config: NatsWriteStoreConfig,
  ) {}

  /**
   * 建档并取写属主。header 经官方契约校验与深快照；已存在的会话拒绝重复建档。
   * @param header 不可变会话头。
   * @param options 取消信号与继承前缀长度；分叉 `parentSource` 归后续 issue。
   */
  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<NatsWriteHandle> {
    const materialized = materializeCreateHeader(header);
    assertStoredId(materialized.id, materialized);
    assertVersion(materialized);
    const existing = await this.transport.readHeader(materialized.id);
    if (existing !== null) throw new SessionAlreadyExistsError(materialized.id);
    const inheritedEventCount = SessionLogOffset(options?.inheritedEventCount ?? 0);
    const handle = new NatsWriteHandle(
      this.transport,
      this.config.subjectPrefix,
      materialized,
      inheritedEventCount,
      () => this.handles.delete(materialized.id),
    );
    await this.transport.putHeader(materialized.id, {
      header: materialized,
      inheritedEventCount: Number(inheritedEventCount),
      eventCount: 0,
      materialized: false,
    });
    this.handles.set(materialized.id, handle);
    return handle;
  }

  /**
   * 续接一条已存会话的写句柄（B32-I08b-2a）。与 `create` 不同：不建档、不重写
   * header、不检查占用冲突；调用方已先读过 header、认领写属主并取回已校验事件。
   * 注册表与 release 摘除逻辑与 `create` 一致。
   *
   * @param header 已校验、深快照的不可变会话头。
   * @param inheritedEventCount 分叉继承前缀长度（未分叉为 0）。
   * @param seed 已校验的历史事件，作为句柄日志前缀。
   */
  async openWrite(
    header: SessionHeader,
    inheritedEventCount: SessionLogOffset,
    seed: readonly SessionEvent[],
  ): Promise<NatsWriteHandle> {
    const handle = new NatsWriteHandle(
      this.transport,
      this.config.subjectPrefix,
      header,
      inheritedEventCount,
      () => this.handles.delete(header.id),
      seed,
    );
    this.handles.set(header.id, handle);
    return handle;
  }

  /** 服务级屏障：一次性 flush 本实例所有活动写句柄；任一失败聚合抛出。 */
  async flush(): Promise<void> {
    const failures: unknown[] = [];
    for (const handle of [...this.handles.values()]) {
      try {
        await handle.flush();
      } catch (error: unknown) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, 'session persistence flush failed');
    }
  }

  /** 关闭本实例全部写句柄（释放属主、排空在飞写入）。 */
  async close(): Promise<void> {
    for (const handle of [...this.handles.values()]) {
      await handle.close();
    }
  }
}
