import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { LatchEntry } from '../archive/restore-latch.js';

export type InstancePhase = 'warming' | 'free' | 'bound' | 'draining';

/** 归档状态口径与 platform-core 对齐：idle 未产生 / ok 最近一次归档或恢复成功 / failing 最近一次失败。 */
export type ArchiveStatus = 'idle' | 'ok' | 'failing';

export interface InstanceRecord {
  pod: string;
  suffix: string;
  nodePort: number | null;
  engineUrl: string;
  phase: InstancePhase;
  sessions: string[];
  /** Pod readiness（k8s conditions）。 */
  ready: boolean;
  /** 引擎探活结果（/healthz）。 */
  healthy: boolean;
  failureCount: number;
  lastUsedAt: string;
  createdAt: string;
  draining: boolean;
  revision: string;
  note: string;
  /** 实例归档/恢复状态（M2.6）。 */
  archiveStatus: ArchiveStatus;
}

export interface SessionRecord {
  sessionId: string;
  pod: string;
  engineUrl: string;
  createdAt: string;
  lastUsedAt: string;
  /** 归属用户 ID（allocate 请求体带入；空串表示未声明，不计用户维度上限）。 */
  userId: string;
  /** 忙锁：自迭代/工具调用中，豁免 TTL 回收与 draining 抢占。 */
  busy: boolean;
  /** 忙锁到期时刻（ISO 字符串）；兜底超时自动解锁。 */
  busyUntil: string | null;
  /** 会话工作区代次（恢复完成后回填；未恢复为 null）。 */
  workspaceGeneration: string | null;
  /** 会话归档/恢复状态（M2.6）。 */
  archiveStatus: ArchiveStatus;
}

/** 排队条目：暖池无空闲实例或触达上限时进入 FIFO 队列。 */
export interface QueuedSession {
  sessionId: string;
  userId: string;
  queuedAt: string;
}

/** 自动扩缩容持久化段（项9）：冷却时刻与防抖代次跨重启保留，避免冷启动后冷却/防抖失效。 */
export interface AutoscalerStateRecord {
  /** 最近一次决策的副本数；缺省回落到 warmPool.size 基线。 */
  replicas: number;
  /** 最近一次扩容时刻（epoch ms）；null 表示尚未扩过。 */
  lastScaleUpAt: number | null;
  /** 最近一次缩容时刻（epoch ms）；null 表示尚未缩过。 */
  lastScaleDownAt: number | null;
  /** 当前连续高压观测轮次（防抖计数）。 */
  upStreak: number;
  /** 当前连续低压观测轮次（防抖计数）。 */
  downStreak: number;
}

interface PersistedState {
  instances: InstanceRecord[];
  sessions: SessionRecord[];
  queue: QueuedSession[];
  /** 恢复门闩段（IMP-24）：重启后重建 pending/ready/failed；旧格式文件可缺省。 */
  latch?: Record<string, LatchEntry>;
  /** 自动扩缩容段（项9）：冷却时刻/防抖代次/当前副本数；旧格式文件可缺省。 */
  autoscaler?: AutoscalerStateRecord;
  updatedAt: string;
}

/**
 * 分配表 + 实例表 + 排队表持久化。
 * 选型：JSON 文件定期落盘（Phase1 单调度器副本，不引入 PG；原子写 tmp+rename，崩溃不半截）。
 */
export class StateStore {
  private readonly instances = new Map<string, InstanceRecord>();
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly queue = new Map<string, QueuedSession>();
  private readonly latch = new Map<string, LatchEntry>();
  private autoscaler: AutoscalerStateRecord = {
    replicas: 0,
    lastScaleUpAt: null,
    lastScaleDownAt: null,
    upStreak: 0,
    downStreak: 0,
  };

  constructor(private readonly statePath: string) {}

