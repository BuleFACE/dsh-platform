/**
 * B33-I06 · agentd worker 骨架：JetStream 消费编排。
 *
 * 职责（契约 §5 / §8）：
 * 1. 持久消费者 `agentd-worker` 过滤 `dsh.cmd.>`，显式 ACK；
 * 2. 按 `sessionId` 串行链分片，同 sid 严格串行，跨 sid 并行；
 * 3. 信封校验复用冻结 schema（`envelope.ts`）；非法信封 TERM 终止投递，不重投；
 * 4. 并发上限 `AGENTD_MAX_INFLIGHT`（默认 16）：在飞数达上限不再抢新消息；
 * 5. 优雅停机：SIGTERM → 停止拉取 → drain 在途 → 关闭连接。
 *
 * 边界：不建流（流归 I05 资源脚本 / I11 initContainer）；不写 `dsh_command_state`
 * KV（归 I07，仅留 `IdempotencyHook` 接入点）；不写 REST 路由（归 I08）；
 * 不含任何 IM / Matrix 交互代码。
 */
import {
  AckPolicy,
  DeliverPolicy,
  ReplayPolicy,
  connect,
  nanos,
  type Consumer,
  type JsMsg,
  type NatsConnection,
} from 'nats';
import { validateEnvelope } from './envelope.js';
import { SessionChains } from './session-chain.js';
import type { CommandEnvelope, WorkerConfig } from './types.js';

/** 命令流默认名（worker 不建流，仅消费）。 */
export const DEFAULT_STREAM_NAME = 'DSH_COMMANDS';
/** 持久消费者名（契约 §5）。 */
export const DEFAULT_DURABLE_NAME = 'agentd-worker';
/** 默认并发上限（env `AGENTD_MAX_INFLIGHT`；与桥进程池上限对齐，G-2 实测口径）。 */
export const DEFAULT_MAX_INFLIGHT = 16;
/** 消费轮询空批次过期（ms）；nats.js 要求 expires ≥ 1000ms。 */
const POLL_EXPIRE_MS = 1_000;
/** 拉取节流间隔（ms）：在飞达上限时让出事件循环。 */
const THROTTLE_MS = 20;
/** 消费轮询遇错退避（ms）。 */
const FETCH_RETRY_MS = 100;
/** 消费者 `max_deliver`（契约 §5：3 次后进 DLQ）。 */
const MAX_DELIVER = 3;
/** 消费者 `ack_wait` 默认天花板（ms）：契约口径 `ack_wait = deadlineMs + 30s`；
 *  消费者级 ack_wait 是全消息统一的重投宽限，单条 `deadlineMs` 由处理器超时包装 enforce（I12）。 */
const DEFAULT_ACK_WAIT_MS = 150_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readPositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`非法 env 值: ${raw}（须为正整数）`);
  }
  return n;
}

export interface AgentdWorkerOptions {
  /** 幂等接入点（I07 落地；骨架默认空实现，不写 KV）。 */
  idempotency?: import('./types.js').IdempotencyHook;
}

/**
 * agentd worker。`start()` 后台拉起消费循环；`stop()` 完成优雅停机。
 * 测试可注入本地 nats-server 地址（`natsUrl`），不连测试机、不建现场流。
 */
export class AgentdWorker {
  private readonly config: Required<Omit<WorkerConfig, 'streamName' | 'durableName' | 'ackWaitBufferMs'>> & {
    streamName: string;
    durableName: string;
    ackWaitMs: number;
  };
  private readonly chains = new SessionChains();
  private readonly idempotency: import('./types.js').IdempotencyHook | undefined;
  private nc: NatsConnection | null = null;
  private consumer: Consumer | null = null;
  private stopping = false;
  private loopDone: Promise<void> | null = null;

  constructor(config: WorkerConfig, options: AgentdWorkerOptions = {}) {
    const maxInflight = readPositiveInt(
      config.maxInflight === undefined ? undefined : String(config.maxInflight),
      DEFAULT_MAX_INFLIGHT,
    );
    this.config = {
      natsUrl: config.natsUrl,
      streamName: config.streamName ?? DEFAULT_STREAM_NAME,
      durableName: config.durableName ?? DEFAULT_DURABLE_NAME,
      maxInflight,
      ackWaitMs: config.ackWaitBufferMs ?? DEFAULT_ACK_WAIT_MS,
      handler: config.handler,
    };
    this.idempotency = options.idempotency;
  }

  get activeCount(): number {
    return this.chains.activeCount;
  }

