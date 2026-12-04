/**
 * B29-I43 · 唤醒循环（v2 §4.2 / D-2）：按 org 过滤 → 每 org 串行队列 → 跑一轮 → ack/nak/term。
 *
 * 位置：ticker（I36）把「到期」翻成 `OrgEvent` 发进 `ORG_EVENTS`，本条把它消费掉、换成一个「唤醒」。
 * 「唤醒」本身（开会话、发 prompt、写回）是 I44 的 `WakeRunner`，本条只负责**调度与记账**：
 * 谁该醒、按什么顺序醒、醒完怎么 ack、失败了怎么重投。
 *
 * 四条硬口径：
 *   1. **每 org 串行、跨 org 并行**：同一组织的事件必须按顺序处理（组织内因果：先改任务状态再派活，
 *      反了就成「拿旧状态派活」）；不同 org 互不阻塞（默认同时在跑 4 个），否则一个慢模型调用就把全组织堵死。
 *   2. **自身事件不触发自己**：管家自己发的事件（`principal.id = butler:<orgId>`，或装配时显式登记的
 *      `selfPrincipals`，如 `agent:agt_x`）直接 ack 跳过。否则「wake 里排了个程 → 到期事件 → 再 wake → 再排程」会自激。
 *   3. **`processed_event.consumer` 用 durable 全名（`org-<name>`）**：`nats consumer ls` 与库表能直接对上，
 *      排查「这条事件谁处理过」不用二次翻译。去重本身归 I33，本条只按它的三态正确 claim/complete/release。
 *   4. **ack 语义与处理结果一致**：跑完 → `complete` + ack；跑失败 → `release` + nak（`n * 500ms` 退避，
 *      到 `max_deliver` 转 term）；明确不可重投 → term；跳过（自身 / 他 org / 重复）→ ack，不留 `processing` 垃圾行。
 *
 * 为什么**不复用** `runOrgEventConsumer`：I34 的消费循环是 `for await` + `await handler`，即**一条一条串行**。
 * 那条循环适合「单条处理很快」的场景；唤醒一轮要打模型（数十秒），串行会把整个 org 的事件流堵住。
 * 所以本条复用 I34 的**建/对齐**（`ensureOrgEventConsumer`）与**信封解析**（`parseOrgEventMessage`），
 * 自己驱动拉取：拉到一条就交给按 org 的队列，**不等它跑完**再拉下一条；同时在飞条数以 `maxConcurrentOrgs` 为闸，
 * 保证不会因为 `ack_wait` 到期而让 server 把没来得及处理的都重投。
 *
 * 边界：本条**不实现**唤醒内容（I44）、不做每小时上限与死信落库（I45）、不装配模块（I46）、不建流（I30）、
 * 不发布事件（I31）。`WakeRunner` 由 I44 注入；测试里用假 runner。
 */

import type { NatsConnection } from 'nats';
import type { OrgEvent } from '@dsh/shared';
import {
  consumerName,
  DEFAULT_MAX_DELIVER,
  DEFAULT_NAK_BACKOFF_MS,
  ensureOrgEventConsumer,
  parseOrgEventMessage,
  type OrgEventConsumerOptions,
  type OrgEventMessageLike,
  type OrgEventMessagesLike,
} from '../org/events/consumer.js';
import { ORG_EVENTS_STREAM } from '../org/events/stream.js';
import type { ProcessedEventRepository } from '../org/events/dedupe.repository.js';
import type { WakeLogRepository } from './wake-log.repository.js';

/** 默认 durable 名（`org-` 前缀由 I34 统一加）：`org-wake`。 */
export const DEFAULT_WAKE_CONSUMER_NAME = 'wake';
/** 默认跨 org 并行度：单实例够用，又不会把模型调用打满。 */
export const DEFAULT_MAX_CONCURRENT_ORGS = 4;
/** 管家自己的主体前缀：`butler:<orgId>` 永远视为「自己」。 */
export const BUTLER_PRINCIPAL_PREFIX = 'butler:';
/** 拉到手、等空位时的轮询步长。 */
const SLOT_POLL_MS = 5;

