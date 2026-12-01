import type {
  AgUiEvent,
  AgUiProjectionPolicy,
  AgUiViewer,
  CanonicalEventEnvelope,
  Principal,
} from '@dsh/shared';

export type { C7Config } from '../config/config.loader.js';

export type C7RunStatus = 'idle' | 'running' | 'completed' | 'cancelled' | 'failed' | 'interrupted';

export interface C7PendingInterrupt {
  /** 不可逆 opaque id；绝不输出 approvalId。 */
  interruptId: string;
  reason: string;
  message: string;
  toolCallId?: string;
  expiresAt?: string;
}

export interface C7SubagentState {
  subagentRunId: string;
  name: string;
  status: 'running' | 'completed' | 'failed' | 'suspended';
}

export interface C7ArtifactState {
  artifactId: string;
  ref?: string;
  hash?: string;
  status: 'created' | 'updated';
}

export interface C7Capabilities {
  agui: boolean;
  streaming: boolean;
  toolCalls: boolean;
  thinkingEvents: boolean;
  resume: boolean;
}

/**
 * 对外 snapshot 的 state 只包含用户可见投影，不包含 org/principal/trace/
 * 审计/成本/内部 prompt。字段增删需同步 wire 白名单测试。
 */
export interface C7SessionState {
  activeRunId?: string;
  runStatus: C7RunStatus;
  pendingInterrupts: C7PendingInterrupt[];
  subagents: C7SubagentState[];
  artifacts: C7ArtifactState[];
  capabilities: C7Capabilities;
}

export interface C7Snapshot {
  sessionId: string;
  /** 投影投递游标（单调递增）。0 表示尚无投影事件。 */
  cursor: number;
  /** 最近一个连续 canonical sequence；-1 表示尚无事件。 */
  canonicalSequence: number;
  resyncRequired: boolean;
  state: C7SessionState;
}

export interface C7DeltaPage {
  sessionId: string;
  events: readonly AgUiEvent[];
  /** 下一页的 after cursor（本页最后一条投影事件的 cursor；空页保持请求值）。 */
  cursor: number;
  /** 当前 session 已连续消费到的 canonical sequence（水位，不随分页回退）。 */
  canonicalSequence: number;
  /**
   * 本页已完整覆盖的最后一个 canonical sequence。分页不在同一 canonical
   * 事件的多个 AG-UI frame 中间切分，因此它可以安全地作为 afterSequence
   * 续读水位；与 cursor 续读得到相同的事件集合。
   */
  nextAfterSequence: number;
  hasMore: boolean;
  /** true 时 events 为空，客户端必须改用 snapshot。 */
  resyncRequired: boolean;
}

export type C7StreamItem =
  | { kind: 'event'; cursor: number; event: AgUiEvent }
  | { kind: 'resync'; snapshot: C7Snapshot };

export interface C7ViewerContext {
  orgId: string;
  userId: string;
  principal: Principal;
}

export type C7AuthResult =
  | { allowed: true; viewer: C7ViewerContext }
  | {
      allowed: false;
      status: 401 | 403 | 404;
      code: 'UNAUTHORIZED' | 'SESSION_NOT_FOUND' | 'SESSION_FORBIDDEN' | 'C7_DISABLED';
      message: string;
    };

/** C7 simulator/unit-test seam；生产实现见 nats-source.ts。 */
export interface C7SourceMessage {
  subject: string;
  data: unknown;
  /** NATS JetStream 消息时间，或 C7 接收时间；normalizer 会显式标注 fallback。 */
  receivedAt: string;
}

export type C7SourceHandler = (message: C7SourceMessage) => void;

export interface C7SourceHooks {
  onError(error: Error): void;
  /** JetStream consumer reset/心跳丢失等；调用方需要从 lastSequence 做 catch-up。 */
  onReset(reason: string): void;
}

export interface C7EventSource {
  start(handler: C7SourceHandler, hooks: C7SourceHooks): Promise<void>;
  close(): Promise<void>;
}

export interface C7CatchUpResult {
  readonly messages: readonly C7SourceMessage[];
  /** true 仅当 consumer 已无 pending，且未触发上限/超时/读取错误。 */
  readonly complete: boolean;
  readonly hasMore: boolean;
  /** 脱敏错误码（如 catch-up-timeout），不得包含原始 payload。 */
  readonly error?: string;
}

export interface C7CatchUpSource {
  fetchSession(sessionId: string): Promise<C7CatchUpResult>;
}

export interface C7SourceContext {
  trustedOrgId: string;
  /** NATS subject 前缀，用于从 subject 校验/补全 sessionId。 */
  subjectPrefix: string;
  recordedAtFallback?: string;
}

export interface C7NormalizedEvent {
  event: CanonicalEventEnvelope;
  /**
   * 不再保留原始消息：M1 payload 可能含 secret/prompt/大对象。
   * 仅保留 shared 校验后的 envelope 与稳定 warning code。
   */
  raw?: never;
  warnings: readonly string[];
}

export type C7NormalizeResult =
  | { ok: true; value: C7NormalizedEvent }
  | {
      ok: false;
      reason: string;
      warnings: readonly string[];
      /** 可安全用于毒消息隔离的诊断字段：只允许 sessionId/sequence。 */
      sessionId?: string;
      sequence?: number;
    };

export type C7IngestStatus = 'applied' | 'duplicate' | 'gap' | 'resyncing' | 'conflict' | 'ignored';

export interface C7IngestOutcome {
  status: C7IngestStatus;
  canonicalSequence: number;
  expectedSequence: number;
  receivedSequence?: number;
}

export interface C7SessionStoreOptions {
  maxEventsPerSession: number;
  maxProjectedEventsPerSession: number;
  now?: () => Date;
}

export interface C7ProjectionContext {
  viewer: AgUiViewer;
  policy: AgUiProjectionPolicy;
}

/** 最小响应接口，避免 controller 依赖 express 类型，便于单测。 */
export interface C7SseResponse {
  setHeader(name: string, value: string): unknown;
  flushHeaders?(): void;
  write(chunk: string): unknown;
  end(): unknown;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  readonly writableEnded?: boolean;
}

export interface C7SseFrame {
  id?: number;
  data: string;
}
