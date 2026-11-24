/**
 * 引擎桥（engine-bridge）内部类型定义。
 * 契约见 docs/phase1-interfaces.md §1；本包不依赖 @dsh/shared，保持引擎 Pod 内零外部运行时依赖。
 */

/** POST /v1/sessions 请求体（字段全部可选）。 */
export interface OpenSessionRequest {
  /** 已知 id 走磁盘续接；缺省由桥生成。 */
  sessionId?: string;
  /** 子进程工作目录；缺省由桥拼 `<workspaceRoot>/<sessionId>`，越出 workspaceRoot 前缀返回 400。 */
  cwd?: string;
  /** 追加到子进程环境变量的键值对（敏感值仍由调度器以 env 注入）。 */
  env?: Record<string, string>;
}

/** POST /v1/sessions/{sid}/turns 请求体。 */
export interface TurnRequest {
  /** 本轮输入文本，必填。 */
  input?: string;
  /** 契约固定为流式；保留字段以便后续扩展。 */
  stream?: boolean;
}

/** 桥下发给客户端的错误事件（NDJSON 一行）。 */
export interface BridgeErrorEvent {
  type: 'error';
  code: string;
  message: string;
  stderr?: string;
}

/** 会话在桥内的登记记录（磁盘持久化由 DSH 自身负责，桥内仅存句柄与活动进程）。 */
export interface SessionRecord {
  /** 暴露给客户端的会话句柄。 */
  sessionId: string;
  /** 子进程工作目录。 */
  cwd: string;
  /** DSH 原生事件里回报的真实会话 id；首轮尚未拿到前为 null。 */
  dshSid: string | null;
  /** 是否为续接会话（打开时即带已知 id，或惰性登记的 turns）。 */
  resumed: boolean;
  /** 会话级追加环境变量。 */
  env: Record<string, string>;
  /** 登记时间（epoch ms）。 */
  createdAt: number;
}

/** MCP 令牌/片段/绑定链配置（全部来自环境变量；缺省 secret 为空时 MCP 链不启用）。 */
export interface BridgeMcpConfig {
  /** 片段 HMAC 密钥；空串表示 MCP 绑定链禁用。 */
  hmacSecret: string;
  endpointWhitelist: string[];
  tokenRefNamespaceWhitelist: string[];
  derivedTokenTtlMs: number;
  /** 平台级工具白名单；含 `*` 表示平台层不收紧。 */
  platformToolAllowlist: string[];
  /** 每轮合成 patch 落盘目录（tmpfs/emptyDir），按会话分子目录。 */
  patchStateDir: string;
}

/** 桥启动配置（全部来自环境变量，见 docs/engine-image-v1.md）。 */
export interface BridgeConfig {
  /** 桥监听端口，默认 8100。 */
  port: number;
  /** DSH patch 覆盖层路径；空串表示不注入 --patch。 */
  patchPath: string | null;
  /** dsh 可执行命令（可含前缀参数），默认 ['dsh']。 */
  dshCommand: string[];
  /** 会话工作区根（Pod 内 emptyDir 挂载点）；真实 cwd = workspaceRoot/<sessionId>。 */
  workspaceRoot: string;
  /** 单个 turn 无任何 stdout 输出的空闲超时（ms），超时杀进程并下发 idle 错误。 */
  idleTimeoutMs: number;
  /** HTTP 请求体上限（字节）。 */
  maxBodyBytes: number;
  /** 关闭会话时等待 turn 子进程退出的超时（ms）；超时后 SIGKILL 并再等一次。缺省 3000。 */
  exitWaitMs?: number;
  /** SIGKILL 后等待子进程退出的超时（ms）。缺省 1000。 */
  killWaitMs?: number;
  /** 内部存档/恢复端点令牌（X-Internal-Token）；缺省空串时 fail-closed 一律 401。 */
  internalToken?: string;
  /** MCP 绑定链配置；缺省 undefined 表示链未启用。 */
  mcp?: BridgeMcpConfig;
}