/** 一轮唤醒的入参（I44 的 `WakeRunner` 就吃这个）。 */
export interface WakeRoundInput {
  event: OrgEvent;
  orgId: string;
  /** 触发事件 id（= `event.event_id`）；I38/I39 幂等键的一半。 */
  triggerEventId: string;
  /** 该消息第几次投递（1 起）。 */
  deliveryCount: number;
}

/** 一轮唤醒的结论。`failed` 默认可重投（release + nak）；`retryable:false` 直接 term。 */
export type WakeRoundResult =
  | { outcome: 'ok'; detail?: string }
  | { outcome: 'failed'; reason: string; retryable?: boolean };

/** I44 实现；本条只调用、不关心内部（会话 / 模型 / 工具全在那儿）。 */
export type WakeRunner = (input: WakeRoundInput) => Promise<WakeRoundResult>;

export interface WakeLoopOptions {
  /** durable 名（不含前缀也行）；默认 `wake` → `org-wake`。 */
  name?: string;
  /** 只处理这些 org；缺省 = 全处理。 */
  orgAllowList?: string[];
  /** 额外视为「自己」的主体 id（如 `agent:agt_x`）；`butler:<orgId>` 永远算。 */
  selfPrincipals?: string[];
  /** 跨 org 并行度上限，默认 4。 */
  maxConcurrentOrgs?: number;
  /** 透传 I34 的 consumer 配置（`maxDeliver`/`ackWaitMs`/`maxAckPending`/`filterSubjects`/`deliverPolicy`）。 */
  consumer?: Omit<OrgEventConsumerOptions, 'name' | 'description'>;
  /** 观测回调（自己抛错也不影响循环）。 */
  onError?: (error: Error, context: { orgId?: string; eventId?: string; subject?: string }) => void;
}

export interface WakeLoopDeps {
  connection: Pick<NatsConnection, 'jetstream' | 'jetstreamManager'>;
  /** I33 的幂等表（`consumer` = durable 全名）。 */
  dedupe: Pick<ProcessedEventRepository, 'claim' | 'complete' | 'release'>;
  /** I42 的唤醒日志；缺省则不记账（仅测试/降级用，生产必须给）。 */
  wakeLog?: Pick<WakeLogRepository, 'start' | 'finish'>;
  /** I44 的唤醒执行。 */
  runner: WakeRunner;
}

export interface WakeLoopStats {
  received: number;
  /** 自身事件（不触发自己）。 */
  selfSkipped: number;
  /** 不在 `orgAllowList` 内。 */
  orgFiltered: number;
  /** I33 判重（已 done / 在飞 / 业务键重复）。 */
  duplicate: number;
  /** 信封不合法的条数（坏 JSON / 校验不过，直接 term）。 */
  invalid: number;
  /** 真正跑了唤醒的条数。 */
  ran: number;
  ok: number;
  failed: number;
  /** 终态丢弃（`retryable:false`，或重投到 `max_deliver`）。 */
  dead: number;
  stopped: boolean;
  /** 当前排队或在跑的 org 数。 */
  activeOrgs: number;
}

export interface WakeLoopHandle {
  /** durable 全名（`org-wake`）。 */
  readonly durableName: string;
  stop(): void;
  done(): Promise<void>;
  stats(): WakeLoopStats;
}

/** 每 org 一条 promise 链：同一 org 的事件排队串行，不同 org 互不阻塞。 */
class OrgQueue {
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly active = new Set<string>();

  get activeCount(): number {
    return this.active.size;
  }

