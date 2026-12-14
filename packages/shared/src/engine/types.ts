/**
 * 引擎适配器契约 v0（Phase 0 草案）
 *
 * 设计约束（来自重构定案）：
 * 1. DSH 只作为 headless 引擎（Engine-as-a-Service），平台不依赖其 GUI/桌面端；
 *    **口径澄清（19 批清理项 3）**：此处 headless 指 base 引擎 CLI 的一个运行 profile
 *    （engine-bridge 追加 `--profile headless --json`，见 runner.ts buildArgv），
 *    不是名为「headless 引擎」的独立引擎形态；该 one-shot 通道也不能承载 agent 预设会话
 *    （rc.3 `@deepseek-ai/dsh-headless/lib/index.js:223` 对带预设的会话直接抛错），
 *    预设装载走薄驱动 `agents.create/resume` + `agentPresets.mount`（BL-H09）。
 * 2. 平台侧只认这五类原语：session.open / session.close / stream / tool-call / event；
 * 3. 适配器实现（dsh-bridge / mock / 未来其它引擎）不泄漏引擎私有细节，句柄一律不透明；
 * 4. 所有地址、超时、模型清单来自配置，代码不含任何环境常量。
 */

import type { PrincipalType } from '../events/types.js';

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type SessionId = string;
export type TurnId = string;

export type SessionStatus = 'opening' | 'ready' | 'busy' | 'closing' | 'closed' | 'failed';

/**
 * 会话句柄。engineRef 为引擎侧不透明引用（Pod 名 / 进程号 / 远端 session id），
 * 平台高层不得解析其内部结构，只能原样透传给适配器。
 */
export interface SessionHandle {
  readonly sessionId: SessionId;
  readonly engineRef: string;
  readonly userId: string;
  readonly projectId?: string;
  /**
   * 主体三元组（B29-I04 引入，本步只加类型底座，不改行为）。
   * 语义：三者描述会话的**所有者**，不是本次调用者（调用者身份由事件主体 `Principal`
   * 另行承载，见 `events/types.ts`）；`principalType` 一旦给出，就必须同时带 `principalId`。
   * 后续使用：I05（SessionService 写绑定时按此语义落绑定记录 / 审计）、
   * I08（dsh-bridge.adapter 把三元组透传到桥侧）。
   */
  readonly principalType?: PrincipalType;
  readonly principalId?: string;
  readonly executorId?: string;
  readonly status: SessionStatus;
  /** ISO8601 */
  readonly createdAt: string;
}

/** 原语 1：session.open */
export interface SessionOpenRequest {
  userId: string;
  projectId?: string;
  /**
   * 主体三元组（B29-I04 引入，本步只加类型底座，不改行为）。
   * 语义：三者描述会话的**所有者**，不是本次调用者（调用者身份由事件主体 `Principal`
   * 另行承载，见 `events/types.ts`）；`principalType` 一旦给出，就必须同时带 `principalId`。
   * 后续使用：I05（SessionService 写绑定时按此语义落绑定记录 / 审计）、
   * I08（dsh-bridge.adapter 把三元组透传到桥侧）。
   */
  principalType?: PrincipalType;
  principalId?: string;
  executorId?: string;
  /** 允许外部指定会话 id（幂等重放场景），不指定由引擎生成 */
  sessionId?: SessionId;
  /**
   * 24 批：true=显式续接已知引擎磁盘会话，此时 sessionId 才向桥 open 体透传；
   * 缺省/false=新建，sessionId 仅作平台 sid（NATS/C7/cwd 键），桥自生引擎会话 id。
   */
  resume?: boolean;
  model?: string;
  systemPrompt?: string;
  /** 调度标签：warm-pool / session-pod 等 */
  labels?: Record<string, string>;
  metadata?: JsonObject;
}

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; url: string }
  | { type: 'tool_result'; toolCallId: string; content: string; isError?: boolean };

export interface ChatMessage {
  role: MessageRole;
  content: string | ContentPart[];
  name?: string;
  toolCallId?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: JsonObject;
}

/** 原语 4：tool-call（引擎发起、平台可代为执行） */
export interface ToolCallRequest {
  toolCallId: string;
  name: string;
  arguments: JsonObject;
}

