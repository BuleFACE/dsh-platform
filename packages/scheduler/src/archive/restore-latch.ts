/**
 * 会话恢复门闩（M2.6，段 1）。
 *
 * 语义：会话工作区恢复未完成（pending）前，allocate 不得返回可用 engineUrl；
 * 恢复完成（ready）后才放行；恢复失败（failed）放行由分配链路按新会话处理。
 *
 * 段 1 门闩状态驻留内存（随调度器进程生命周期）；持久化与跨副本同步留待主线接线。
 * 门闩放在 scheduler 侧，避开另一工作线正在改的 platform-core adapter.ts；
 * 最终 adapter 读取门闩状态/触发恢复的接线由主线完成。
 */

export type LatchState = 'pending' | 'ready' | 'failed';

export interface LatchEntry {
  sessionId: string;
  state: LatchState;
  /** ready 时回填的工作区代次；其余状态为 null。 */
  generation: string | null;
  updatedAt: string;
}

export class RestoreLatch {
  private readonly entries = new Map<string, LatchEntry>();

  /** 标记恢复进行中：allocate 对此会话返回等待/重试语义。 */
  markRestoring(sessionId: string, clock: () => number = Date.now): void {
    this.entries.set(sessionId, {
      sessionId,
      state: 'pending',
      generation: null,
      updatedAt: new Date(clock()).toISOString(),
    });
  }

  /** 恢复完成：放行分配，回填代次。 */
  markRestored(sessionId: string, generation: string | null, clock: () => number = Date.now): void {
    this.entries.set(sessionId, {
      sessionId,
      state: 'ready',
      generation,
      updatedAt: new Date(clock()).toISOString(),
    });
  }

  /** 恢复失败：解除 pending 阻塞，交由分配链路按不可恢复处理。 */
  markFailed(sessionId: string, clock: () => number = Date.now): void {
    this.entries.set(sessionId, {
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
}