  get pendingCount(): number {
    return this.chains.pendingCount;
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  /** 建连、确保持久消费者、后台启动消费循环。 */
  async start(): Promise<void> {
    this.nc = await connect({
      servers: this.config.natsUrl,
      // 启动期连不上快速失败，由 main 决定退出；运行期允许有限重连。
      maxReconnectAttempts: 10,
      reconnectTimeWait: 500,
      waitOnFirstConnect: true,
      name: this.config.durableName,
    });
    this.consumer = await this.ensureConsumer();
    this.loopDone = this.loop();
  }

  /** 优雅停机：停止拉取 → drain 在途 → 关闭连接。 */
  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    if (this.loopDone !== null) {
      await this.loopDone.catch(() => undefined);
    }
    // 已出队但未终态的命令留未 ACK，重启后由服务端重投（at-least-once，契约 §5）。
    await this.chains.drain();
    const nc = this.nc;
    this.nc = null;
    this.consumer = null;
    if (nc !== null && !nc.isClosed()) {
      try {
        await nc.flush();
      } catch {
        // 关闭前 flush 失败不阻止 close。
      }
      await nc.close();
    }
  }

  private async ensureConsumer(): Promise<Consumer> {
    const nc = this.requireConnection();
    const jsm = await nc.jetstreamManager();
    const js = nc.jetstream();
    let info;
    try {
      info = await jsm.consumers.info(this.config.streamName, this.config.durableName);
    } catch {
      info = await jsm.consumers.add(this.config.streamName, {
        durable_name: this.config.durableName,
        filter_subject: 'dsh.cmd.>',
        ack_policy: AckPolicy.Explicit,
        deliver_policy: DeliverPolicy.All,
        replay_policy: ReplayPolicy.Instant,
        max_ack_pending: this.config.maxInflight,
        max_deliver: MAX_DELIVER,
        ack_wait: nanos(this.config.ackWaitMs),
        inactive_threshold: nanos(60_000),
      });
    }
    return js.consumers.get(this.config.streamName, info.name);
  }

  private async loop(): Promise<void> {
    const consumer = this.requireConsumer();
    while (!this.stopping) {
      // 并发上限：在飞数达上限不再抢新消息（拉取节流；与 max_ack_pending=16 同值但语义不同）。
      if (this.chains.activeCount >= this.config.maxInflight) {
        await sleep(THROTTLE_MS);
        continue;
      }
      let messages: AsyncIterable<JsMsg>;
      try {
        messages = await consumer.fetch({
          max_messages: this.config.maxInflight,
          expires: POLL_EXPIRE_MS,
        });
      } catch (error) {
        if (this.stopping) return;
        console.error(`[agentd] consumer.fetch 失败，退避重试: ${error instanceof Error ? error.message : String(error)}`);
        await sleep(FETCH_RETRY_MS);
        continue;
      }
      for await (const msg of messages) {
        if (this.stopping) return; // 留未 ACK，重启重投
        this.dispatch(msg);
      }
    }
  }

  private dispatch(msg: JsMsg): void {
    const raw = msg.string();
    const result = validateEnvelope(raw);
    if (result.status === 'invalid') {
      // 非法信封不可重试：TERM 终止投递，不重投；issues 留痕排障。DLQ 口径见契约 §8。
      console.warn(`[agentd] 非法信封 TERM: issues=${result.issues.map((i) => `${i.path} ${i.message}`).join('; ')}`);
      msg.term();
      return;
    }

    let envelope: CommandEnvelope;
    try {
      envelope = JSON.parse(raw) as CommandEnvelope;
    } catch (error) {
      console.warn(`[agentd] 报文解析失败 TERM: ${error instanceof Error ? error.message : String(error)}`);
      msg.term();
      return;
    }

    // TODO(I07): 幂等接入点——先 lookup(commandId)；命中既有终态则直接 ACK 返回，不重复执行。
    // 当前骨架不做二次投递去重，不写 dsh_command_state KV。
    void this.idempotency;

    void this.chains
      .enqueue(envelope.sessionId, async () => {
        let outcome;
        try {
          outcome = await this.config.handler(envelope);
        } catch (error) {
          // 处理器抛错按可重试失败（引擎 5xx / 崩溃口径）NAK；
          // 不可重试错误（如 SESSION_EVENTS_TRIMMED）应由 handler 以 outcome.retryable=false 透出。
          outcome = {
            status: 'failed' as const,
            retryable: true,
            error: { code: 'HANDLER_EXCEPTION', message: error instanceof Error ? error.message : String(error) },
          };
        }
        if (outcome.retryable) {
          msg.nak();
        } else {
          // succeeded / failed（不可重试）/ timeout：终态 ACK，不重试（契约 §8）。
          msg.ack();
        }
      })
      .catch((error) => {
        // 链上未预期的兜底：尽量 NAK 让服务端重投；ACK/NAK 已发过的消息重复调用是 no-op。
        console.error(`[agentd] 命令处置异常: ${error instanceof Error ? error.message : String(error)}`);
        try {
          msg.nak();
        } catch {
          // 连接已关闭等情形不再二次动作。
        }
      });
  }

  private requireConnection(): NatsConnection {
    if (this.nc === null) throw new Error('NATS 连接尚未建立');
    return this.nc;
  }

  private requireConsumer(): Consumer {
    if (this.consumer === null) throw new Error('JetStream 消费者尚未建立');
    return this.consumer;
  }
}
