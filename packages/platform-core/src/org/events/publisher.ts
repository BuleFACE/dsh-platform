/**
 * B29-I31 · 组织事件发布器（v2 §4.1）。
 *
 * 定位：I29 给了信封与校验、I30 给了流；本条是**唯一**往 `ORG_EVENTS` 写事件的地方。
 * 所有产生组织事件的组件（I36 到期扫描、I37 手动触发、I32 注入端点、I44 唤醒执行）
 * 都必须走这里，否则 subject 推导、Msg-Id 去重、重试语义会各写一套。
 *
 * 四条硬口径：
 *   1. **先校验再发**：`validateOrgEvent` 不通过就**不发**——一条 domain/type 不匹配的事件进了流，
 *      消费侧（I34）会按 body 重建 subject 或直接丢弃，等于制造静默丢失。校验失败返回结构化原因。
 *   2. **`Nats-Msg-Id = event_id`**：发布是 at-most-once 的，网络抖动重发靠 Msg-Id 让 server 去重
 *      （配合 I30 的 `duplicate_window` 2 分钟）。**同一 event_id 重发不会产生第二条消息**，
 *      这就是尽力重试的前提。
 *   3. **逻辑去重交给消费侧**：两个*不同* event_id 却表达同一业务事实（ticker 两次扫到同一条到期
 *      日程）不该靠 Msg-Id——那要 `idempotency_key`，由 I33 的 `processed_event` 落表去重。
 *      Msg-Id 管「同一条消息重投」，I33 管「两件事是不是同一件」。
 *   4. **不抛异常、只回结构化结果**：发布发生在扫描循环里（I36/I37），一条事件发不出去不能把整轮扫描打断；
 *      返回 `{ok:false, reason:'invalid'|'publish-failed'}` 让上层计数、告警、跳过。
 *
 * 边界：本条不建流（I30）、不订阅（I34）、不落库（I33）、不装配模块（I35）。`publish` 假设流已存在
 * ——I28/I35 在启动期 `await ensureOrgEventsStream()` 之后才能开始发。
 */

import { TextEncoder } from 'node:util';
import {
  buildNatsSubject,
  validateOrgEvent,
  type OrgEvent,
  type OrgEventValidationError,
} from '@dsh/shared';

/** `Nats-Msg-Id` 的取值来源：默认 `event_id`（同一条消息重投）；换成 `idempotency_key` 则按业务键去重。 */
export type OrgEventMsgIdFrom = 'event_id' | 'idempotency_key';

export type OrgEventPublishErrorReason = 'invalid' | 'publish-failed' | 'missing-idempotency-key';

export type OrgEventPublishResult =
  | {
      ok: true;
      eventId: string;
      subject: string;
      /** 流内序号；重复投递时 server 也回一个 seq，这里照原样透出。 */
      seq: number;
      /** true = server 按 Msg-Id 判定为重复投递，没有真的再落一条。 */
      duplicate: boolean;
      attempts: number;
    }
  | {
      ok: false;
      reason: OrgEventPublishErrorReason;
      /** 校验失败的原因码（`invalid` 时给）。 */
      validationError?: OrgEventValidationError;
      detail?: string;
      attempts: number;
    };

/** 发布所需的 JetStream 最小面（单测 seam；生产直接给 `nc.jetstream()`）。 */
export interface JetStreamPublishLike {
  publish(
    subject: string,
    payload: Uint8Array,
    options?: { msgID?: string; timeout?: number },
  ): Promise<{ seq: number; duplicate?: boolean }>;
}

/** 惰性取 client：连接可能在启动后才建立，构造期不该 await。 */
export type JetStreamProvider = () => JetStreamPublishLike | Promise<JetStreamPublishLike>;

