/**
 * 引擎桥（engine-bridge）内部类型定义。
 * 契约见 docs/phase1-interfaces.md §1；本包不依赖 @dsh/shared，保持引擎 Pod 内零外部运行时依赖。
 */

/** POST /v1/sessions 请求体（字段全部可选）。 */
export interface OpenSessionRequest {
  /** 已知 id 走磁盘续接；缺省由桥生成。 */
  sessionId?: string;
  /**
   * 24 批 24b：true=显式续接（dshSid=sessionId，headless 走 --session-id）；
   * 缺省/false=sessionId 仅作桥侧会话/事件键，引擎会话新建（dshSid 由引擎 session 事件回填）。
   */
  resume?: boolean;
  /** 子进程工作目录；缺省由桥拼 `<workspaceRoot>/<sessionId>`，越出 workspaceRoot 前缀返回 400。 */
  cwd?: string;
  /** 追加到子进程环境变量的键值对（敏感值仍由调度器以 env 注入）。 */
  env?: Record<string, string>;
  /**
   * 期望装载的 agent 预设 id（薄驱动预设通道，19 批主线一）。
   * 通道休眠（DSH_PRESET_ENABLED 未启用）时该字段被忽略并留一行日志；
   * 通道激活时经 `agents.create/resume` + `setup` 内 `agentPresets.mount` 装载（不走 headless 通道）。
   */
  agentPreset?: string;
  /**
   * 会话归属组织（L07，契约 v2 §九（二））。取值顺序：`X-Org-Id` 请求头 → body `orgId`，头为准；
   * 缺省/空串视为未登记归属。执行类路由据此做组织一致性校验，缺归属走兼容窗口放行。
   */
  orgId?: string;
}

/** 预设装载请求（桥内内部形态）。 */
export interface PresetRequest {
  sessionId: string;
  presetId: string;
  /** true=按已知会话续接（agents.resume）；缺省新建（agents.create）。 */
  resume?: boolean;
  /** 薄驱动工作目录；缺省由驱动自行拼 `<DSH_HOME>/work`。 */
  cwd?: string;
}

