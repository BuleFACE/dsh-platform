/**
 * B32-I04 · `dsh-session-persistence-nats` 接口契约类型。
 *
 * 服务级 / 会话级接口直接复用 seam 包 `@deepseek-ai/dsh-session-persistence`
 * 随运行时分发的官方类型（引擎内置 `session-persistence` seam）；本文件只做
 * 再导出与本 NATS 后端的本地补充类型，不自写 seam 同名接口、不自写契约断言。
 *
 * 口径来源：设计 v2.4 §3.3（含第 7 条序号映射）、说明书 §9.2.10 / §9.2.11。
 */
import type {
  SessionPersistence,
  SessionHandle,
  SessionAccess,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence';
import type {
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionLogOffset,
} from '@deepseek-ai/dsh-session';

export type {
  SessionPersistence,
  SessionHandle,
  SessionAccess,
  SessionPersistenceSnapshot,
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionLogOffset,
};

/**
 * 服务级 5 方法（说明书 §9.2.10）：`create` / `open` / `flush` / `stat` / `list`。
 * 方法签名以 seam 官方抽象类为准，本包不另立服务接口。
 */
export type PersistenceService = SessionPersistence;

/**
 * 会话级 4 方法 + 4 只读属性（说明书 §9.2.11）：
 * 方法 `read` / `append` / `flush` / `close`；
 * 只读属性 `id` / `header` / `inheritedEventCount` / `access`。
 */
export type PersistenceHandle = SessionHandle;

/**
 * 设计 v2.4 §3.3 第 7 条：NATS 消息标识 `<sessionId>:<eventId>`。
 * 现网消息体没有 `seq` 字段；事件标识取消息体 `eventId`，不复用不存在的 `ev.seq`。
 *
 * @param sessionId 会话标识。
 * @param eventId 事件标识（现网事件体的 `eventId`）。
 */
export function composeMsgId(sessionId: SessionId, eventId: string): string {
  return `${sessionId}:${eventId}`;
}

/**
 * 读路径按 `dsh.session.<sid>.event` 过滤后以 stream seq 升序切段，返回给引擎前
 * 映射为 0 起连续偏移；入参为切段内下标，出参即引擎侧逻辑偏移。
 *
 * @param index 切段内的升序下标（0 起）。
 */
export function mapStreamSeqToOffset(index: number): number {
  return index;
}

/**
 * 首条偏移与 KV header 登记的 `eventCount` 不符（前缀事件已被流上限裁掉）时
 * 返回的固定错误码；续接拒绝，不进入半截回放（BD20，设计 v2.4 §3.4.5）。
 */
export const SESSION_EVENTS_TRIMMED = 'SESSION_EVENTS_TRIMMED' as const;

/**
 * 本后端连接配置骨架：流 / KV 桶 / 主题前缀由 profile config 注入。
 * 连接建立、租约、CAS、去重与 drain 连接回收归 I05/I06 实现，本骨架不连 NATS。
 */
export interface NatsPersistenceConfig {
  /** NATS 服务地址列表，如 `nats://nats:4222`。 */
  readonly servers: string;
  /** 会话事件流名（现网 `DSH_SESSIONS`；门阶段另用 `DSH_SESSIONS_GATE`）。 */
  readonly stream: string;
  /** 会话 header KV 桶名（现网 `dsh_session_headers`）。 */
  readonly kvBucket: string;
  /** 主题前缀，拼接为 `<prefix>.<sid>.event`。 */
  readonly subjectPrefix: string;
}
