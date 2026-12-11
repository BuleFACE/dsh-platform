/**
 * B33-L04 · 死信生产者：把处置终态的命令原报文发进死信流。
 *
 * 主题映射（改动单 L04）：剥 `dsh.cmd.` 前缀，加 `dsh.cmddlq.` 前缀：
 *   `dsh.cmd.<orgId>.<sid>.<verb>`  →  `dsh.cmddlq.<orgId>.<sid>.<verb>`
 *   `dsh.cmd.<sid>.<verb>`（三段旧主题）→  `dsh.cmddlq.<sid>.<verb>`
 *
 * 死信两条路径：
 *   1. 非法主题 / 非法信封 / orgId 交叉核对不符：TERM 之前把原报文入死信；
 *   2. `max_deliver` 用尽：可重试失败在最后一次投递上 NAK 之前入死信。
 *
 * 选型：worker 内按 `msg.info.deliveryCount` 计数（不订阅
 * `$JS.EVENT.ADVISORY.CONSUMER.MAX_DELIVERIES.>`）。理由见 L04 回执 §三。
 *
 * 纪律：死信流不声明 `allow_msg_ttl`（防死信自过期）；本模块发布时也不携带
 * `Nats-TTL` 逐消息 TTL 头，payload 原样落盘，不重新序列化、不改写。
 *
 * B33-F3（契约 v2 §十三 C4）：死信消息除四旧排障头外，另带原始消息编号三对头
 * （`Nats-Dlq-Origin-Sequence` / `Nats-Dlq-Origin-Subject` / `Nats-Dlq-Origin-Msg-Id`），
 * 便于回溯"这条死信对应来源流里哪条原消息"；取不到的值写空串，不生成新 id 冒充。
 * 不采用"原 Msg-Id 作为发布 msgID"方案（同一原消息两种死信原因会被 JetStream 去重吃掉一条），
 * 编号只走消息头；payload 仍逐字节原样，不重新序列化（C4 附加义务）。
 */
import { headers, type NatsConnection } from 'nats';

/** 命令主题前缀。 */
export const COMMAND_SUBJECT_PREFIX = 'dsh.cmd.';
/** 死信主题前缀（L04 收编后名称）。 */
export const DLQ_SUBJECT_PREFIX = 'dsh.cmddlq.';
/** 无法映射回命令主题时的兜底死信主题（非法前缀主题）。 */
export const DLQ_UNROUTABLE_SUBJECT = 'dsh.cmddlq.unroutable';

/** 死信原因闭集（仅排障留痕，不进命令信封 schema）。 */
export type DlqReason = 'invalid-subject' | 'invalid-envelope' | 'org-mismatch' | 'max-deliver-exceeded';

/**
 * 命令主题 → 死信主题。
 * 返回 `null`：主题不以 `dsh.cmd.` 开头（调用方回退兜底主题）。
 */
export function mapCommandSubjectToDlq(subject: string): string | null {
  if (!subject.startsWith(COMMAND_SUBJECT_PREFIX)) return null;
  return DLQ_SUBJECT_PREFIX + subject.slice(COMMAND_SUBJECT_PREFIX.length);
}

/** 取死信主题：可映射则按规则映射；否则回退兜底主题。 */
export function dlqSubjectFor(subject: string): string {
  return mapCommandSubjectToDlq(subject) ?? DLQ_UNROUTABLE_SUBJECT;
}

/** 一条死信记录（原报文字节 + 排障上下文）。 */
export interface DlqRecord {
  /** 原报文字节（不改写、不重新序列化）。 */
  data: Uint8Array;
  /** 死信主题（已按规则映射 / 兜底）。 */
  subject: string;
  /** 死信原因。 */
  reason: DlqReason;
  /** 来源流名（排障留痕）。 */
  stream?: string;
  /** 来源消费者名（排障留痕）。 */
  consumer?: string;
  /** 投递次数（1 起；max_deliver 用尽路径为最后一次投递）。 */
  deliveryCount?: number;
  /** 原消息在来源流里的流序号（`msg.info.streamSequence`；取不到时留空串）。 */
  originSequence?: number;
  /** 原消息主题（`msg.subject`；取不到时留空串）。 */
  originSubject?: string;
  /** 原消息 `Nats-Msg-Id` 头（没有则空串；不用新生成的 id 冒充）。 */
  originMsgId?: string;
}

/** 死信生产者端口（测试可注入假实现）。 */
export interface DlqProducer {
  publish(record: DlqRecord): Promise<void>;
}

/** 排障上下文头名（独立于命令信封字段，不写入 payload）。 */
const HDR_REASON = 'Nats-Dlq-Reason';
const HDR_STREAM = 'Nats-Dlq-Stream';
const HDR_CONSUMER = 'Nats-Dlq-Consumer';
const HDR_DELIVERY = 'Nats-Dlq-Delivery-Count';
/** 原始消息编号三对头（B33-F3 / 契约 C4：让死信可回溯到来源流里的原消息）。 */
const HDR_ORIGIN_SEQ = 'Nats-Dlq-Origin-Sequence';
const HDR_ORIGIN_SUBJECT = 'Nats-Dlq-Origin-Subject';
const HDR_ORIGIN_MSG_ID = 'Nats-Dlq-Origin-Msg-Id';

/** NATS 连接实现：核心发布到死信主题（死信流按 subjects 自动捕获）。 */
export class NatsDlqProducer implements DlqProducer {
  constructor(private readonly nc: NatsConnection) {}

  async publish(record: DlqRecord): Promise<void> {
    const hdrs = headers();
    hdrs.set(HDR_REASON, record.reason);
    hdrs.set(HDR_STREAM, record.stream ?? '');
    hdrs.set(HDR_CONSUMER, record.consumer ?? '');
    hdrs.set(HDR_DELIVERY, record.deliveryCount === undefined ? '' : String(record.deliveryCount));
    // B33-F3（契约 C4）：原始消息编号（流序号 / 主题 / Msg-Id）随死信带上，取不到写空串，不抛错、不跳过入死信。
    hdrs.set(HDR_ORIGIN_SEQ, record.originSequence === undefined ? '' : String(record.originSequence));
    hdrs.set(HDR_ORIGIN_SUBJECT, record.originSubject ?? '');
    hdrs.set(HDR_ORIGIN_MSG_ID, record.originMsgId ?? '');
    // 不设 Nats-TTL：死信不吃逐消息 TTL（契约 §4.1），过期只靠流 max_age=7d。
    await this.nc.publish(record.subject, record.data, { headers: hdrs });
  }
}