  /** 排队执行；返回任务自己的结果（handler 要拿它回 ack/nak）。 */
  run<T>(orgId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(orgId) ?? Promise.resolve();
    // 前一个失败不能拖垮后一个：成功/失败都继续排
    const next = previous.then(task, task);
    this.tails.set(orgId, next);
    this.active.add(orgId);
    const settle = (): void => {
      if (this.tails.get(orgId) !== next) return;
      this.tails.delete(orgId);
      this.active.delete(orgId);
    };
    void next.then(settle, settle);
    return next;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nakDelay(deliveryCount: number, base: number): number {
  return Math.min(base * Math.max(1, deliveryCount), 30_000);
}

/**
 * 启动唤醒循环：建/对齐 durable（I34）→ 自己驱动拉取 → 逐条交给按 org 的串行队列。
 *
 * 返回句柄立即可用；`stop()` 幂等，`done()` 等拉取循环退出且在飞的唤醒跑完。
 */
export async function startWakeLoop(options: WakeLoopOptions, deps: WakeLoopDeps): Promise<WakeLoopHandle> {
  const name = options.name ?? DEFAULT_WAKE_CONSUMER_NAME;
  const durableName = consumerName(name);
  const maxConcurrentOrgs = options.maxConcurrentOrgs ?? DEFAULT_MAX_CONCURRENT_ORGS;
  if (!Number.isInteger(maxConcurrentOrgs) || maxConcurrentOrgs < 1) {
    throw new Error(`wake-loop：maxConcurrentOrgs 必须是正整数（实际 ${String(options.maxConcurrentOrgs)}）`);
  }
  const maxDeliver = options.consumer?.maxDeliver ?? DEFAULT_MAX_DELIVER;
  const nakBackoffMs = DEFAULT_NAK_BACKOFF_MS;
  const allow = options.orgAllowList === undefined ? undefined : new Set(options.orgAllowList);
  const selfPrincipals = new Set(options.selfPrincipals ?? []);
  const queue = new OrgQueue();
  const stats: WakeLoopStats = {
    received: 0,
    selfSkipped: 0,
    orgFiltered: 0,
    duplicate: 0,
    invalid: 0,
    ran: 0,
    ok: 0,
    failed: 0,
    dead: 0,
    stopped: false,
    activeOrgs: 0,
  };

  const notify = (error: Error, context: { orgId?: string; eventId?: string; subject?: string } = {}): void => {
    try {
      options.onError?.(error, context);
    } catch {
      // 观测自己炸了不能拖垮循环
    }
  };

  const isSelf = (event: OrgEvent): boolean =>
    event.principal.id === `${BUTLER_PRINCIPAL_PREFIX}${event.org_id}` || selfPrincipals.has(event.principal.id);

  /* ── 1) durable 建/对齐：交给 I34（含三态与漂移字段） ── */
  const ensure = await ensureOrgEventConsumer(deps.connection, {
    name,
    description: 'B29 butler 唤醒循环（I43）',
    ...options.consumer,
  });
  const stream = deps.connection.jetstream();
  const consumer = await stream.consumers.get(ORG_EVENTS_STREAM, ensure.config.durable_name as string);
  const messages: OrgEventMessagesLike = await consumer.consume({ max_messages: maxConcurrentOrgs * 2 });

  /* ── 2) 单条：过滤 → 抢幂等位 → 排队跑 → 记日志 → 回结论 ── */
  const runOne = async (orgId: string, event: OrgEvent, deliveryCount: number): Promise<'ack' | 'retry' | 'drop'> => {
    const triggerEventId = event.event_id;

    // 先抢幂等位再排队：抢不到（已处理/在飞/同业务键）就 ack，别占队列
    const claim = await deps.dedupe.claim({
      consumer: durableName,
      eventId: triggerEventId,
      ...(event.idempotency_key === undefined ? {} : { idempotencyKey: event.idempotency_key }),
    });
    if (!claim.claimed) {
      stats.duplicate += 1;
      return 'ack';
    }

    return queue.run<'ack' | 'retry' | 'drop'>(orgId, async () => {
      stats.ran += 1;
      let wakeId: string | null = null;
      if (deps.wakeLog) {
        try {
          const started = await deps.wakeLog.start({ orgId, triggerEventId });
          wakeId = started.wakeId;
        } catch (error) {
          notify(error instanceof Error ? error : new Error(String(error)), { orgId, eventId: triggerEventId });
        }
      }

      let result: WakeRoundResult;
      try {
        result = await deps.runner({ event, orgId, triggerEventId, deliveryCount });
      } catch (error) {
        result = { outcome: 'failed', reason: error instanceof Error ? error.message : String(error) };
      }

      const finishLog = async (outcome: 'ok' | 'failed'): Promise<void> => {
        if (wakeId === null || !deps.wakeLog) return;
        try {
          await deps.wakeLog.finish(wakeId, { outcome });
        } catch (error) {
          notify(error instanceof Error ? error : new Error(String(error)), { orgId, eventId: triggerEventId });
        }
      };

      if (result.outcome === 'ok') {
        stats.ok += 1;
        await finishLog('ok');
        await deps.dedupe.complete({ consumer: durableName, eventId: triggerEventId });
        return 'ack';
      }

      stats.failed += 1;
      await finishLog('failed');
      // 失败释放占位：重投时能立刻重跑，而不是等 60s 租约过期
      await deps.dedupe.release({ consumer: durableName, eventId: triggerEventId });
      notify(new Error(`唤醒失败：${result.reason}`), { orgId, eventId: triggerEventId });
      if (result.retryable === false) {
        stats.dead += 1;
        return 'drop';
      }
      return 'retry';
    });
  };

  /* ── 3) 单条消息的完整处理：解析 → 过滤 → 跑 → ack/nak/term ── */
  const handleMessage = async (message: OrgEventMessageLike): Promise<void> => {
    stats.received += 1;
    const deliveryCount = message.info?.deliveryCount ?? 1;
    const parsed = parseOrgEventMessage(message);
    if (!parsed.ok) {
      stats.invalid += 1;
      notify(new Error(`组织事件不合法（${parsed.reason}）：${parsed.detail ?? ''}`), { subject: message.subject });
      message.term();
      return;
    }

    const event = parsed.event;
    let outcome: 'ack' | 'retry' | 'drop';
    try {
      if (isSelf(event)) {
        stats.selfSkipped += 1;
        outcome = 'ack';
      } else if (allow !== undefined && !allow.has(event.org_id)) {
        stats.orgFiltered += 1;
        outcome = 'ack';
      } else {
        outcome = await runOne(event.org_id, event, deliveryCount);
      }
    } catch (error) {
      // 依赖（幂等表 / 日志）意外炸了：当可重投处理，别把事件吞了
      notify(error instanceof Error ? error : new Error(String(error)), {
        orgId: event.org_id,
        eventId: event.event_id,
        subject: message.subject,
      });
      outcome = 'retry';
    }

    if (outcome === 'ack') {
      message.ack();
      return;
    }
    if (outcome === 'drop') {
      message.term();
      return;
    }
    // retry：到顶就 term（毒消息不能永远占着 7 天窗口），否则带退避重投
    if (deliveryCount >= maxDeliver) {
      stats.dead += 1;
      notify(new Error(`已投递 ${deliveryCount} 次仍失败，转 term（死信归 I45）：${event.event_id}`), {
        orgId: event.org_id,
        eventId: event.event_id,
        subject: message.subject,
      });
      message.term();
      return;
    }
    message.nak(nakDelay(deliveryCount, nakBackoffMs));
  };

  /* ── 4) 拉取循环：不等处理完再拉下一条；在飞条数 = maxConcurrentOrgs ── */
  const inFlight = new Set<Promise<void>>();
  const iterator = messages[Symbol.asyncIterator]();
  const pullLoop = (async (): Promise<void> => {
    while (!stats.stopped) {
      while (!stats.stopped && inFlight.size >= maxConcurrentOrgs) await sleep(SLOT_POLL_MS);
      if (stats.stopped) break;
      let next: IteratorResult<OrgEventMessageLike>;
      try {
        next = await iterator.next();
      } catch (error) {
        if (stats.stopped) break;
        notify(error instanceof Error ? error : new Error(String(error)), {});
        break;
      }
      if (next.done) break;
      const task = handleMessage(next.value)
        .catch((error: unknown) => notify(error instanceof Error ? error : new Error(String(error)), {}))
        .finally(() => {
          inFlight.delete(task);
        });
      inFlight.add(task);
    }
  })();

  return {
    durableName,
    stop(): void {
      if (stats.stopped) return;
      stats.stopped = true;
      messages.stop();
    },
    async done(): Promise<void> {
      await pullLoop;
      while (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
      stats.activeOrgs = queue.activeCount;
    },
    stats(): WakeLoopStats {
      return { ...stats, activeOrgs: queue.activeCount };
    },
  };
}
