/**
 * B29-I34 · 组织事件的 durable consumer 工厂 + 显式 ack 的消费循环（v2 §4.1）。
 *
 * 分工：I31 发、I33 去重、**本条收**。上层的 I43（唤醒循环）只关心「给我事件、我处理完再告诉你」，
 * 不该自己拼 `ConsumerConfig`、也不该记着 ack/nak/term 的区别——所以这里把两件事收成一份：
 *   1. `ensureOrgEventConsumer()`：durable 的**建/对齐**（与 I30 的建流同一套三态语义）；
 *   2. `runOrgEventConsumer()`：拉取循环，按 handler 的结论显式 ack / nak（带延迟）/ term。
 *
 * 为什么必须是 **durable + explicit ack**：
 *   - ephemeral 的 consumer 一断就丢位点，重启后要么重放全部、要么漏一段；
 *   - `ack_policy: none` 等于「投出去就算处理完」，消费者崩在中间就是**静默丢事件**。
 *
 * 三条投递语义（对应 I45 的退避/死信）：
 *   - handler 说 `ack` → `msg.ack()`，位点前移；
 *   - handler 说 `retry`（或抛异常）→ `msg.nak(delayMs)`，server 稍后重投；**达到 `max_deliver` 后转 term**，
 *     避免一条毒消息在 7 天窗口里无限重投（真正的死信落库归 I45）；
 *   - handler 说 `drop`、或消息本身不是合法 `OrgEvent`（坏 JSON / 校验不过）→ `msg.term()`：
 *     重投一万次也不会变好，直接终止投递。
 *
 * 边界：本条不建流（I30）、不发布（I31）、不落幂等表（I33）、不装配模块（I35）。`runOrgEventConsumer`
 * 的 handler 由 I43 提供，**去重（claim/complete）也在 I43 里调 I33**——消费循环只负责投递与 ack 纪律。
 */

import {
  AckPolicy,
  DeliverPolicy,
  ReplayPolicy,
  type ConsumerConfig,
  type NatsConnection,
} from 'nats';
import { validateOrgEvent, type OrgEvent } from '@dsh/shared';

export const NANOS_PER_MS = 1_000_000;

/** 默认 durable 名前缀：所有组织事件消费者都长这样，便于 `nats consumer ls` 一眼认出来。 */
export const ORG_EVENT_CONSUMER_PREFIX = 'org-';

/** 默认 `max_deliver`：5 次仍处理不了就是毒消息，转 term（死信归 I45）。 */
export const DEFAULT_MAX_DELIVER = 5;
/** 默认 `ack_wait`：一次处理（含一次模型调用）给 30s；超时 server 自己重投。 */
export const DEFAULT_ACK_WAIT_MS = 30_000;
/** 默认 `max_ack_pending`：单消费者同时在飞的上限，压住内存与重复处理。 */
export const DEFAULT_MAX_ACK_PENDING = 64;
/** nak 的退避基数：第 n 次投递后等 `n * 500ms`（上限 30s）。 */
export const DEFAULT_NAK_BACKOFF_MS = 500;
export const MAX_NAK_BACKOFF_MS = 30_000;

export interface OrgEventConsumerOptions {
  /** durable 名（不含前缀也行；`org-` 前缀由 `consumerName()` 统一加）。 */
  name: string;
  /** 过滤主题，默认 `dsh.org.>`（与 I30 的流 subjects 一致）。 */
  filterSubjects?: string[];
  maxDeliver?: number;
  ackWaitMs?: number;
  maxAckPending?: number;
  /** 首次创建时的起点：`all`（默认，补历史）或 `new`（只收新事件）。 */
  deliverPolicy?: 'all' | 'new' | 'last';
  /** 备注（写进 consumer 的 description，排障时能看出是谁建的）。 */
  description?: string;
}

