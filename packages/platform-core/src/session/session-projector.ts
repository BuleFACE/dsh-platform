/**
 * 序4 · DP-4 / item(c)：NATS KV 只读投影器 ＋ CAS（仅更大版本覆盖）。
 *
 * 架构（CQRS）：PG `session_binding` 是写模型/归属真相源（platform-core 独占写）；
 * 本投影器**只读 PG**，把归属投影到 NATS KV 读模型，供跨进程消费者/catch-up 使用。
 * 值携带 `sourceVersion`（= PG source_version）与 `projectedAt`；CAS 规则：仅当
 * PG sourceVersion **严格大于** KV 已存 sourceVersion 时才覆盖（更大版本覆盖，旧/等版本丢弃）。
 *
 * 单写者不变量：DP-4 规定「单一投影器」，故 get→compare→put 的非原子读改写在无并发写者下安全；
 * 若未来出现多投影器，需改用 NATS KV revision 级乐观并发（本批不做，记录为后续）。
 */
import { connect } from 'nats';
import type { SessionBinding, SessionBindingRepository, SessionState } from './session-binding.js';

/** 投影到 NATS KV 的归属读模型值。 */
export interface ProjectedBinding {
  sessionId: string;
  orgId: string;
  userId: string;
  state: SessionState;
  /** = PG source_version；消费方/CAS 据此判新旧。 */
  sourceVersion: number;
  /** 本次投影时刻（ISO）。 */
  projectedAt: string;
}

/** KV 抽象（便于单测注入 fake；生产实现见 NatsSessionKvStore）。 */
export interface SessionKvStore {
  get(sessionId: string): Promise<ProjectedBinding | null>;
  put(sessionId: string, value: ProjectedBinding): Promise<void>;
}

export type ProjectResult =
  | { projected: true; sourceVersion: number }
  | { projected: false; reason: 'no-binding' | 'stale' | 'kv-unavailable' };

/**
 * 会话归属投影器：只读 PG，CAS 写 NATS KV。
 * 不写任何业务数据回 PG（仅回写 projected_at 投影元数据）。
 */
export class SessionKvProjector {
  constructor(
    private readonly repo: SessionBindingRepository,
    private readonly kv: SessionKvStore,
  ) {}

  /** 投影单个会话：CAS 仅当 PG sourceVersion 严格大于 KV 已存版本时覆盖。 */
  async project(sessionId: string, now: Date = new Date()): Promise<ProjectResult> {
    const binding: SessionBinding | null = await this.repo.get(sessionId);
    if (binding === null) return { projected: false, reason: 'no-binding' };

    let current: ProjectedBinding | null;
    try {
      current = await this.kv.get(sessionId);
    } catch {
      // KV 不可达：fail-safe，不投影（不覆盖、不伪造），交由重试/重建。
      return { projected: false, reason: 'kv-unavailable' };
    }
    if (current !== null && current.sourceVersion >= binding.sourceVersion) {
      return { projected: false, reason: 'stale' };
    }

    const projectedAt = now.toISOString();
    const value: ProjectedBinding = {
      sessionId: binding.sessionId,
      orgId: binding.orgId,
      userId: binding.userId,
      state: binding.state,
      sourceVersion: binding.sourceVersion,
      projectedAt,
    };
    await this.kv.put(sessionId, value);
    await this.repo.markProjected(sessionId, now);
    return { projected: true, sourceVersion: binding.sourceVersion };
  }

  /**
   * 全量重建（重启后从 PG 真相源重投影所有绑定）。
   * 逐个走 CAS：KV 已是同/更新版本的会话自动跳过（幂等，不会回退版本）。
   */
  async rebuildAll(now: Date = new Date()): Promise<{ projected: number; skipped: number }> {
    const bindings = await this.repo.list();
    let projected = 0;
    let skipped = 0;
    for (const binding of bindings) {
      const result = await this.project(binding.sessionId, now);
      if (result.projected) projected += 1;
      else skipped += 1;
    }
    return { projected, skipped };
  }
}

/** nats.js KV 的最小结构类型（避免耦合 nats 导出的 KV 类型名）。 */
interface NatsKvLike {
  get(key: string): Promise<{ value: Uint8Array } | null>;
  put(key: string, data: Uint8Array): Promise<unknown>;
}

interface NatsConnectionLike {
  /** nats.js ≥2.29：KV 视图挂在 jetstream client 的 views 下（旧版 nc.kv 已移除）。 */
  jetstream(): { views: { kv(name: string): Promise<NatsKvLike> } };
  drain(): Promise<void>;
}

/** 生产实现：nats.js KV 适配 SessionKvStore（JSON 编解码）。 */
export class NatsSessionKvStore implements SessionKvStore {
  private constructor(
    private readonly kv: NatsKvLike,
    private readonly nc: NatsConnectionLike,
  ) {}

  static async create(url: string, bucket: string): Promise<NatsSessionKvStore> {
    const nc = (await connect({ servers: url })) as unknown as NatsConnectionLike;
    const kv = await nc.jetstream().views.kv(bucket);
    return new NatsSessionKvStore(kv, nc);
  }

  async get(sessionId: string): Promise<ProjectedBinding | null> {
    const entry = await this.kv.get(sessionId);
    if (entry === null || entry.value.length === 0) return null;
    try {
      return JSON.parse(new TextDecoder().decode(entry.value)) as ProjectedBinding;
    } catch {
      return null;
    }
  }

  async put(sessionId: string, value: ProjectedBinding): Promise<void> {
    await this.kv.put(sessionId, new TextEncoder().encode(JSON.stringify(value)));
  }

  async close(): Promise<void> {
    await this.nc.drain();
  }
}