  load(): void {
    if (!existsSync(this.statePath)) return;
    let raw: PersistedState;
    try {
      raw = JSON.parse(readFileSync(this.statePath, 'utf8')) as PersistedState;
    } catch (err) {
      // 状态文件损坏/半写：改名备份后以空状态启动，不让启动崩溃。
      const backup = join(dirname(this.statePath), `scheduler-state.corrupt-${Date.now()}.json`);
      try {
        renameSync(this.statePath, backup);
        console.error(`[state] persisted state corrupt, backed up to ${backup}: ${String(err)}`);
      } catch (backupErr) {
        console.error(`[state] corrupt state backup failed: ${String(backupErr)}`);
      }
      return;
    }
    for (const inst of raw.instances ?? []) {
      this.instances.set(inst.pod, { ...inst, archiveStatus: inst.archiveStatus ?? 'idle' });
    }
    for (const sess of raw.sessions ?? []) {
      // 兼容旧状态文件：缺省忙锁/用户字段/归档字段。
      this.sessions.set(sess.sessionId, {
        ...sess,
        userId: sess.userId ?? '',
        busy: sess.busy ?? false,
        busyUntil: sess.busyUntil ?? null,
        workspaceGeneration: sess.workspaceGeneration ?? null,
        archiveStatus: sess.archiveStatus ?? 'idle',
      });
    }
    for (const q of raw.queue ?? []) this.queue.set(q.sessionId, q);
    // 兼容旧状态文件：缺省 latch 段视为空；条目状态非法时跳过。
    const latchStates = new Set(['pending', 'ready', 'failed']);
    for (const [sid, entry] of Object.entries(raw.latch ?? {})) {
      if (entry && latchStates.has(entry.state)) {
        this.latch.set(sid, { ...entry, sessionId: sid });
      }
    }
    // 兼容旧状态文件：缺省 autoscaler 段视为空（副本数 0，由调度基线兜底）。
    const asc = raw.autoscaler;
    if (asc && typeof asc === 'object') {
      this.autoscaler = {
        replicas: Number(asc.replicas ?? 0),
        lastScaleUpAt: typeof asc.lastScaleUpAt === 'number' ? asc.lastScaleUpAt : null,
        lastScaleDownAt: typeof asc.lastScaleDownAt === 'number' ? asc.lastScaleDownAt : null,
        upStreak: Number(asc.upStreak ?? 0),
        downStreak: Number(asc.downStreak ?? 0),
      };
    }
  }

  persist(): void {
    const payload: PersistedState = {
      instances: [...this.instances.values()],
      sessions: [...this.sessions.values()],
      queue: [...this.queue.values()],
      latch: Object.fromEntries(this.latch),
      autoscaler: { ...this.autoscaler },
      updatedAt: new Date().toISOString(),
    };
    mkdirSync(dirname(this.statePath), { recursive: true });
    const tmp = `${this.statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload, null, 2));
    renameSync(tmp, this.statePath);
  }

  upsertInstance(record: InstanceRecord): void {
    this.instances.set(record.pod, record);
  }

  getInstance(pod: string): InstanceRecord | undefined {
    return this.instances.get(pod);
  }

  removeInstance(pod: string): void {
    this.instances.delete(pod);
  }

  listInstances(): InstanceRecord[] {
    return [...this.instances.values()];
  }

  upsertSession(record: SessionRecord): void {
    this.sessions.set(record.sessionId, record);
  }

  getSession(sessionId: string): SessionRecord | undefined {
    return this.sessions.get(sessionId);
  }

  removeSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  listSessions(): SessionRecord[] {
    return [...this.sessions.values()];
  }

  upsertQueue(entry: QueuedSession): void {
    this.queue.set(entry.sessionId, entry);
  }

  getQueued(sessionId: string): QueuedSession | undefined {
    return this.queue.get(sessionId);
  }

  removeQueued(sessionId: string): void {
    this.queue.delete(sessionId);
  }

  listQueue(): QueuedSession[] {
    return [...this.queue.values()];
  }

  // ------------------------------------------------------------- latch 段（IMP-24）

  listLatch(): LatchEntry[] {
    return [...this.latch.values()];
  }

  upsertLatch(entry: LatchEntry): void {
    this.latch.set(entry.sessionId, entry);
  }

  removeLatch(sessionId: string): void {
    this.latch.delete(sessionId);
  }

  // ------------------------------------------------------- autoscaler 段（项9）

  getAutoscalerState(): AutoscalerStateRecord {
    return { ...this.autoscaler };
  }

  upsertAutoscalerState(record: AutoscalerStateRecord): void {
    this.autoscaler = { ...record };
  }
}
