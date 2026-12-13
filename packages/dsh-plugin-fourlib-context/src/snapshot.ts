/**
 * 每轮快照（**同步读，异步写**）。
 *
 * ## 为什么必须有这一层
 *
 * `ctx.systemPrompt.context({ text })` 的 `text` **不可异步**（B37-I03a 实测结论：
 * 类型 `string | ((ctx) => string)`，实现 `resolveContext()` 直接调用无 `await`，
 * 返回 Promise 会被按字符串处理并静默丢弃）。所以四库取数只能放在可 await 的
 * `agent/pre-step` 里，取到后**写进本模块的进程内快照**，`text` 只做同步读取。
 *
 * ## 生命周期与"每轮"语义
 *
 * - 写入点：`agent/pre-step`（每轮、每个 step 边界之前触发一次与会话的 step 无关，
 *   但至少每轮一次）；**每次写入都整体替换**，不做增量合并——保证"本轮读到的就是本轮取到的"；
 * - 读取点：`systemPrompt` 组装期（同一轮内可能被调用多次，读到的必须是同一份快照，
 *   这也正是"同步闭包读快照"的语义）；
 * - 键：优先用 `agent.id`（SDK 形态一个进程可能同时跑多个会话），另**恒写一份兜底份**，
 *   供"读取侧拿不到 agent 标识"时使用（headless 每轮新进程，兜底份即本轮唯一份）；
 * - 降级：取数失败时**不写空串**，保留上一次成功快照（`failurePolicy: 'last-good'`），
 *   进程首轮就失败时自然为 `''`（注入空）。两态都满足"失败不阻断对话"。
 * - 文本在写入时渲染并缓存（`text()` 返回一个已存在的 `string`），组装期不做任何可能抛错的运算。
 */

import { renderFourlibContext } from './render.js';
import type { FourlibView } from './types.js';

/** 兜底键：读取侧推不出会话标识时使用。 */
export const FALLBACK_KEY = '*';

/** 一份快照。 */
export interface SnapshotEntry {
  /** 已渲染的注入文本（`''` = 本轮无内容，注入空）。 */
  readonly text: string;
  /** 本轮视图（保留原始视图便于计数/排障，不做任何二次渲染）。 */
  readonly view: FourlibView;
  /** 写入序号（从 1 起，每写一次 +1；与 turn/step 无关，只用于"两轮之间必然更新"的判据）。 */
  readonly seq: number;
  /** 写入时刻（毫秒，来自注入的 clock，便于测试）。 */
  readonly at: number;
}

export interface SnapshotStoreOptions {
  /** 时钟（缺省 `Date.now`；测试注入假时钟）。 */
  now?: () => number;
}

/** 会话标识探测顺序（全部取不到则 `FALLBACK_KEY`）。 */
const KEY_PROBES: ReadonlyArray<readonly string[]> = [
  ['agent', 'id'],
  ['agent', 'name'],
  ['session', 'id'],
  ['sessionId'],
  ['agentId'],
];

function probe(candidate: unknown, path: readonly string[]): string | null {
  let cursor: unknown = candidate;
  for (const segment of path) {
    if (cursor === null || typeof cursor !== 'object') return null;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return typeof cursor === 'string' && cursor !== '' ? cursor : null;
}

/**
 * 从 pre-step payload / assemble 上下文里推会话键。
 * 探测是**纯读**且全防御（字段缺失、类型不对一律视为取不到），绝不抛。
 */
export function sessionKeyOf(candidate: unknown): string {
  try {
    for (const path of KEY_PROBES) {
      const value = probe(candidate, path);
      if (value !== null) return value;
    }
  } catch {
    // 探测途中遇到 getter 抛错：按取不到处理，退回兜底键。
  }
  return FALLBACK_KEY;
}

export class SnapshotStore {
  private readonly now: () => number;
  private readonly byKey = new Map<string, SnapshotEntry>();
  private fallback: SnapshotEntry | undefined;
  private seq = 0;

  constructor(options: SnapshotStoreOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  /**
   * 写入一轮的视图（整体替换），返回该轮的快照。
   *
   * @param key `sessionKeyOf()` 的结果（`'*'` 表示无会话标识）
   */
  set(key: string, view: FourlibView): SnapshotEntry {
    this.seq += 1;
    const entry: SnapshotEntry = { text: renderFourlibContext(view), view, seq: this.seq, at: this.now() };
    this.byKey.set(key, entry);
    // 兜底份恒指向"最近一次写入"：读取侧推不出键时也能拿到本轮内容。
    this.fallback = entry;
    return entry;
  }

  /** 命中顺序：精确键 → 兜底份；都没有则 `undefined`（= 从未取到过数据）。 */
  entry(key: string = FALLBACK_KEY): SnapshotEntry | undefined {
    return this.byKey.get(key) ?? this.fallback;
  }

  /** 同步读文本；无快照时返回 `''`。**始终返回 string**（判据 4 的断言点）。 */
  text(key: string = FALLBACK_KEY): string {
    return this.entry(key)?.text ?? '';
  }

  /** 最近一次写入序号（0 = 从未写入）。 */
  get writes(): number {
    return this.seq;
  }

  clear(): void {
    this.byKey.clear();
    this.fallback = undefined;
  }
}