export interface ToolCallResult {
  toolCallId: string;
  name: string;
  ok: boolean;
  content: string;
  durationMs?: number;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export type FinishReason = 'stop' | 'tool_calls' | 'length' | 'error' | 'cancelled';

/** 绑定条目下推桥侧的线格式（契约 §3.3 POST /v1/sessions/{sid}/bind entries[]）。 */
export interface BindPushEntry {
  pluginId: string;
  /** 已签名片段（验签/白名单/时效/主体/nonce 由桥侧复核）。 */
  fragment: SignedFragmentLike;
  /** 派生令牌明文；仅桥侧本轮校验用，不落记录/不进 patch/不进审计。 */
  token: string;
  /** 可选：请求工具子集，参与三级交集校验。 */
  requestedTools?: string[];
}

/** 片段结构透传契约；平台侧 `SignedFragment` 形状与此一致，shared 不反向依赖 mcp 模块。 */
export interface SignedFragmentLike {
  pluginId: string;
  fragment: {
    endpoint: string;
    tokenRef: string;
    allowedTools: string[];
    lazy: boolean;
    timeout: number;
    nonce: string;
    expiresAt: number;
    principal: string;
  };
  signature: string;
}

/** 原语 3：stream —— 一次对话轮次的输入 */
export interface TurnRequest {
  turnId?: TurnId;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  maxTokens?: number;
  temperature?: number;
  /**
   * 当轮合成的会话级 patch YAML（mcp/patch-synth 产物）；有绑定记录时由会话服务合成后透传，
   * 适配器随 turn 请求下传桥。未绑定/合成失败时缺省，桥回退静态 base patch（契约 §4.3）。
   */
  patch?: string;
  /**
   * B40-I12：本轮回复所针对的**入站通知**（由网关打进内部 turn 端点，平台侧只读不改）。
   * 缺省 = 普通对话轮次，平台不注入任何回执提示（system 段与未加本字段时逐字一致）。
   */
  replyContext?: {
    /** 网关为该批入站通知分配的批次号 */
    batchId: string;
    /** 原通知的发送者 MXID —— 结论回执应当发给谁 */
    fromMxid: string;
    /** 该批通知的发出时间（ISO 8601 文本）；缺省时回执段不出现时间短语 */
    sentAt?: string;
  };
}

/** 原语 5：event —— 引擎回流给平台的统一事件流 */
export type EngineEvent =
  | { type: 'session.opened'; sessionId: SessionId; engineRef: string; at: string }
  | {
      type: 'stream.delta';
      sessionId: SessionId;
      turnId: TurnId;
      index: number;
      text: string;
      /** 增量来源：thinking 为模型思考链，text 为最终正文；缺省按 text 处理 */
      kind?: 'text' | 'thinking';
    }
  | { type: 'tool.call'; sessionId: SessionId; turnId: TurnId; call: ToolCallRequest }
  | { type: 'tool.result'; sessionId: SessionId; turnId: TurnId; result: ToolCallResult }
  | {
      type: 'stream.done';
      sessionId: SessionId;
      turnId: TurnId;
      text: string;
      finishReason: FinishReason;
      usage?: TokenUsage;
    }
  | {
      type: 'error';
      sessionId: SessionId;
      turnId?: TurnId;
      code: string;
      message: string;
      retryable: boolean;
    }
  | { type: 'session.closed'; sessionId: SessionId; reason: string };

export interface EngineCapabilities {
  streaming: boolean;
  toolCall: boolean;
  /** 是否支持中途取消（原语 cancel） */
  cancel: boolean;
  /** 是否支持会话恢复（异常退出后按 sessionId 续上） */
  resume: boolean;
  multiTurn: boolean;
}

export interface EngineHealth {
  ok: boolean;
  detail?: string;
  checkedAt: string;
}

/**
 * 引擎适配器接口。
 * 原语 2（session.close）、3（stream）、4（tool-call）在方法层面显式表达；
 * 原语 5（event）以 AsyncIterable<EngineEvent> 形式承载。
 */
export interface EngineAdapter {
  /** 适配器类型标识，用于日志与差距对照（dsh-bridge / mock） */
  readonly kind: string;
  readonly capabilities: EngineCapabilities;

  openSession(request: SessionOpenRequest): Promise<SessionHandle>;

  closeSession(handle: SessionHandle, reason?: string): Promise<void>;

  /**
   * 可选：把平台侧绑定记录下推引擎桥（POST /v1/sessions/{sid}/bind，契约 §3.3）。
   * 不支持绑定推送的适配器（如 mock）可不实现；实现方负责桥侧非 2xx 归因与日志。
   */
  bindSession?(handle: SessionHandle, principal: string, entries: BindPushEntry[]): Promise<void>;

  /**
   * 一次对话轮次；可选 `signal` 由调用方（facade）在客户端断连时 abort，
   * 适配器据此取消 reader / 终止 fetch 流，并按 `CLIENT_ABORTED` 语义收尾。
   */
  streamTurn(handle: SessionHandle, turn: TurnRequest, signal?: AbortSignal): AsyncIterable<EngineEvent>;

  /** 可选：取消进行中的轮次 */
  cancelTurn?(handle: SessionHandle, turnId: TurnId): Promise<void>;

  /** 可选：引擎侧工具代执行（不实现则平台统一在调度器侧执行） */
  executeTool?(handle: SessionHandle, call: ToolCallRequest): Promise<ToolCallResult>;

  /** 可选：探活，供调度器做健康检查 */
  healthCheck?(): Promise<EngineHealth>;
}
