/**
 * B33-I06 · 按 `sessionId` 分片的串行链（契约 §5：同一会话同时只跑一个 verb；
 * 不同 sid 可并行）。
 *
 * 链结构与 BD34 的 `chains` 同构：每个 sid 维护一个尾 promise，新命令挂到尾 promise
 * 之后；前一条进入终态后下一条才开始。链上的拒绝不传染（catch 后存空 Promise），
 * 避免一条失败把同 sid 后续命令永久卡死。
 */
export class SessionChains {
  private readonly tails = new Map<string, Promise<unknown>>();
  private active = 0;

  /** 正在执行（含排队待跑）的会话数。 */
  get pendingCount(): number {
    return this.tails.size;
  }

  /** 当前在飞命令数（已出队、尚未终态）。 */
  get activeCount(): number {
    return this.active;
  }

  /**
   * 把一个任务挂到指定 sid 的串行链上；同 sid 严格串行，跨 sid 并行。
   * 任务抛出的错误原样上抛给调用方（由 worker 决定 ACK / NAK / TERM）。
   */
  async enqueue<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(sessionId) ?? Promise.resolve();
    this.active += 1;
    const next = prev.then(async () => {
      try {
        return await task();
      } finally {
        this.active -= 1;
      }
    });
    // 存不拒绝的版本做尾链；返回值仍透传原始 next 的结果 / 错误。
    this.tails.set(
      sessionId,
      next.catch(() => undefined),
    );
    return next as Promise<T>;
  }

  /** 等待全部在飞命令进入终态（优雅停机 drain 用）；链上错误按 settled 吞掉，随后清空链表。 */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.tails.values()]);
    this.tails.clear();
  }
}
