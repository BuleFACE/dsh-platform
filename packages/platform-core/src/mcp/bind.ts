/**
 * 会话插件 / 令牌绑定记录（契约 §7.2 / §7.3 / §9）。
 *
 * 不变量：
 * - 记录只存令牌标识（tokenId）与引用句柄（tokenRef）；令牌明文不落记录、不进 patch、不进审计；
 * - `patchGeneration` 随每次 bind 变更递增，用于判断「下一轮生效」是否已落地（§7.3）；
 * - 绑定变更只更新记录，已 spawn 的运行中子进程不受影响（headless 无 hmr，facts Q8）。
 */
import type { SignedFragment } from './fragment.js';

/** bind 请求单条入参（门户侧选定的插件 + 片段 + 派生令牌）。 */
export interface BindRequestEntry {
  pluginId: string;
  fragment: SignedFragment;
  /** 派生令牌明文；仅本次校验使用，校验通过后不落地。 */
  token: string;
  /** 可选：本轮请求的工具子集；缺省取三级交集全集。 */
  requestedTools?: string[];
}

/** 绑定落库的单条插件视图（不含明文、不含 hash/salt）。 */
export interface BoundPlugin {
  pluginId: string;
  /** MCP server 地址（片段 endpoint）。 */
  server: string;
  /** 令牌引用句柄（namespace:handle），patch 合成时只带此引用。 */
  tokenRef: string;
  /** 派生令牌标识（非 secret），供审计与排查。 */
  tokenId: string;
  /** 三级交集收敛后的工具白名单（排序）。 */
  allowedTools: string[];
  lazy: boolean;
  timeout: number;
  boundAt: string;
}

/** 会话绑定记录；空记录等价于未绑定（合成器产出仅 base patch 的覆盖层，§7.5）。 */
export interface SessionBindRecord {
  sessionId: string;
  principal: string;
  plugins: BoundPlugin[];
  patchGeneration: number;
  boundAt: string;
}

/**
 * 绑定记录库存（段 1 内存实现；PG 持久化随 §9.7 段 2 迁移）。
 * 拷贝入出库内字段，避免外部回写白名单/工具集。
 */
export class SessionBindStore {
  private readonly records = new Map<string, SessionBindRecord>();

  get(sessionId: string): SessionBindRecord | undefined {
    return this.clone(this.records.get(sessionId));
  }

  has(sessionId: string): boolean {
    return this.records.has(sessionId);
  }

  put(record: SessionBindRecord): void {
    this.records.set(record.sessionId, this.clone(record) ?? record);
  }

  delete(sessionId: string): void {
    this.records.delete(sessionId);
  }

  clear(): void {
    this.records.clear();
  }

  /** 管理端只读台账：全量绑定记录（出库内字段拷贝） */
  listAll(): SessionBindRecord[] {
    return [...this.records.values()].map((record) => this.clone(record) as SessionBindRecord);
  }

  private clone(record: SessionBindRecord | undefined): SessionBindRecord | undefined {
    if (!record) return undefined;
    return {
      ...record,
      plugins: record.plugins.map((p) => ({ ...p, allowedTools: [...p.allowedTools] })),
    };
  }
}
