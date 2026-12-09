/**
 * B33-I06 · agentd worker 骨架类型定义。
 *
 * 口径对齐《B33-命令面契约》§5（消费语义）与 §8（失败面）：
 * - 持久消费者 `agentd-worker`，过滤主题 `dsh.cmd.>`；
 * - 同一 `sessionId` 严格串行，不同 sid 可并行；
 * - 并发上限 `AGENTD_MAX_INFLIGHT`（默认 16）；
 * - 终态（succeeded / failed / timeout）后 ACK；可重试失败 NAK 退避，max_deliver 超限进 DLQ；
 * - SIGTERM 停止拉取、drain 在途、关闭连接。
 *
 * 边界：本骨架不写 `dsh_command_state` KV（归 I07），不写 REST 路由（归 I08），
 * 不含任何 IM / Matrix 交互代码。
 */

/** 命令动词闭集（取值与 schema `verb` enum 一致；字段真值在 schema JSON，此处仅作类型镜像）。 */
export type CommandVerb = 'turn' | 'close' | 'resume' | 'cancel';

/**
 * 命令信封（BD36 双层）。字段约束以冻结 schema 为唯一真相：
 * `docs/design/schemas/b33-command-envelope.v1.json`（draft-07，`schemaVersion=1.0`，
 * `additionalProperties:false`）；本接口不另立字段表。
 */
export interface CommandEnvelope {
  commandId: string;
  sessionId: string;
  verb: CommandVerb;
  issuedAt: string;
  producer: string;
  schemaVersion: '1.0';
  domain?: 'business';
  type?: string;
  deadlineMs?: number;
  caller?: { kind: string; id: string; scopes?: string[] };
  traceId?: string;
  payload?: {
    input?: string;
    presetId?: string;
    dsh?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

/** 信封分类（与 I02 校验器同口径）：`valid` 带 `payload.dsh`；`degraded` 合法但无 `payload.dsh`；`invalid` 校验不过。 */
export type EnvelopeStatus = 'valid' | 'degraded' | 'invalid';

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface ValidationResult {
  status: EnvelopeStatus;
  issues: readonly ValidationIssue[];
}

/** 命令终态闭集（契约 §6；worker 侧产出不含 accepted/running，那是 KV 状态机）。 */
export type CommandOutcomeStatus = 'succeeded' | 'failed' | 'timeout';

export interface CommandError {
  code: string;
  message: string;
}

/**
 * 处理器产出。`retryable` 对齐契约 §8：
 * - 引擎 5xx / 进程崩溃 → 可重试（NAK + 退避，3 次后进 DLQ）；
 * - `SESSION_EVENTS_TRIMMED` 等不可重试错误 → `retryable=false`（置 failed，不重试）；
 * - `deadlineMs` 到 → `timeout`，ACK，不重试。
 */
export interface CommandOutcome {
  status: CommandOutcomeStatus;
  error?: CommandError;
  retryable: boolean;
}

/**
 * 命令处理器 seam：由部署接线（I11）注入到 engine-bridge 的实际调用；
 * 骨架阶段只定义端口，不写引擎协议、不写会话事件（会话事件仍由桥按 BD34 单写手写入）。
 */
export type CommandHandler = (envelope: CommandEnvelope) => Promise<CommandOutcome>;

/** 一条已摄入命令的回执端口（ACK / NAK / TERM 原语）。 */
export interface IngestedCommand {
  /** 解析 + 校验后的信封。 */
  envelope: CommandEnvelope;
  /** 原始报文（排障留痕，不改写）。 */
  raw: string;
  /** 终态 ACK：成功 / 不可重试失败 / 超时。 */
  ack(): void;
  /** NAK：可重试失败，按消费者退避重投；max_deliver 超限由服务端进 DLQ。 */
  nak(): void;
  /** TERM：终止投递（非法信封等不可重试情形），不再重投；DLQ 口径见契约 §8。 */
  term(): void;
}

/** worker 运行配置。 */
export interface WorkerConfig {
  /** NATS 地址（env `NATS_URL`，默认 `nats://127.0.0.1:4222`）。 */
  natsUrl: string;
  /**
   * 命令流名（默认 `DSH_COMMANDS`）。worker 只做消费、不建流；
   * 流由 I05 资源脚本 / I11 initContainer 确保（契约 §2）。
   */
  streamName?: string;
  /** 持久消费者名（契约 §5：`agentd-worker`）。 */
  durableName?: string;
  /** 并发上限（env `AGENTD_MAX_INFLIGHT`，默认 16；与桥进程池上限对齐，G-2 实测口径）。 */
  maxInflight?: number;
  /** ack_wait 在 `deadlineMs` 之上的缓冲（默认 30_000ms，契约 §5）。 */
  ackWaitBufferMs?: number;
  /** 命令处理器 seam（I11 接桥）。 */
  handler: CommandHandler;
}

/**
 * 幂等接入点（**I07 落地**）。骨架只留接口签名与 TODO：
 * - 不写 `dsh_command_state` 的 create / 冲突覆盖；
 * - 不做二次投递去重判定。
 * I07 在本接口上接 KV create 语义（契约 §6：创建失败＝已存在，直接读既有状态返回，不覆盖）。
 */
export interface IdempotencyHook {
  /** 按 `commandId` 查既有状态；未命中返回 `null`。TODO(I07): 接 `dsh_command_state` KV 读路径。 */
  lookup(commandId: string): Promise<unknown | null>;
  /** 登记 accepted/running。TODO(I07): KV create 语义，冲突不覆盖。 */
  recordAccepted(envelope: CommandEnvelope): Promise<void>;
}