/** 统一 durable 名：`org-<name>`（已带前缀则原样）。 */
export function consumerName(name: string): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (trimmed === '') throw new Error('ensureOrgEventConsumer：consumer name 不能为空');
  return trimmed.startsWith(ORG_EVENT_CONSUMER_PREFIX) ? trimmed : `${ORG_EVENT_CONSUMER_PREFIX}${trimmed}`;
}

function deliverPolicyOf(value: OrgEventConsumerOptions['deliverPolicy']): DeliverPolicy {
  if (value === 'new') return DeliverPolicy.New;
  if (value === 'last') return DeliverPolicy.Last;
  return DeliverPolicy.All;
}

/** 目标 consumer 配置（唯一真相；只声明本条关心的字段）。 */
export type OrgEventConsumerConfig = Pick<ConsumerConfig, 'durable_name'> & Partial<ConsumerConfig>;

export function buildOrgEventConsumerConfig(options: OrgEventConsumerOptions): OrgEventConsumerConfig {
  const maxDeliver = options.maxDeliver ?? DEFAULT_MAX_DELIVER;
  const ackWaitMs = options.ackWaitMs ?? DEFAULT_ACK_WAIT_MS;
  const maxAckPending = options.maxAckPending ?? DEFAULT_MAX_ACK_PENDING;
  if (!Number.isInteger(maxDeliver) || maxDeliver < 1) {
    throw new Error(`ensureOrgEventConsumer：maxDeliver 必须是正整数（实际 ${String(options.maxDeliver)}）`);
  }
  if (!Number.isInteger(ackWaitMs) || ackWaitMs < 1) {
    throw new Error(`ensureOrgEventConsumer：ackWaitMs 必须是正整数（实际 ${String(options.ackWaitMs)}）`);
  }
  if (!Number.isInteger(maxAckPending) || maxAckPending < 1) {
    throw new Error(`ensureOrgEventConsumer：maxAckPending 必须是正整数（实际 ${String(options.maxAckPending)}）`);
  }
  const filterSubjects = options.filterSubjects ?? ['dsh.org.>'];
  if (!Array.isArray(filterSubjects) || filterSubjects.length === 0) {
    throw new Error('ensureOrgEventConsumer：filterSubjects 不能为空数组');
  }
  return {
    durable_name: consumerName(options.name),
    ack_policy: AckPolicy.Explicit,
    deliver_policy: deliverPolicyOf(options.deliverPolicy),
    replay_policy: ReplayPolicy.Instant,
    filter_subjects: [...filterSubjects],
    max_deliver: maxDeliver,
    ack_wait: ackWaitMs * NANOS_PER_MS,
    max_ack_pending: maxAckPending,
    ...(options.description === undefined ? {} : { description: options.description }),
  };
}

export type OrgEventConsumerAction = 'created' | 'updated' | 'unchanged';

export interface EnsureOrgEventConsumerResult {
  action: OrgEventConsumerAction;
  config: OrgEventConsumerConfig;
  drifted: string[];
}

/** 单测 seam：只依赖 manager 的三个方法。 */
export interface ConsumersManagerLike {
  info(stream: string, name: string): Promise<{ config: ConsumerConfig }>;
  add(stream: string, config: ConsumerConfig): Promise<{ config: ConsumerConfig }>;
  update(stream: string, name: string, config: ConsumerConfig): Promise<{ config: ConsumerConfig }>;
}

