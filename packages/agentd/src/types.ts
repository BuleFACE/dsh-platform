import type { StorageType } from 'nats';

/**
 * B33-I06/I07 · agentd worker 类型定义。
 *
 * 口径对齐《B33-命令面契约》§5（消费语义）、§6（幂等状态机）与 §8（失败面）：
 * - 持久消费者 `agentd-worker`，过滤主题 `dsh.cmd.>`；
 * - 同一 `sessionId` 严格串行，不同 sid 可并行；
 * - 并发上限 `AGENTD_MAX_INFLIGHT`（默认 16）；
 * - 终态（succeeded / failed / timeout）后 ACK；可重试失败 NAK 退避，max_deliver 超限进 DLQ；
 * - SIGTERM 停止拉取、drain 在途、关闭连接。
 *
 * 边界：本 worker 不写 REST 路由（归 I08），不含任何 IM / Matrix 交互代码。
 */

/** 命令动词闭集（取值与 schema `verb` enum 一致；字段真值在 schema JSON，此处仅作类型镜像）。 */
export type CommandVerb = 'turn' | 'close' | 'resume' | 'cancel';

/**
 * 命令信封（BD36 双层）。字段约束以冻结 schema 为唯一真相：
 * v1 `docs/design/schemas/b33-command-envelope.v1.json`（`schemaVersion=1.0`）、
 * v2 `docs/design/schemas/b33-command-envelope.v2.json`（`schemaVersion=2.0`）；
 * 本接口不另立字段表。
 */
export interface CommandEnvelope {
  commandId: string;
  sessionId: string;
  verb: CommandVerb;
  issuedAt: string;
  producer: string;
  schemaVersion: '1.0' | '2.0';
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
  /**
   * 内部兼容窗口标记（不进信封 schema、不落 KV 信封字段）：
   * `true` 表示该消息经 v1 补全分支或三段旧主题接入（契约 §三（三））。
   */
  upgraded?: boolean;
  /**
   * 内部字段（不进信封 schema）：命令主题切分出的 orgId，由 worker 在派发前回填，
   * 供处理器调桥时透传 `X-Org-Id` 头（契约 v2 §九（二）；L07 桥侧校验）。
   */
  orgId?: string;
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
  /** 兼容窗口标记：v1 消息经缺失补全后执行；未升级为 false。 */
  upgraded: boolean;
  /** 校验通过并补全后的信封；非法 / 不可解析时为 null。 */
  envelope: CommandEnvelope | null;
}

/** 命令终态闭集（契约 §6 / v2 §六；worker 侧产出不含 accepted/running，那是 KV 状态机）。 */
export type CommandOutcomeStatus = 'succeeded' | 'failed' | 'timeout' | 'cancelled';

/** 命令状态机状态闭集（契约 §6 / v2 §六：accepted → running → 终态）。 */
export type CommandStateStatus = 'accepted' | 'running' | 'succeeded' | 'failed' | 'timeout' | 'cancelled';

export interface CommandError {
  code: string;
  message: string;
}

/**
 * 结果引用（契约 §6 `resultRef`）。`lastSequence` 必须取自 `dsh_session_headers`，
 * 不另造计数（对齐 BD35）；读不到（键不存在 / 值不合法 / KV 报错）时保持 `null`。
 *
 * `state`：`ok` = 头部可读并取到合法序号；`unavailable` = 头部不可读（`lastSequence`
 * 保持 `null`，不估算、不偏移、不沿用上一条命令序号）。读侧（platform-core 门面）容忍
 * 本字段缺省与 `null` 序号。
 */
export interface CommandResultRef {
  sessionId: string;
  lastSequence: number | null;
  /** 头部序号可读状态；缺省按 `ok` 兼容旧记录。 */
  state?: 'ok' | 'unavailable';
}

/** `dsh_command_state` KV 值形状（契约 §6；字段真值以契约为准）。 */
export interface CommandStateRecord {
  status: CommandStateStatus;
  attempt: number;
  startedAt: string | null;
  endedAt: string | null;
  resultRef: CommandResultRef | null;
  error: CommandError | null;
  /** 可重试失败的软终态标记：`true` 表示该 `failed` 记录重投后可续跑；永久失败为 `false`。 */
  retryable: boolean;
  /**
   * 内部字段（不进命令信封 schema，与 `retryable` 同口径）：首条命令落盘时记录的主题 orgId，
   * 供重投 / 回放时与主题 orgId 交叉核对（契约 §九（二）消费侧校验）。旧记录可缺省。
   */
  orgId?: string;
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
  /** 结果引用（契约 §6）；处理器接桥后回填 `lastSequence`。 */
  resultRef?: CommandResultRef;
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
  /** 结果状态桶名（默认 `dsh_command_state`，契约 §2.1）。 */
  stateKvName?: string;
  /** 会话头部桶名（默认 `dsh_session_headers`；结果回填 `lastSequence` 的只读来源）。 */
  headerKvName?: string;
  /** 桶 backing 存储（生产 File；测试可注入 Memory）。 */
  stateStorage?: StorageType;
  /**
   * 部署注入的默认组织 orgId（三段旧主题兼容窗口兜底；测试期单组织豁免口径）。
   * 四段新主题不读此值；三段旧主题缺它时判非法信封 TERM。
   */
  defaultOrgId?: string;
  /** 命令处理器 seam（I11 接桥）。 */
  handler: CommandHandler;
}

/**
 * 幂等处置判定（契约 §5 重复投递由 `commandId` 幂等表兜住；§6 状态机）：
 * - `replay`：既有终态，直接回旧结果，**处理器不被再次调用**；
 * - `attach`：同 `commandId` 在本进程已有在途执行，后到者等待同一在途结果；
 * - `run`：新登记一条在途执行（或接管前一实例留下的中间态记录）。
 */
export type IdempotencyDecision =
  | { kind: 'replay'; record: CommandStateRecord }
  | { kind: 'attach'; wait: Promise<CommandOutcome>; record: CommandStateRecord }
  | { kind: 'run'; record: CommandStateRecord };

/**
 * 幂等接入点（I07 落地）：`dsh_command_state` KV create 语义 + 进程内单飞。
 * 创建失败＝已存在，直接读既有状态返回，**不覆盖**既有终态（契约 §6）。
 */
export interface IdempotencyHook {
  /** 投递前判定：终态回放 / 挂载在途 / 新跑一条；`orgId` 取自命令主题，落盘进既有记录内部字段。 */
  preProcess(envelope: CommandEnvelope, orgId?: string): Promise<IdempotencyDecision>;
  /** accepted → running 迁移（接管既有中间态时刷新）。 */
  markRunning(envelope: CommandEnvelope, record: CommandStateRecord): Promise<void>;
  /** 写入终态记录并 resolve 在途条目；返回落盘记录。 */
  settle(
    envelope: CommandEnvelope,
    outcome: CommandOutcome,
    record: CommandStateRecord,
  ): Promise<CommandStateRecord>;
  /** 在途条目收尾后释放进程内单飞登记。 */
  release(commandId: string): void;
}