export interface OrgEventPublisherOptions {
  /** 取 JetStream client（缺省 = 构造时给的那个）。 */
  jetstream?: JetStreamProvider;
  /** 单次 publish 的 ack 超时（毫秒）。默认 5000。 */
  timeoutMs?: number;
  /** 最多尝试几次（含首次）。默认 3。 */
  attempts?: number;
  /** 退避基数（毫秒），第 n 次重试前等 `backoffMs * n`。默认 100。 */
  backoffMs?: number;
  /** Msg-Id 来源，默认 `event_id`。 */
  msgIdFrom?: OrgEventMsgIdFrom;
  sleep?: (ms: number) => Promise<void>;
}

const encoder = new TextEncoder();
const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class OrgEventPublisher {
  private readonly timeoutMs: number;
  private readonly attempts: number;
  private readonly backoffMs: number;
  private readonly msgIdFrom: OrgEventMsgIdFrom;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly provider: JetStreamProvider;

  constructor(
    private readonly connection: JetStreamProvider,
    options: OrgEventPublisherOptions = {},
  ) {
    this.provider = options.jetstream ?? connection;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.attempts = options.attempts ?? 3;
    this.backoffMs = options.backoffMs ?? 100;
    this.msgIdFrom = options.msgIdFrom ?? 'event_id';
    this.sleep = options.sleep ?? defaultSleep;
    if (!Number.isInteger(this.attempts) || this.attempts < 1) {
      throw new Error(`OrgEventPublisher：attempts 非法（${String(options.attempts)}）`);
    }
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1) {
      throw new Error(`OrgEventPublisher：timeoutMs 非法（${String(options.timeoutMs)}）`);
    }
  }

  /** 事件对应的 NATS subject（`dsh.org.<org>.<domain>.<name>`），供日志与断言用。 */
  subjectOf(event: OrgEvent): string {
    return buildNatsSubject(event);
  }

  /**
   * 发布一条组织事件。入参允许是 `unknown`——先过 `validateOrgEvent`，不合法就不发。
   * **不抛异常**：网络/流缺失统一归到 `publish-failed`，让调用方决定计数还是中断。
   */
  async publish(input: unknown): Promise<OrgEventPublishResult> {
    const validated = validateOrgEvent(input);
    if (!validated.ok) {
      return {
        ok: false,
        reason: 'invalid',
        validationError: validated.reason,
        ...(validated.detail === undefined ? {} : { detail: validated.detail }),
        attempts: 0,
      };
    }
    const event = validated.value;

    const msgId = this.msgIdOf(event);
    if (msgId === undefined) {
      return {
        ok: false,
        reason: 'missing-idempotency-key',
        detail: 'msgIdFrom=idempotency_key 但事件没有 idempotency_key',
        attempts: 0,
      };
    }

    let subject: string;
    try {
      subject = buildNatsSubject(event);
    } catch (error) {
      // 校验已过，这里只可能是内部契约被破坏；归到 invalid 而不是抛
      return {
        ok: false,
        reason: 'invalid',
        detail: error instanceof Error ? error.message : String(error),
        attempts: 0,
      };
    }

    const payload = encoder.encode(JSON.stringify(event));
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.attempts; attempt += 1) {
      try {
        const client = await this.provider();
        const ack = await client.publish(subject, payload, { msgID: msgId, timeout: this.timeoutMs });
        return {
          ok: true,
          eventId: event.event_id,
          subject,
          seq: ack.seq,
          duplicate: ack.duplicate === true,
          attempts: attempt,
        };
      } catch (error) {
        lastError = error;
        if (attempt < this.attempts) await this.sleep(this.backoffMs * attempt);
      }
    }
    return {
      ok: false,
      reason: 'publish-failed',
      detail: lastError instanceof Error ? lastError.message : String(lastError),
      attempts: this.attempts,
    };
  }

  private msgIdOf(event: OrgEvent): string | undefined {
    if (this.msgIdFrom === 'event_id') return event.event_id;
    const key = event.idempotency_key;
    return key === undefined || key === '' ? undefined : key;
  }
}

/** 生产侧的便捷构造：`new OrgEventPublisher(jetStreamOf(nc))`。 */
export function jetStreamOf(connection: {
  jetstream(): JetStreamPublishLike;
}): JetStreamProvider {
  return () => connection.jetstream();
}
