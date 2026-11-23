import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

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

interface PersistedState {
  instances: InstanceRecord[];
  sessions: SessionRecord[];
  queue: QueuedSession[];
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
  }

  persist(): void {
    const payload: PersistedState = {
      instances: [...this.instances.values()],
      sessions: [...this.sessions.values()],
      queue: [...this.queue.values()],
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
}
