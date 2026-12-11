/**
 * B33-I07 · agentd worker：JetStream 消费编排 + 命令幂等 / 结果 KV。
 *
 * 职责（契约 §5 / §6 / §8）：
 * 1. 持久消费者 `agentd-worker` 过滤 `dsh.cmd.>`，显式 ACK；
 * 2. 按 `sessionId` 串行链分片，同 sid 严格串行，跨 sid 并行；
 *    L05：`cancel` 旁路串行链直接处理，不排在在途 turn 之后（v2 §五 cancel 特判）；
 * 3. 信封校验复用冻结 schema（`envelope.ts`）；非法信封 TERM 终止投递，不重投；
 *    L04：TERM 路径与 max_deliver 用尽路径先把原报文入死信流（`dlq.ts`）；
 * 4. 并发上限 `AGENTD_MAX_INFLIGHT`（默认 16）：在飞数达上限不再抢新消息；
 *    L06：组织子上限 `AGENTD_MAX_INFLIGHT_PER_ORG`（默认 4）按 orgId 计数在飞；
 *    本组织达上限时新命令留流不 ACK，不影响其他组织；全局上限兜底口径不变；
 * 5. 幂等：`commandId` 命中既有终态直接回旧结果（处理器不重调）；同 commandId 进程内单飞；
 *    状态落盘 `dsh_command_state` KV（桶级 ttl=24h，history=1）；
 * 6. 优雅停机：SIGTERM → 停止拉取 → drain 在途 → 关闭连接。
 *
 * 边界：不建流（流归 I05 资源脚本 / I11 initContainer）；不写 REST 路由（归 I08）；
 * 不含任何 IM / Matrix 交互代码。
 */
import {
  AckPolicy,
  DeliverPolicy,
  ReplayPolicy,
  StorageType,
  connect,
  nanos,
  type Consumer,
  type JsMsg,
  type NatsConnection,
} from 'nats';
import { parseCommandSubject, validateEnvelope } from './envelope.js';
import { dlqSubjectFor, NatsDlqProducer, type DlqProducer, type DlqReason } from './dlq.js';
import { SessionChains } from './session-chain.js';
import {
  DEFAULT_STATE_KV_NAME,
  IdempotencyService,
  NatsCommandStateStore,
  type CommandStateStore,
} from './idempotency.js';
import {
  DEFAULT_SESSION_HEADERS_KV_NAME,
  NatsSessionHeaderStore,
  type SessionHeaderQuery,
} from './bridge/session-header-store.js';
import type { CommandEnvelope, CommandOutcome, IdempotencyHook, WorkerConfig } from './types.js';
import { OrgLimiter, DEFAULT_MAX_PER_ORG } from './org-limiter.js';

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
  /** 幂等接入点（默认由 worker 按连接构造 `IdempotencyService`；测试可注入假实现）。 */
  idempotency?: IdempotencyHook;
  /** 测试注入状态存储；生产由 worker 按连接打开 `dsh_command_state` 桶。 */
  stateStore?: CommandStateStore;
  /** 测试注入会话头部只读端口；生产由 worker 按连接打开 `dsh_session_headers` 桶。 */
  headerStore?: SessionHeaderQuery;
  /** 测试注入死信生产者；生产由 worker 按连接构造 `NatsDlqProducer`。 */
  dlq?: DlqProducer;
  /** 测试注入组织子上限护栏；生产由 worker 按默认上限 `DEFAULT_MAX_PER_ORG` 构造。 */
  orgLimiter?: OrgLimiter;
}

/**
 * agentd worker。`start()` 后台拉起消费循环；`stop()` 完成优雅停机。
 * 测试可注入本地 nats-server 地址（`natsUrl`），不连测试机、不建现场流。
 */