export interface EnsureOrgEventConsumerDeps {
  stream?: string;
  manager?: () => Promise<ConsumersManagerLike>;
  attempts?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** 本条关心的对齐字段（其余字段保留 server 现值；update 是整体替换）。 */
const DRIFT_FIELDS = [
  'ack_policy',
  'deliver_policy',
  'replay_policy',
  'filter_subjects',
  'max_deliver',
  'ack_wait',
  'max_ack_pending',
] as const;

function normList(values: string[] | undefined): string[] {
  return [...(values ?? [])].sort();
}

export function diffOrgEventConsumerConfig(
  actual: OrgEventConsumerConfig,
  desired: OrgEventConsumerConfig,
): string[] {
  const drifted: string[] = [];
  const current = actual as unknown as Record<string, unknown>;
  const target = desired as unknown as Record<string, unknown>;
  for (const field of DRIFT_FIELDS) {
    if (field === 'filter_subjects') {
      if (JSON.stringify(normList(actual.filter_subjects)) !== JSON.stringify(normList(desired.filter_subjects))) {
        drifted.push(field);
      }
      continue;
    }
    if (current[field] !== target[field]) drifted.push(field);
  }
  return drifted;
}

function isConsumerMissing(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const apiError = error as { code?: unknown; api_error?: { code?: unknown; err_code?: unknown } };
  if (apiError.code === '404' || apiError.code === 404) return true;
  const inner = apiError.api_error;
  if (inner !== undefined && (inner.code === 404 || inner.err_code === 10014)) return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' && /consumer not found/i.test(message);
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 建/对齐 durable consumer（幂等三态）。`deliver_policy` 只在**创建**时生效，
 * server 不允许改（改起点等于改语义），故 `updated` 时若它漂移只记录、不尝试覆盖。
 */
export async function ensureOrgEventConsumer(
  connection: Pick<NatsConnection, 'jetstreamManager'>,
  options: OrgEventConsumerOptions,
  deps: EnsureOrgEventConsumerDeps = {},
): Promise<EnsureOrgEventConsumerResult> {
  const stream = deps.stream ?? 'ORG_EVENTS';
  const attempts = deps.attempts ?? 3;
  const retryDelayMs = deps.retryDelayMs ?? 500;
  const sleep = deps.sleep ?? defaultSleep;
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new Error(`ensureOrgEventConsumer：attempts 非法（${String(deps.attempts)}）`);
  }
  const desired = buildOrgEventConsumerConfig(options);

  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const manager = deps.manager
        ? await deps.manager()
        : ((await connection.jetstreamManager()) as unknown as {
            consumers: ConsumersManagerLike;
          }).consumers;
      return await ensureConsumerOnce(manager, stream, desired);
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await sleep(retryDelayMs * attempt);
    }
  }
  throw new Error(
    `${desired.durable_name} 建 consumer 失败（尝试 ${attempts} 次）：${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
    { cause: lastError },
  );
}

async function ensureConsumerOnce(
  manager: ConsumersManagerLike,
  stream: string,
  desired: OrgEventConsumerConfig,
): Promise<EnsureOrgEventConsumerResult> {
  const name = desired.durable_name as string;
  let existing: ConsumerConfig | undefined;
  try {
    existing = (await manager.info(stream, name)).config;
  } catch (error) {
    if (!isConsumerMissing(error)) throw error;
  }
  if (existing === undefined) {
    const created = await manager.add(stream, desired as ConsumerConfig);
    return { action: 'created', config: created.config as OrgEventConsumerConfig, drifted: [] };
  }
  const drifted = diffOrgEventConsumerConfig(existing as OrgEventConsumerConfig, desired);
  const fixable = drifted.filter((field) => field !== 'deliver_policy');
  if (fixable.length === 0) {
    return { action: 'unchanged', config: existing as OrgEventConsumerConfig, drifted };
  }
  // update 是整体替换：以 server 现值为底，只覆盖可对齐字段；deliver_policy 保持 server 现值
  const merged = { ...(existing as object), ...(desired as object), name } as ConsumerConfig;
  const updated = await manager.update(stream, name, merged);
  return { action: 'updated', config: updated.config as OrgEventConsumerConfig, drifted: fixable };
}

/* ────────────────────────── 消费循环 ────────────────────────── */

/** handler 的结论：处理成功 / 稍后重试 / 永久丢弃。 */
export type OrgEventHandleOutcome = 'ack' | 'retry' | 'drop';

export interface OrgEventDelivery {
  /** NATS subject。 */
  subject: string;
  /** 解析并校验通过的信封。 */
  event: OrgEvent;
  /** 原始字符串（排障用）。 */
  raw: string;
  /** 该消息第几次投递（1 起）。 */
  deliveryCount: number;
  /** `Nats-Msg-Id` 头（发布侧写的就是 `event_id`）。 */
  msgId?: string;
}

export interface OrgEventMessageLike {
  subject: string;
  string(): string;
  info?: { deliveryCount?: number };
  headers?: { get(key: string): string | undefined };
  ack(): void;
  nak(delayMs?: number): void;
  term(): void;
}

export interface OrgEventMessagesLike extends AsyncIterable<OrgEventMessageLike> {
  stop(err?: Error): void;
}

export type OrgEventHandler = (delivery: OrgEventDelivery) => Promise<OrgEventHandleOutcome> | OrgEventHandleOutcome;

export interface RunOrgEventConsumerOptions {
  messages: OrgEventMessagesLike;
  handler: OrgEventHandler;
  /** 最大投递次数（与 consumer 配置一致），用于把超限的 retry 升级成 term。 */
  maxDeliver?: number;
  nakBackoffMs?: number;
  /** 内部错误观察（解析失败、handler 抛异常）；不抛给调用方。 */
  onError?: (error: Error, context: { subject?: string }) => void;
}

export interface OrgEventConsumerStats {
  received: number;
  acked: number;
  retried: number;
  dropped: number;
  invalid: number;
  handlerErrors: number;
  stopped: boolean;
}

export interface OrgEventConsumerHandle {
  /** 停止拉取（幂等；已 ack 的不受影响）。 */
  stop(): void;
  /** 等循环真正退出（含 producer 侧 stop 之后再等）。 */
  done(): Promise<void>;
  stats(): OrgEventConsumerStats;
}

/** 把一条消息解析成信封：坏 JSON / 校验不过都返回结构化原因（调用方据此 term）。 */
export function parseOrgEventMessage(message: Pick<OrgEventMessageLike, 'string'>):
  | { ok: true; event: OrgEvent }
  | { ok: false; reason: string; detail?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(message.string());
  } catch (error) {
    return { ok: false, reason: 'bad-json', detail: error instanceof Error ? error.message : String(error) };
  }
  const validated = validateOrgEvent(parsed);
  if (!validated.ok) {
    return {
      ok: false,
      reason: validated.reason,
      ...(validated.detail === undefined ? {} : { detail: validated.detail }),
    };
  }
  return { ok: true, event: validated.value };
}

function nakDelay(deliveryCount: number, base: number): number {
  return Math.min(base * Math.max(1, deliveryCount), MAX_NAK_BACKOFF_MS);
}

/**
 * 消费循环：`for await` 拉一条、处理一条、按结论 ack/nak/term。
 *
 * **串行**是刻意的：I43 要求「同一 org 的事件按顺序处理」（组织内的因果关系，乱序会让管家看到
 * 昨天的状态改今天的任务）。要并行就在 I43 层按 org 分队列，而不是在这里 `Promise.all`。
 */
export function runOrgEventConsumer(options: RunOrgEventConsumerOptions): OrgEventConsumerHandle {
  const { messages, handler } = options;
  const maxDeliver = options.maxDeliver ?? DEFAULT_MAX_DELIVER;
  const nakBackoffMs = options.nakBackoffMs ?? DEFAULT_NAK_BACKOFF_MS;
  const stats: OrgEventConsumerStats = {
    received: 0,
    acked: 0,
    retried: 0,
    dropped: 0,
    invalid: 0,
    handlerErrors: 0,
    stopped: false,
  };

  const notify = (error: Error, subject?: string): void => {
    try {
      options.onError?.(error, subject === undefined ? {} : { subject });
    } catch {
      // onError 自己炸了也不能拖垮消费循环
    }
  };

  const loop = (async () => {
    try {
      for await (const message of messages) {
        stats.received += 1;
        const deliveryCount = message.info?.deliveryCount ?? 1;

        const parsed = parseOrgEventMessage(message);
        if (!parsed.ok) {
          // 坏消息重投一万次也不会变好：直接 term，别占着 max_deliver
          stats.invalid += 1;
          notify(new Error(`组织事件不合法（${parsed.reason}）：${parsed.detail ?? ''}`), message.subject);
          message.term();
          continue;
        }

        let outcome: OrgEventHandleOutcome;
        try {
          outcome = await handler({
            subject: message.subject,
            event: parsed.event,
            raw: message.string(),
            deliveryCount,
            ...(message.headers?.get('Nats-Msg-Id') === undefined
              ? {}
              : { msgId: message.headers.get('Nats-Msg-Id') }),
          });
        } catch (error) {
          stats.handlerErrors += 1;
          notify(error instanceof Error ? error : new Error(String(error)), message.subject);
          outcome = 'retry';
        }

        if (outcome === 'ack') {
          stats.acked += 1;
          message.ack();
          continue;
        }
        if (outcome === 'drop') {
          stats.dropped += 1;
          message.term();
          continue;
        }
        // retry：到顶就 term（毒消息不能永远占着窗口），否则带退避重投
        if (deliveryCount >= maxDeliver) {
          stats.dropped += 1;
          notify(
            new Error(`已投递 ${deliveryCount} 次仍失败，转 term（死信归 I45）：${parsed.event.event_id}`),
            message.subject,
          );
          message.term();
          continue;
        }
        stats.retried += 1;
        message.nak(nakDelay(deliveryCount, nakBackoffMs));
      }
    } catch (error) {
      // 迭代器异常（连接断开 / 被人 stop）：记一笔，未 ack 的消息由 server 超时重投
      notify(error instanceof Error ? error : new Error(String(error)));
    } finally {
      stats.stopped = true;
    }
  })();

  return {
    stop(): void {
      messages.stop();
    },
    done(): Promise<void> {
      return loop;
    },
    stats(): OrgEventConsumerStats {
      return { ...stats };
    },
  };
}

/* ────────────────────────── 接线便捷函数 ────────────────────────── */

export interface StartOrgEventConsumerOptions extends OrgEventConsumerOptions {
  stream?: string;
  maxMessages?: number;
  expiresMs?: number;
  handler: OrgEventHandler;
  onError?: (error: Error, context: { subject?: string }) => void;
}

export interface OrgEventConsumerStartResult extends OrgEventConsumerHandle {
  ensure: EnsureOrgEventConsumerResult;
}

/**
 * 一步到位：建/对齐 consumer → `consumers.get(durable)` → `consume()` → 跑循环。
 * I35 装配时只需要 `await startOrgEventConsumer(nc, {name:'wake', handler})`。
 */
export async function startOrgEventConsumer(
  connection: Pick<NatsConnection, 'jetstream' | 'jetstreamManager'>,
  options: StartOrgEventConsumerOptions,
): Promise<OrgEventConsumerStartResult> {
  const stream = options.stream ?? 'ORG_EVENTS';
  const ensure = await ensureOrgEventConsumer(connection, options, { stream });
  const client = connection.jetstream() as unknown as {
    consumers: {
      get(stream: string, opts: { name: string }): Promise<{ consume(opts?: Record<string, number>): Promise<OrgEventMessagesLike> }>;
    };
  };
  const consumer = await client.consumers.get(stream, { name: ensure.config.durable_name as string });
  const messages = await consumer.consume({
    ...(options.maxMessages === undefined ? {} : { max_messages: options.maxMessages }),
    ...(options.expiresMs === undefined ? {} : { expires: options.expiresMs }),
  });
  const handle = runOrgEventConsumer({
    messages,
    handler: options.handler,
    maxDeliver: options.maxDeliver ?? DEFAULT_MAX_DELIVER,
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
  return {
    ...handle,
    ensure,
  };
}