/** 预设装载结果五态：mounted / skipped / dormant / unwired / failed。 */
export interface PresetMountOutcome {
  mounted: boolean;
  status: 'mounted' | 'skipped' | 'dormant' | 'unwired' | 'failed';
  sessionId?: string;
  presetId?: string;
  /** 引擎持久化投影 header 里的 agentPreset（装载成功的强证据）；不可得时为 null。 */
  headerAgentPreset?: string | null;
  /** 证据强度：header=投影回读一致；handle=仅工厂句柄建立（投影不可读时的退化证据）。 */
  verifiedBy?: 'header' | 'handle';
  /** 失败/未接线原因（不含凭据）。 */
  detail?: string;
  durationMs?: number;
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
  /** 本会话请求装载的预设 id；未请求时为 null（通道休眠也不清除该记录，仅作留痕）。 */
  agentPreset?: string | null;
  /** 会话归属组织（L07）；未登记为 null。续接既有登记时不覆盖原归属。 */
  orgId?: string | null;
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

/**
 * 桥出站到平台内部归档端点的配置（全部来自环境变量）。
 * 契约见 _probe/workspace-archive/env-contract.md §1；地址与令牌不在代码内写死。
 */
export interface BridgeArchiveConfig {
  /** 总开关；false/0/off 显式关闭，桥回落 NOOP 钩子。 */
  enabled: boolean;
  /** 是否已接线：enabled 且平台地址合法、令牌非空；false 时回落 NOOP。 */
  wired: boolean;
  /** 未接线原因（仅缺项/协议非法的类别，不含令牌明文）；wired=false 时用于启动 warn。 */
  unwiredReason?: string;
  /** platform-core 基址（已去尾斜杠，仅 http/https）；空串表示未接线。 */
  platformUrl: string;
  /** 出站 X-Internal-Token；空串表示未接线。 */
  internalToken: string;
  /** 单次请求超时（ms，AbortController）。 */
  timeoutMs: number;
  /** 单文件字节上限，超限跳过并计数。 */
  maxFileBytes: number;
  /** 单 turn 上传文件数上限，超出截断并计数。 */
  maxFilesPerTurn: number;
  /** 额外忽略的相对路径段/文件名（相对 cwd），叠加固定忽略规则。 */
  excludes: string[];
}

/**
 * 桥出站到平台内部预设读口的配置（B30-I22；全部来自环境变量）。
 * 数据源 `GET {platformUrl}/internal/presets/:presetId`，令牌头 `x-internal-token`（与归档钩子同款）。
 */
export interface BridgePresetSourceConfig {
  /** 是否已接线：平台地址合法且内部令牌非空；false 时不注入 resolver，带预设会话 fail-loud 收尾。 */
  wired: boolean;
  /** 未接线原因（仅缺项/协议非法类别，不含令牌明文）；wired=false 时用于启动 warn。 */
  unwiredReason?: string;
  /** 平台基址（去尾斜杠，仅 http/https）；空串表示未接线。 */
  platformUrl: string;
  /** 出站 X-Internal-Token；空串表示未接线。 */
  internalToken: string;
  /** 单次请求超时（ms，AbortController）。 */
  timeoutMs: number;
}

/** NATS JetStream 事件存储配置（DSH_EVENT_STORE=nats 时生效）。 */
export interface BridgeNatsConfig {
  /** NATS 服务地址，例如 `nats://dsh-nats:4222`。 */
  readonly url: string;
  /** 事件 stream 名称，默认 `DSH_SESSIONS`。 */
  readonly stream: string;
  /** 事件 subject 前缀，实际 subject 为 `<prefix>.<sessionId>.event`。 */
  readonly subjectPrefix: string;
  /** Header/事件索引 KV bucket，默认 `dsh_session_headers`。 */
  readonly headerBucket: string;
  /** 连接、发布、KV 操作超时（ms）。 */
  readonly timeoutMs: number;
  /** JetStream duplicate window（ms）；`Nats-Msg-Id` 只在该窗口内去重。 */
  readonly duplicateWindowMs: number;
  /** 单 session 单次 replay 的事件数上限，超出报错而不是截断。 */
  readonly maxReplayEvents: number;
  /** writer 租约时长（ms）；持有者崩溃后其它 writer 需等待租约过期才能接管。 */
  readonly leaseTtlMs: number;
  /** 本桥进程的 writer 标识；缺省为 `bridge-<hostname>-<pid>`，可用 `DSH_EVENT_WRITER_ID` 覆盖。 */
  readonly writerId: string;
}

/** 事件存储配置；缺省/未配置时保持进程内 memory 行为。 */
export interface BridgeEventStoreConfig {
  readonly kind: 'memory' | 'nats';
  readonly nats?: BridgeNatsConfig;
}

/**
 * 薄驱动预设装载通道配置（19 批主线一；dormant 缺省关）。
 *
 * enabled=false 时通道完全不触碰引擎（仅一行启动日志）；enabled=true 但 runtimeDir/profile 缺失
 * 时为「未接线」，同样只 warn 不阻断请求。装载经子进程薄驱动在引擎进程内完成
 * （`agents.create/resume` + `setup` 内 `agentPresets.mount`），与 `--patch` 通道正交。
 */
export interface BridgePresetConfig {
  /** 总开关（DSH_PRESET_ENABLED）；缺省 false＝休眠。 */
  readonly enabled: boolean;
  /** rc.3 发行闭包根目录（含 lib/profile-boot.js 与 node_modules/@deepseek-ai/*）；空串＝未接线。 */
  readonly runtimeDir: string;
  /** 薄驱动引导的 profile 名（$DSH_HOME/profiles/<name>）；空串＝未接线。 */
  readonly profile: string;
  /** DSH_HOME 覆盖（含 profiles/ 与 sessions/）；空串＝沿用桥进程环境。 */
  readonly home: string;
  /** 薄驱动脚本路径；空串＝用包内 driver/preset-driver.mjs。 */
  readonly driverEntry: string;
  /** 单次装载超时（ms），超时 SIGKILL 子进程并降级为 failed。 */
  readonly timeoutMs: number;
}

/** 桥启动配置（全部来自环境变量，见 docs/engine-image-v1.md）。 */
export interface BridgeConfig {
  /** 桥监听端口，默认 8100。 */
  port: number;
  /** 监听地址；缺省 127.0.0.1，只有显式配置才暴露到非 loopback。 */
  host?: string;
  /**
   * legacy memory 模式下允许无 X-Internal-Token 访问业务路由的显式开关。
   * 仅可与 loopback host 搭配；NATS 模式永远不允许。
   */
  allowInsecureLocal?: boolean;
  /** DSH patch 覆盖层路径；空串表示不注入 --patch。 */
  patchPath: string | null;
  /** 引擎命令 argv：首元素为可执行文件（DSH_BIN），其余为固定前缀参数（DSH_BIN_ARGS）；运行时参数由 runner 追加在后。默认 ['dsh']。 */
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
  /** cancel/DELETE 等待 canonical terminal append 落盘的上限（ms）；超时按 EVENT_STORE_TIMEOUT 处理。缺省 5000。 */
  eventWaitMs?: number;
  /** 内部存档/恢复端点令牌（X-Internal-Token）；缺省空串时 fail-closed 一律 401。 */
  internalToken?: string;
  /** MCP 绑定链配置；缺省 undefined 表示链未启用。 */
  mcp?: BridgeMcpConfig;
  /** 出站平台归档配置；缺省/未接线时桥内回落 NOOP 钩子。 */
  archive?: BridgeArchiveConfig;
  /** 出站平台内部预设读口配置；缺省/未接线时不注入 presetResolver。 */
  presetSource?: BridgePresetSourceConfig;
  /** canonical 事件存储；缺省/undefined 时使用进程内 memory store（legacy 行为）。 */
  eventStore?: BridgeEventStoreConfig;
  /** 薄驱动预设装载通道；缺省/undefined 与 enabled=false 同为休眠。 */
  preset?: BridgePresetConfig;
}
