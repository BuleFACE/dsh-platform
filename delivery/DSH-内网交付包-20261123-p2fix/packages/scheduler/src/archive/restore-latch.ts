/**
 * 会话恢复门闩（M2.6）。
 *
 * 语义：会话工作区恢复未完成（pending）前，allocate 不得返回可用 engineUrl；
 * 恢复完成（ready）后才放行；恢复失败（failed）放行由分配链路按新会话处理。
 *
 * IMP-24：门闩状态并入 StateStore 的 PersistedState.latch 段，启动 load 重建
 * pending/ready/failed；mark* 立即持久化。rollout / 崩溃 / 驱逐窗口内重启后，
 * 未完成恢复的会话仍保持 pending 阻塞，不会被直接绑到空工作区。
 * 兼容旧调用：`new RestoreLatch()` 无参构造等价于纯内存模式（单测场景）。
 */

export type LatchState = 'pending' | 'ready' | 'failed';

export interface LatchEntry {
  sessionId: string;
  state: LatchState;
  /** ready 时回填的工作区代次；其余状态为 null。 */
  generation: string | null;
  updatedAt: string;
}

/** 持久化端口：由 StateStore 结构化实现，避免门闩直接依赖 store 层。 */
export interface LatchPersistence {
  listLatch(): LatchEntry[];
  upsertLatch(entry: LatchEntry): void;
  removeLatch(sessionId: string): void;
}

export interface RestoreLatchOptions {
  /** 持久化端口；注入后构造时重建既有门闩，每次变更立即 upsert。 */
  persistence?: LatchPersistence;
  /** 每次变更后的立即落盘回调（如 StateStore.persist）。 */
  onPersist?: () => void;
}

export class RestoreLatch {
  private readonly entries = new Map<string, LatchEntry>();
  private readonly persistence?: LatchPersistence;
  private readonly onPersist?: () => void;

  constructor(options?: RestoreLatchOptions) {
    this.persistence = options?.persistence;
    this.onPersist = options?.onPersist;
    if (this.persistence) {
      for (const entry of this.persistence.listLatch()) {
        this.entries.set(entry.sessionId, entry);
      }
    }
  }

  /** 标记恢复进行中：allocate 对此会话返回等待/重试语义。 */
  markRestoring(sessionId: string, clock: () => number = Date.now): void {
    this.commit({
      sessionId,
      state: 'pending',
      generation: null,
      updatedAt: new Date(clock()).toISOString(),
    });
  }

  /** 恢复完成：放行分配，回填代次。 */
  markRestored(sessionId: string, generation: string | null, clock: () => number = Date.now): void {
    this.commit({
      sessionId,
      state: 'ready',
      generation,
      updatedAt: new Date(clock()).toISOString(),
    });
  }

  /** 恢复失败：解除 pending 阻塞，交由分配链路按不可恢复处理。 */
  markFailed(sessionId: string, clock: () => number = Date.now): void {
    this.commit({
      sessionId,
      state: 'failed',
      generation: null,
      updatedAt: new Date(clock()).toISOString(),
    });
  }

  state(sessionId: string): LatchState | undefined {
    return this.entries.get(sessionId)?.state;
  }

  isPending(sessionId: string): boolean {
    return this.entries.get(sessionId)?.state === 'pending';
  }

  generation(sessionId: string): string | null {
    return this.entries.get(sessionId)?.generation ?? null;
  }

  list(): LatchEntry[] {
    return [...this.entries.values()];
  }

  private commit(entry: LatchEntry): void {
    this.entries.set(entry.sessionId, entry);
    this.persistence?.upsertLatch(entry);
    this.onPersist?.();
  }
}