export class AgentdWorker {
  private readonly config: Required<Omit<WorkerConfig, 'streamName' | 'durableName' | 'ackWaitBufferMs' | 'defaultOrgId'>> & {
    streamName: string;
    durableName: string;
    ackWaitMs: number;
    defaultOrgId?: string;
  };
  private readonly chains = new SessionChains();
  private readonly orgLimiter: OrgLimiter;
  private idempotency: IdempotencyHook | null = null;
  private readonly injectedStore: CommandStateStore | null;
  private headerStore: SessionHeaderQuery | null = null;
  private readonly injectedHeaderStore: SessionHeaderQuery | null;
  private dlq: DlqProducer | null = null;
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
      stateKvName: config.stateKvName ?? DEFAULT_STATE_KV_NAME,
      headerKvName: config.headerKvName ?? DEFAULT_SESSION_HEADERS_KV_NAME,
      stateStorage: config.stateStorage ?? StorageType.File,
      defaultOrgId: config.defaultOrgId,
      handler: config.handler,
    };
    this.idempotency = options.idempotency ?? null;
    this.injectedStore = options.stateStore ?? null;
    this.injectedHeaderStore = options.headerStore ?? null;
    this.dlq = options.dlq ?? null;
    this.orgLimiter = options.orgLimiter ?? new OrgLimiter(DEFAULT_MAX_PER_ORG);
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

  /** 会话头部只读端口（处理器回填 `lastSequence` 用；`start()` 后可取）。 */
  getHeaderStore(): SessionHeaderQuery {
    if (this.headerStore === null) throw new Error('会话头部桶尚未初始化');
    return this.headerStore;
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
    if (this.idempotency === null) {
      const store =
        this.injectedStore ??
        (await NatsCommandStateStore.open(
          this.requireConnection().jetstream(),
          this.config.stateKvName,
          this.config.stateStorage,
        ));
      this.idempotency = new IdempotencyService(store);
    }
    if (this.headerStore === null) {
      this.headerStore =
        this.injectedHeaderStore ??
        (await NatsSessionHeaderStore.open(this.requireConnection().jetstream(), this.config.headerKvName));
    }
    if (this.dlq === null) {
      this.dlq = new NatsDlqProducer(this.requireConnection());
    }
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
    const subject = parseCommandSubject(msg.subject, this.config.defaultOrgId);
    if (subject === null) {
      // 主题形状非法（前缀 / 段数 / orgId 字符集 / 空段）：不可重试，TERM 终止投递。
      // L04：TERM 之前先把原报文入死信流留痕复盘。
      console.warn(`[agentd] 非法命令主题 TERM: subject=${msg.subject}`);
      this.sendToDlq(msg, 'invalid-subject');
      msg.term();
      return;
    }

    const result = validateEnvelope(raw);
    if (result.status === 'invalid' || result.envelope === null) {
      // 非法信封不可重试：TERM 终止投递，不重投；issues 留痕排障。
      // L04：TERM 之前先把原报文入死信流留痕复盘（契约 §8 DLQ 口径）。
      console.warn(
        `[agentd] 非法信封 TERM: issues=${result.issues.map((i) => `${i.path} ${i.message}`).join('; ')}`,
      );
      this.sendToDlq(msg, 'invalid-envelope');
      msg.term();
      return;
    }

    const envelope = result.envelope;
    // 兼容窗口标记：v1 补全（result.upgraded）或三段旧主题接入（subject.legacy）任一成立。
    envelope.upgraded = result.upgraded || subject.legacy;
    // 主题 orgId 回填到信封内部字段，供处理器调桥透传 X-Org-Id 头（v2 §九（二））。
    envelope.orgId = subject.orgId;

    // L06 组织子上限：本组织在飞达上限时留流不 ACK / 不 NAK / 不 TERM，等服务端按 ack_wait 重投；
    // 其他组织的命令不受本组织占用影响；全局 AGENTD_MAX_INFLIGHT 兜底口径不变。
    if (!this.orgLimiter.tryAcquire(subject.orgId)) {
      // B33-I22 兜底：此处不是新机制，只是补齐 catch / retryable 路径已有的 max_deliver 用尽兜底——
      // 留流消息被反复重投，若投递次数已达 MAX_DELIVER，与既有两条路径同一 reason、同一 sendToDlq、
      // 同一 TERM 语义：先入死信留痕再 TERM 终止投递；未用尽则维持留流 return。
      if (msg.info.deliveryCount >= MAX_DELIVER) {
        console.warn(
          `[agentd] 组织子上限留流已到 max_deliver，转死信: orgId=${subject.orgId} ` +
            `commandId=${envelope.commandId} deliveryCount=${msg.info.deliveryCount}`,
        );
        this.sendToDlq(msg, 'max-deliver-exceeded');
        void this.writeDlqTerminal(envelope, 'max-deliver-exceeded');
        msg.term();
        return;
      }
      console.warn(
        `[agentd] 组织子上限留流: orgId=${subject.orgId} commandId=${envelope.commandId} ` +
          `limit=${this.orgLimiter.maxPerOrg} deliveryCount=${msg.info.deliveryCount}`,
      );
      return;
    }

    void this.runWithIdempotency(envelope, msg, subject.orgId).catch((error) => {
      // 链上未预期的兜底：尽量 NAK 让服务端重投；ACK/NAK 已发过的消息重复调用是 no-op。
      this.orgLimiter.release(subject.orgId);
      console.error(`[agentd] 命令处置异常: ${error instanceof Error ? error.message : String(error)}`);
      // L04：最后一次投递（max_deliver 用尽）兜底入死信，避免异常路径丢消息不留痕。
      if (msg.info.deliveryCount >= MAX_DELIVER) {
        this.sendToDlq(msg, 'max-deliver-exceeded');
        void this.writeDlqTerminal(envelope, 'max-deliver-exceeded');
      }
      try {
        msg.nak();
      } catch {
        // 连接已关闭等情形不再二次动作。
      }
    });
  }

  private async runWithIdempotency(envelope: CommandEnvelope, msg: JsMsg, orgId: string): Promise<void> {
    const idem = this.requireIdempotency();
    const decision = await idem.preProcess(envelope, orgId);

    // orgId 交叉核对（契约 §九（二）消费侧）：既有 KV 记录的 orgId 与主题不符 → 非法信封 TERM + 告警。
    // 旧记录缺省 orgId（兼容旧写入）不参与核对。L04：TERM 之前先把原报文入死信流。
    const storedOrgId = decision.record.orgId;
    if (storedOrgId !== undefined && storedOrgId !== orgId) {
      console.warn(
        `[agentd] orgId 交叉核对不符 TERM: commandId=${envelope.commandId} 主题 orgId=${orgId} KV orgId=${storedOrgId}`,
      );
      this.orgLimiter.release(orgId);
      this.sendToDlq(msg, 'org-mismatch');
      void this.writeDlqTerminal(envelope, 'org-mismatch');
      msg.term();
      return;
    }

    if (decision.kind === 'replay') {
      // 既有终态：直接回旧结果，处理器不被再次调用（判据 1）。
      this.orgLimiter.release(orgId);
      msg.ack();
      return;
    }

    const execute = async (): Promise<void> => {
      if (decision.kind === 'attach') {
        // 后到者挂载同一在途结果；在途收尾后 ACK（判据 2 单飞）。
        await decision.wait;
        this.orgLimiter.release(orgId);
        msg.ack();
        return;
      }
      await idem.markRunning(envelope, decision.record);
      let outcome: CommandOutcome;
      try {
        outcome = await this.config.handler(envelope);
      } catch (error) {
        // 处理器抛错按可重试失败（引擎 5xx / 崩溃口径）NAK；
        // 不可重试错误（如 SESSION_EVENTS_TRIMMED）应由 handler 以 outcome.retryable=false 透出。
        outcome = {
          status: 'failed',
          retryable: true,
          error: { code: 'HANDLER_EXCEPTION', message: error instanceof Error ? error.message : String(error) },
        };
      }
      await idem.settle(envelope, outcome, decision.record);
      idem.release(envelope.commandId);
      this.orgLimiter.release(orgId);
      if (outcome.retryable) {
        // L04：最后一次投递（max_deliver 用尽）之前先把原报文入死信；其余投递照常 NAK 重投。
        if (msg.info.deliveryCount >= MAX_DELIVER) {
          this.sendToDlq(msg, 'max-deliver-exceeded');
          void this.writeDlqTerminal(envelope, 'max-deliver-exceeded');
        }
        msg.nak();
      } else {
        // succeeded / failed（不可重试）/ timeout / cancelled：终态 ACK，不重试（契约 §8 / v2 §六）。
        msg.ack();
      }
    };

    // L05 cancel 特判：cancel 不排进会话串行链，旁路在途 turn 的串行分片直接处理；
    // 其余 verb 照旧进同 sid 串行链（同 sid 严格串行）。
    if (envelope.verb === 'cancel') {
      await execute();
    } else {
      await this.chains.enqueue(envelope.sessionId, execute);
    }
  }

  /**
   * 死信发布：原报文字节按映射主题入死信流；发布失败不改变终态处置（仅留痕告警）。
   * 不携带 Nats-TTL：死信不吃逐消息 TTL，过期只靠流 max_age=7d。
   * B33-F3：同时带上原始消息编号（流序号 / 主题 / Msg-Id）；取不到写空串，不抛错、不跳过入死信。
   */
  private sendToDlq(msg: JsMsg, reason: DlqReason): void {
    const producer = this.dlq;
    if (producer === null) return;
    void producer
      .publish({
        subject: dlqSubjectFor(msg.subject),
        data: msg.data,
        reason,
        stream: this.config.streamName,
        consumer: this.config.durableName,
        deliveryCount: msg.info.deliveryCount,
        originSequence: msg.info.streamSequence,
        originSubject: msg.subject,
        originMsgId: msg.headers?.get('Nats-Msg-Id') ?? '',
      })
      .catch((error) => {
        console.error(`[agentd] 死信发布失败: ${error instanceof Error ? error.message : String(error)}`);
      });
  }

  /**
   * 死信落定后 best-effort 回写 KV 终态（B33-I22-r3）：`failed` / `retryable=false`，
   * `error` 带死信原因，让门面 `GET /v1/commands/{cid}` 立刻看到终态，不必等在途窗过期 404。
   *
   * - 仅对拿得到 commandId 的路径调用（org-mismatch / max-deliver-exceeded ×3）；
   *   非法主题、非法信封两条路径 envelope 不完整，跳过 KV 回写、不报错；
   * - KV 回写失败只告警，**不阻止死信发布与 TERM**（死信留痕优先，行为不比现状差）；
   * - 终态保护在 `IdempotencyService.settleDlqTerminal` 内，既有终态不被覆盖。
   */
  private async writeDlqTerminal(envelope: CommandEnvelope, reason: DlqReason): Promise<void> {
    const idem = this.idempotency;
    if (idem === null) return;
    const service = idem as IdempotencyService;
    if (typeof service.settleDlqTerminal !== 'function') return;
    try {
      await service.settleDlqTerminal(envelope, reason);
    } catch (error) {
      console.warn(
        `[agentd] 死信终态回写失败（不阻死信与 TERM）: commandId=${envelope.commandId} ` +
          `reason=${reason} ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private requireIdempotency(): IdempotencyHook {
    if (this.idempotency === null) throw new Error('幂等服务尚未初始化');
    return this.idempotency;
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
