/**
 * B33-I11-r2 · 会话头部 KV 只读端口（`dsh_session_headers`）。
 *
 * 口径（契约 §6 / BD35）：`resultRef.lastSequence` 只能取自该桶 `header.<sessionId>`
 * 头部记录的 `lastSequence` 字段，**不另造计数、不估算、不偏移、不沿用上一条命令序号**。
 *
 * 读不到一律按 `null` 返回（不抛给处理器层）：
 * - 键不存在；
 * - 值不合法（非对象 / 序号非安全整数）；
 * - KV 读取报错。
 * 处理器层据此把 `resultRef.state` 置 `unavailable`，`lastSequence` 保持 `null`。
 */
import { TextDecoder } from 'node:util';

/** 会话头部 KV 只读端口（测试注入假实现；生产为 NATS KV 适配）。 */
export interface SessionHeaderQuery {
  /** 取该会话头部序号；不可读返回 `null`。 */
  getLastSequence(sessionId: string): Promise<number | null>;
}

/** nats.js KV 的最小结构类型（与 commands 状态桶同口径，避免耦合 nats 导出类型名）。 */
export interface HeaderKvLike {
  get(key: string): Promise<{ value: Uint8Array } | null>;
}

/** nats.js JetStream 最小面：`views.kv`。 */
export interface HeaderJetStreamLike {
  views: { kv(name: string): Promise<HeaderKvLike> };
}

/** 默认会话头部桶名（与 engine-bridge `DEFAULT_NATS_HEADER_BUCKET` 对齐）。 */
export const DEFAULT_SESSION_HEADERS_KV_NAME = 'dsh_session_headers';

/** 校验头部序号：安全整数且 ≥ -1（空会话允许 -1）；否则视为不合法。 */
function readLastSequence(raw: unknown, sessionId: string): number | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.sessionId !== sessionId) return null;
  const value = record.lastSequence;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < -1) return null;
  return value;
}

/** NATS KV 只读适配（桶由既有资源脚本 / 现场保障；本侧只读写）。 */
export class NatsSessionHeaderStore implements SessionHeaderQuery {
  private constructor(private readonly kv: HeaderKvLike) {}

  static async open(js: Pick<HeaderJetStreamLike, 'views'>, bucket: string): Promise<NatsSessionHeaderStore> {
    const kv = await js.views.kv(bucket);
    return new NatsSessionHeaderStore(kv);
  }

  async getLastSequence(sessionId: string): Promise<number | null> {
    try {
      // 头部记录键为 `header.<sessionId>`；逐事件索引键为 `event.<sessionId>.<base64(eventId)>`，本侧不读。
      const entry = await this.kv.get(`header.${sessionId}`);
      if (entry === null || entry.value.length === 0) return null;
      const decoded: unknown = JSON.parse(new TextDecoder().decode(entry.value));
      return readLastSequence(decoded, sessionId);
    } catch {
      // 键不存在 / 脏数据 / KV 报错：统一按不可读返回 null，不估算序号。
      return null;
    }
  }
}
