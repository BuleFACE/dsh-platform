/**
 * B32-I08b-2a · `SessionPersistence` 子类装配。
 *
 * 组合 {@link NatsWriteStore}（写侧建档/句柄/服务级屏障）与 {@link NatsReadStore}
 * （读侧 stat/list/openRead/租约认领），实现 seam 抽象 {@link SessionPersistence}
 * 的服务级五方法：`create` / `open` / `flush` / `stat` / `list`。
 *
 * 生命周期：构造即经 seam `super(ctx)` 注册 `sessionPersistence` 服务；disposer
 * 挂到 owning fiber，卸载时按 `writeStore.close()` → `readStore.close()` →
 * `transport.close()` 顺序排空，最终 drain 连接。
 */
import type { Context } from '@deepseek-ai/cordis';
import {
  SessionPersistence,
  SessionPersistenceNotFoundError,
  type SessionAccess,
  type SessionHandle,
  type SessionPersistenceCreateOptions,
  type SessionPersistenceListOptions,
  type SessionPersistenceOpenOptions,
  type SessionPersistenceSnapshot,
  type SessionPersistenceStatOptions,
} from '@deepseek-ai/dsh-session-persistence';
import {
  SessionLogOffset,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
} from '@deepseek-ai/dsh-session';
import { NatsWriteStore, type NatsWriteTransport } from './write-store.js';
import { NatsReadStore, type NatsReadTransport } from './read-store.js';

/** 持久化服务装配配置。 */
export interface NatsSessionPersistenceConfig {
  /** 主题前缀，拼接为 `<prefix>.<sid>.event`。 */
  readonly subjectPrefix: string;
  /** 本实例标识（写归属登记用）。 */
  readonly instanceId: string;
  /** 租约有效期 ms。 */
  readonly leaseTtlMs: number;
}

/** 同时满足写侧与读侧端口、可 drain 关闭的传输适配。 */
type PersistenceTransport = NatsWriteTransport &
  NatsReadTransport & { close(): Promise<void> };

/**
 * NATS 后端 `SessionPersistence` 实现。方法签名以 seam 抽象类为准，不自写契约。
 *
 * **过渡态设计意图（B32-I08b-2c / BD33 ②，interim 不是 bug）**：
 * - 写侧只记账（`pheader.<sid>`），不发布 canonical 事件；事件由桥侧 I07
 *   `NatsEventStore` 写进 `dsh.session.<sid>.event`；
 * - 读侧照旧从 NATS 流读 `<prefix>.<sid>.event`，因此引擎 `resume` 读到的永远是
 *   **与桥侧同源**的 canonical 事件（单一权威在桥侧），两侧计数天然一致；
 * - 桥侧退位、引擎独占写与 header 权威，是 `B32-I08b-4`（tier=A，需镜像重建通道）
 *   的翻转目标，届时才启用 `publish` 与 `header.<sid>` 键空间。
 */
export class NatsSessionPersistence extends SessionPersistence {
  private readonly writeStore: NatsWriteStore;
  private readonly readStore: NatsReadStore;
  private readonly transport: PersistenceTransport;
  private disposed = false;

  constructor(ctx: Context, transport: PersistenceTransport, config: NatsSessionPersistenceConfig) {
    super(ctx);
    this.transport = transport;
    this.writeStore = new NatsWriteStore(transport, { subjectPrefix: config.subjectPrefix });
    this.readStore = new NatsReadStore(transport, {
      instanceId: config.instanceId,
      leaseTtlMs: config.leaseTtlMs,
    });
    // fiber 卸载时按登记逆序排空；disposer 异步，cordis 卸载会 await。
    ctx.effect(() => () => this.dispose(), 'session-persistence-nats resources');
  }

  /** 建档并取写属主；句柄归本实例写注册表持有。 */
  async create(
    header: SessionHeader,
    options?: SessionPersistenceCreateOptions,
  ): Promise<SessionHandle> {
    return this.writeStore.create(header, options);
  }

  /**
   * 打开一条已存会话。
   * - `read`：只观察，不取写属主；
   * - `write`：先读 header（不存在抛 {@link SessionPersistenceNotFoundError}），
   *   `claimLease` 认领单写属主，再经 `openRead` 取回已校验事件、关闭临时读句柄，
   *   最后以这些事件为种子 `openWrite` 续接写句柄。
   */
  async open(
    id: SessionId,
    access: SessionAccess,
    _options?: SessionPersistenceOpenOptions,
  ): Promise<SessionHandle> {
    if (access === 'read') {
      return this.readStore.openRead(id);
    }
    if (access !== 'write') {
      throw new TypeError(`session-persistence-nats: unknown access "${String(access)}"`);
    }

    const record = await this.transport.readHeader(id);
    if (record === null) throw new SessionPersistenceNotFoundError(id);

    await this.readStore.claimLease(id);

    const readHandle = await this.readStore.openRead(id);
    let events: readonly SessionEvent[];
    try {
      const result = await readHandle.read(0);
      events = result.events;
    } finally {
      await readHandle.close();
    }

    return this.writeStore.openWrite(
      record.header,
      SessionLogOffset(record.inheritedEventCount),
      events,
    );
  }

  /** 服务级屏障：一次性 flush 本实例全部活动写句柄。 */
  async flush(): Promise<void> {
    await this.writeStore.flush();
  }

  /** 观察一条已存会话的元数据快照；不存在返回 `undefined`。 */
  async stat(
    id: SessionId,
    _options?: SessionPersistenceStatOptions,
  ): Promise<SessionPersistenceSnapshot | undefined> {
    return this.readStore.stat(id);
  }

  /** 列出本进程可见的全部已存会话快照，顺序不保证。 */
  async list(_options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]> {
    return this.readStore.list();
  }

  /**
   * 排空并释放资源：先关写句柄、再关读句柄、最后 drain 传输连接。
   * 幂等；重复调用直接返回。
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.writeStore.close();
    await this.readStore.close();
    await this.transport.close();
  }
}
