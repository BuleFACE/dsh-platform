import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  BridgeConfig,
  BridgeErrorEvent,
  OpenSessionRequest,
  SessionRecord,
} from './types.js';
import type { BridgeArchivist } from './archive/bridge-archivist.js';
import type { HookRestoreResult } from './archive/port.js';
import type { BridgeMcpRuntime } from './mcp/mcp-runtime.js';
import type { SessionBindRecord } from './mcp/bind.js';
import { synthesizePatch } from './mcp/patch-synth.js';
import type { PresetChannel } from './preset.js';
import {
  renderProfilePatch,
  type ProviderRoute,
  type RenderOrgConfig,
  type RenderPreset,
} from './profile-render.js';
import {
  InMemoryEventStore,
  type CanonicalEventInput,
  type CanonicalEventLike,
  type CanonicalEventStore,
} from './events/store.js';
import { RunSupervisor, RunSupervisorError, type RunState } from './run-supervisor.js';
import { PresetSourceError } from './preset-resolver-http.js';
import { VCS_FAILED, VcsError } from '@dsh/shared';
import { checkoutWorkspace, type CheckoutOutcome } from './workspace-checkout.js';
import { checkinWorkspace } from './workspace-checkin.js';
import { compactCanonicalPayload } from './canonical-payload.js';
import {
  SdkHostError,
  type PoolEntry,
  type PoolEntryState,
  type PoolHandle,
  type SdkHost,
  type SdkLaunchSpec,
} from './sdk-host.js';

/** 会话句柄合法字符集：字母数字开头，可含 . _ -。 */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** stderr 收集上限（字节），超出只保留尾部。 */
const STDERR_CAP = 8192;
/** resume 报「会话已在本进程打开 / 打开中」：按成功幂等处理（大小写不敏感）。 */
const ALREADY_OPEN_RESUME_RE = /already (open|opened)/;
/**
 * 敏感/受保护环境变量模式：请求 env 不得覆盖凭据、令牌、路径、运行时注入变量。
 * 命中即拒绝（400 FORBIDDEN_ENV），防止调用方劫持二进制解析路径或窃取/注入凭据。
 */
const SENSITIVE_ENV_RE = /^(DOUBAO_API_KEY|.*_KEY|.*_TOKEN|.*SECRET.*|PATH|HOME|DSH_.+|NODE_.+|LD_.+)$/i;
/** 父进程环境透传白名单：仅复制少数非敏感运行时变量，其余内部注入变量不进子进程。 */
const PARENT_ENV_ALLOWLIST = new Set(['LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'TMP', 'TEMP', 'USER', 'USERNAME', 'PATH']);
/**
 * 需透传给 dsh 子进程的提供方凭据环境变量名（只列键名，不含任何值）。
 * 暖池 manifest 以 secretKeyRef 注入提供方凭据（当前为 DOUBAO_API_KEY）；
 * 不透传则子进程 provider 侧解析为空，必报 MISSING_CREDENTIAL，本地与生产同样跑不通。
 * 桥只转发变量，不读取、不记录、不回显明文；请求侧 env 仍受 SENSITIVE_ENV_RE 拦截。
 */
const PARENT_ENV_PASSTHROUGH_KEYS = new Set(['DOUBAO_API_KEY']);
/** 可选扩展透传名单：进程环境 `DSH_BRIDGE_PASSTHROUGH_ENV` 逗号分隔追加，缺省为空。 */
const PASSTHROUGH_ENV_LIST = 'DSH_BRIDGE_PASSTHROUGH_ENV';
/** 请求 env 键名合法字符集。 */
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** 关闭会话等待子进程退出的默认超时（ms）：超时后 SIGKILL 并再等一次。 */
const DEFAULT_EXIT_WAIT_MS = 3_000;
/** SIGKILL 后等待子进程退出的默认超时（ms）。 */
const DEFAULT_KILL_WAIT_MS = 1_000;
/** purge 目录失败后的退避重试间隔（ms）；首轮立即尝试，随后按表重试 3 次。 */
const PURGE_BACKOFF_MS = [100, 200, 400];
/** 等待 canonical 终态/事件链落库的上限（ms），避免 cancel/DELETE 无限挂起。 */
const DEFAULT_EVENT_WAIT_MS = 5_000;
/** 与 06 §3 的默认敏感级对齐；未列出的 canonical 类型按 internal。 */
const CANONICAL_SENSITIVITY: Readonly<Record<string, string>> = {
  'run.error': 'sensitive',
  'text.delta': 'sensitive',
  'thinking.delta': 'restricted',
  'tool.call.started': 'sensitive',
  'tool.call.finished': 'sensitive',
};

function canonicalSensitivity(type: string, payload: unknown): string {
  const configured = CANONICAL_SENSITIVITY[type];
  if (configured !== undefined) return configured;
  if (
    type === 'run.finished' &&
    typeof payload === 'object' &&
    payload !== null &&
    typeof (payload as { text?: unknown }).text === 'string' &&
    (payload as { text: string }).text !== ''
  ) {
    return 'sensitive';
  }
  return 'internal';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * initialize 握手 provider 解析（B30-I27）：`DSH_ECHO_PROVIDER=1` → `dsh-echo`（回声调试档，
 * 生产默认不开）；否则取 `DSH_SDK_PROVIDER`，缺省 `deepseek-official`。
 */
function resolveSdkProvider(): string {
  if ((process.env.DSH_ECHO_PROVIDER ?? '').trim() === '1') return 'dsh-echo';
  return process.env.DSH_SDK_PROVIDER?.trim() || 'deepseek-official';
}

function readSourceSeq(raw: Record<string, unknown>): number | undefined {
  const value = raw.sourceSeq ?? raw.seq;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function readStepId(raw: Record<string, unknown>): string | undefined {
  if (typeof raw.stepId === 'string' && raw.stepId !== '') return raw.stepId;
  if (typeof raw.step === 'number' && Number.isSafeInteger(raw.step) && raw.step >= 0) {
    return `step-${raw.step}`;
  }
  return undefined;
}

/** L07：归一组织 id——去两端空白；空串/缺省视为未登记归属（返回 undefined）。 */
function normalizeOrgId(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** L07 组织一致性校验结果（见 `EngineRunner.checkOrgAffiliation`）。 */
type OrgCheckOutcome =
  | { status: 'allow'; reason: 'missing-request' }
  | { status: 'allow'; reason: 'missing-record' }
  | { status: 'allow'; reason: 'match' }
  | { status: 'deny'; reason: 'mismatch' };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** 解析 tool_call 原始参数：空输入 `{}`；非法/非往返 JSON 保留为文本（与上游 projector 同口径）。 */
function parseToolArguments(raw: unknown): unknown {
  if (typeof raw !== 'string' || raw === '') return {};
  let seenNonFinite = false;
  try {
    const parsed: unknown = JSON.parse(raw, (_key, value) => {
      if (typeof value === 'number' && !Number.isFinite(value)) seenNonFinite = true;
      return value;
    });
    return seenNonFinite ? raw : parsed;
  } catch {
    return raw;
  }
}

/** 拼接 tool_result 内容里的文本块。 */
function resultText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((block): block is { type: string; text?: string } =>
      block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string')
    .map((block) => block.text as string)
    .join('');
}

/**
 * 把 SDK `session.event` 事件信封投影成 legacy NDJSON 行；映射与上游 headless `projectJsonRun`
 * 逐字对齐（status/thinking/text/tool_call/tool_result），未知事件类型不产生行。
 */
function projectSessionEvent(event: Record<string, unknown>): Record<string, unknown>[] {
  const type = typeof event.type === 'string' ? event.type : '';
  const data = event.data && typeof event.data === 'object' && !Array.isArray(event.data)
    ? (event.data as Record<string, unknown>)
    : {};
  switch (type) {
    case 'turn/start':
      return [{ type: 'status', phase: 'turn_start', turn: data.turn }];
    case 'step/start':
      return [{ type: 'status', phase: 'step_start', turn: data.turn, step: data.step }];
    case 'assistant/message': {
      const message = data.message && typeof data.message === 'object' && !Array.isArray(data.message)
        ? (data.message as Record<string, unknown>)
        : {};
      const content = Array.isArray(message.content) ? message.content : [];
      const rows: Record<string, unknown>[] = [];
      for (const block of content) {
        if (block === null || typeof block !== 'object' || Array.isArray(block)) continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'reasoning') rows.push({ type: 'thinking', text: typeof b.text === 'string' ? b.text : '' });
        else if (b.type === 'text') rows.push({ type: 'text', text: typeof b.text === 'string' ? b.text : '' });
      }
      return rows;
    }
    case 'step/end':
      return [{ type: 'status', phase: 'step_end', turn: data.turn, step: data.step }];
    case 'turn/end':
      return [{ type: 'status', phase: 'turn_end', turn: data.turn, reason: data.reason }];
    case 'tool/call':
      return [
        {
          type: 'tool_call',
          callId: data.callId,
          tool: data.name,
          input: parseToolArguments(data.arguments),
        },
      ];
    case 'tool/result': {
      // 压缩替换的历史结果不重复投影（surfaceOp 非 append 跳过），与上游口径一致。
      if (event.surfaceOp !== 'append') return [];
      const message = data.message && typeof data.message === 'object' && !Array.isArray(data.message)
        ? (data.message as Record<string, unknown>)
        : {};
      return [
        {
          type: 'tool_result',
          callId: message.toolCallId,
          status: message.isError === true ? 'error' : 'completed',
          result: resultText(message.content),
          ...(data.error === undefined ? {} : { error: data.error }),
        },
      ];
    }
    default:
      return [];
  }
}

/** 进程状态变化对应的在途 turn 失败消息（不含崩溃明细）。 */
function sdkStateFailureMessage(to: PoolEntryState): string {
  switch (to) {
    case 'unavailable':
      return '该组合连续崩溃超限，常驻进程已标记不可用';
    case 'stopped':
      return '常驻进程已停止';
    default:
      return '常驻进程崩溃，正在退避重启；本轮失败，下一轮可重试';
  }
}

export interface TurnSink {
  /** 原样写入一行 NDJSON（不含换行符）。 */
  writeLine(line: string): void;
  /** 下发一条桥错误事件后结束流。 */
  endWithError(event: BridgeErrorEvent): void;
  /** 正常结束流。 */
  end(): void;
}

interface ActiveTurn {
  /** legacy one-shot 子进程；SDK 常驻通道 turn 为 null，句柄存 `sdk`。 */
  child: ChildProcessWithoutNullStreams | null;
  /** SDK 常驻通道句柄与引用计数状态；legacy turn 缺省。 */
  sdk?: SdkTurnState;
  timer: NodeJS.Timeout;
  stderr: string;
  /** 终态已下发（正常结束/超时/异常/中止），后续 close/error 事件不再重复下发。 */
  settled: boolean;
  readonly sessionId: string;
  readonly runId: string;
  readonly turnId: string;
  /** HTTP sink；客户端断连后置 null，run 继续执行。 */
  sink: TurnSink | null;
  /** 本 turn canonical 事件的串行链，保证入 store 顺序与 stdout 顺序一致。 */
  eventChain: Promise<void>;
  /** 第一个 canonical 持久化错误；终态时显式上报，不静默吞掉。 */
  eventFailure?: unknown;
  eventFailureLogged: boolean;
  /** 唯一终态：error > cancelled > success；首次声明后不得被后续事件改写。 */
  terminal?: 'success' | 'error' | 'cancelled';
  /** 是否已经排入唯一一个 terminal canonical 事件。 */
  terminalScheduled: boolean;
  /** 异常退出/超时的终态错误；由 run.error 或 HTTP error 行表达。 */
  terminalFailure?: { code: string; message: string; stderr?: string };
  /** final 行只记录完成候选；真正 run.finished 在进程退出时按终态决定。 */
  finalText?: string;
  /** turn/end 原因（SDK 通道从事件流留痕，供 final 行 reason 字段携带）。 */
  finalReason?: unknown;
  cancelRequested: boolean;
  detached: boolean;
  finalized: boolean;
  deltaIndex: number;
  stepOpen: boolean;
}

/** `startTurn` 同步返回的 run/turn 标识，供 HTTP 头与后续 detach/cancel 使用。 */
export interface TurnHandle {
  readonly sessionId: string;
  readonly runId: string;
  readonly turnId: string;
}

/** 目录删除动作（可注入桩便于单测 purge 失败语义）。 */
export type Purger = (cwd: string) => void;

/** SDK 常驻通道单 turn 状态：池句柄与引用归还幂等标记。 */
interface SdkTurnState {
  handle: PoolHandle | null;
  released: boolean;
  /** 该 turn 在常驻进程订阅表中的条目；结束/取消/关闭时据此摘除，避免晚到事件命中已结束会话。 */
  subscriber?: SdkSubscriber;
}

/** 预设渲染输入包：I09 渲染器所需的合成预设 + 组织配置 + 全局 provider 路由表。 */
export interface PresetRenderBundle {
  readonly preset: RenderPreset;
  readonly org: RenderOrgConfig;
  readonly routes: readonly ProviderRoute[];
}

/**
 * 预设 manifest 解析器：按预设 id 取渲染输入；查不到返回 `undefined`（这是"预设不存在"，
 * 与"渲染失败"区分开）。解析器由装配侧（平台合成链路）注入；本桥不查库、不自带注册表。
 * 允许同步或异步返回（HTTP 源为异步）；源侧鉴权/不可用错误以 `PresetSourceError` 抛出，
 * 由装配边界按独立错误码上报，不并入渲染失败。
 */
export type PresetManifestResolver = (
  presetId: string,
) => PresetRenderBundle | undefined | Promise<PresetRenderBundle | undefined>;

/** 注入 SdkHost 时的进程级路由/握手参数（profile 与会话绑定，路由与 provider/model 进程级固定）。 */
export interface SdkHostAttachOptions {
  /** 模型路由标识；进池键 `@<route>` 段。缺省取 `DSH_SDK_MODEL_ROUTE`，再缺省 `default`。 */
  modelRoute?: string;
  /** 按会话解析模型路由（预设渲染产物落盘后由 I09/I10/K02 接入）；缺省回退固定 `modelRoute`。 */
  resolveModelRoute?: (record: SessionRecord) => string;
  /** initialize 握手 provider；缺省取 `DSH_SDK_PROVIDER`，再缺省 `deepseek-official`。 */
  provider?: string;
  /** initialize 握手 model；缺省取 `DSH_SDK_MODEL`，再缺省 `deepseek-v4-flash`。 */
  model?: string;
  /** DSH_HOME 注入常驻进程；缺省取 `config.preset.home` / `DSH_HOME` / 工作区下 `.sdk-home`。 */
  home?: string;
  /**
   * 内置 profile 名（B30-I18）：进池键的 `profile` 段、装配 `--profile`。
   * 缺省取 `config.preset.profile` / `DSH_PRESET_PROFILE` / `headless`。
   * **与预设 id 严格分开**——预设 id 只进池键分组，由 bridge 侧渲染成 patch 经 `--patch` 下传。
   */
  profile?: string;
  /**
   * 预设 manifest 解析器（B30-I18-rework）：带预设的会话先解析 manifest → I09 渲染器产 patch
   * → 落盘后经 `--patch` 下传常驻进程。未注入时带预设会话按 `PRESET_NOT_FOUND` 拒绝，不静默跑无预设。
   */
  presetResolver?: PresetManifestResolver;
  /** 预设 patch 产物落盘目录；缺省取 `DSH_PATCH_DIR` 环境变量，再缺省 `<workspaceRoot>/preset-patches`。测试可注入。 */
  presetPatchDir?: string;
}

/** 常驻进程内一条 JSON-RPC 待决请求。 */
interface SdkPendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** 常驻进程内一个订阅者：桥侧会话 → 活动 turn；通知按 sessionId 归键，互不打扰。 */
interface SdkSubscriber {
  readonly bridge: SdkEntryBridge;
  readonly sessionId: string;
  readonly turn: ActiveTurn;
  finalized: boolean;
}

/** 一个常驻进程的桥接状态：握手缓存、待决请求、会话订阅表。 */
interface SdkEntryBridge {
  readonly entry: PoolEntry;
  /** 握手所覆盖的子进程身份；子进程重启后失效需重新 initialize。 */
  childIdentity: unknown;
  initPromise: Promise<unknown> | null;
  readonly pending: Map<string, SdkPendingRequest>;
  readonly subscribers: Map<string, SdkSubscriber[]>;
}

/** JSON-RPC 错误响应（保留 wire code 与 data）。 */
class SdkRpcError extends Error {
  constructor(readonly code: number | undefined, message: string) {
    super(message);
    this.name = 'SdkRpcError';
  }
}

/**
 * 预设渲染链路错误（B30-I18-rework）：携带桥内错误码，由 runSdkTurn 映射成 turn 错误终态。
 * 三条失败路径（不存在 / 渲染失败 / 落盘失败）都走它，fail-loud 不静默回退无预设。
 */
class PresetBridgeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'PresetBridgeError';
  }
}

export class EngineRunner {
  private readonly config: BridgeConfig;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly active = new Map<string, ActiveTurn[]>();
  /** runId -> turn，覆盖 finalize 等待 canonical 落库的窗口，供 HTTP detach 找回 sink。 */
  private readonly turnsByRun = new Map<string, ActiveTurn>();
  private readonly archivist: BridgeArchivist | null;
  private readonly purger: Purger;
  private readonly exitWaitMs: number;
  private readonly killWaitMs: number;
  private readonly eventWaitMs: number;
  private readonly eventStore: CanonicalEventStore;
  private readonly runs = new RunSupervisor();
  private mcpRuntime: BridgeMcpRuntime | null = null;
  private presetChannel: PresetChannel | null = null;
  /** I13：SDK 常驻进程池；未装配时 turn 走 legacy one-shot 通道（I14 撤出主路径）。 */
  private sdkHost: SdkHost | null = null;
  private sdkOptions: Required<
    Pick<SdkHostAttachOptions, 'modelRoute' | 'provider' | 'model' | 'home' | 'profile'>
  > | null = null;
  private sdkRouteResolver: ((record: SessionRecord) => string) | null = null;
  private presetResolver: PresetManifestResolver | null = null;
  private presetPatchDir: string | null = null;
  private readonly sdkBridges = new Map<string, SdkEntryBridge>();
  /** B31-I07：会话工作区物化任务（open 起步，子进程拉起前 await；lite 模式立即 resolve）。 */
  private readonly checkoutTasks = new Map<string, Promise<CheckoutOutcome>>();
  version = 'unknown';

  constructor(
    config: BridgeConfig,
    archivist?: BridgeArchivist,
    purger?: Purger,
    eventStore?: CanonicalEventStore,
  ) {
    this.config = config;
    this.archivist = archivist ?? null;
    this.purger = purger ?? ((cwd: string) => rmSync(cwd, { recursive: true, force: true }));
    this.exitWaitMs = config.exitWaitMs ?? DEFAULT_EXIT_WAIT_MS;
    this.killWaitMs = config.killWaitMs ?? DEFAULT_KILL_WAIT_MS;
    this.eventWaitMs = config.eventWaitMs ?? DEFAULT_EVENT_WAIT_MS;
    this.eventStore =
      eventStore ??
      new InMemoryEventStore({
        onSubscriberError: (error, event) => {
          console.warn(
            `[bridge] canonical subscriber 异常 ${event.sessionId}/${event.sequence}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        },
      });
  }

  /** 供 HTTP replay 使用；memory/nats 由 main 或构造函数装配。 */
  getEventStore(): CanonicalEventStore {
    return this.eventStore;
  }

  /** 装配 MCP 绑定链运行时（在 runner 构造后调用，端口回指 runner 的会话/忙锁状态）。 */
  attachMcpRuntime(runtime: BridgeMcpRuntime | null): void {
    this.mcpRuntime = runtime;
  }

  /** 绑定链未启用时返回 null。 */
  get mcp(): BridgeMcpRuntime | null {
    return this.mcpRuntime;
  }

  /**
   * 装配预设通道（20 批主线）：turn 分叉判定由该通道给出。
   * 未装配（或通道休眠）时，不带预设的会话行为与既有契约逐字一致。
   */
  attachPresetChannel(channel: PresetChannel | null): void {
    this.presetChannel = channel;
  }

  /**
   * 装配 SDK 常驻进程池（I13）。装配后 turn 经 SdkHost 驱动常驻 base 进程；
   * 未装配时行为与 legacy one-shot 通道逐字一致。池键 `(profile, 模型路由)`，
   * 一个常驻进程服务该组合下的多个桥会话（进程内多会话复用）。
   */
  attachSdkHost(host: SdkHost, options: SdkHostAttachOptions = {}): void {
    this.sdkHost = host;
    const home =
      options.home ??
      this.config.preset?.home ??
      process.env.DSH_HOME ??
      path.join(this.config.workspaceRoot, '.sdk-home');
    this.sdkOptions = {
      modelRoute: options.modelRoute ?? process.env.DSH_SDK_MODEL_ROUTE ?? 'default',
      provider: options.provider ?? resolveSdkProvider(),
      model: options.model ?? process.env.DSH_SDK_MODEL ?? 'deepseek-v4-flash',
      home,
      // 内置 profile 名（`--profile` 槽位）；缺省对齐薄驱动：DSH_PRESET_PROFILE 或 headless。
      profile:
        (options.profile ?? this.config.preset?.profile ?? process.env.DSH_PRESET_PROFILE ?? '').trim() ||
        'headless',
    };
    this.sdkRouteResolver = options.resolveModelRoute ?? null;
    this.presetResolver = options.presetResolver ?? null;
    this.presetPatchDir = (options.presetPatchDir ?? '').trim() || null;
  }

  /** 常驻进程 stdout 行回调（由装配侧经 SdkHost 构造参数接入）；只做 JSON-RPC 帧解析与事件归键。 */
  feedSdkLine(entry: PoolEntry, line: string): void {
    if (this.sdkHost === null) return;
    let bridge = this.sdkBridges.get(entry.id);
    if (bridge === undefined) bridge = this.createSdkBridge(entry);
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      // 非 JSON 帧忽略：与上游 transport 口径一致，坏帧不打断解析。
      return;
    }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
      return;
    }
    const msg = frame as Record<string, unknown>;
    const id = msg.id;
    const method = typeof msg.method === 'string' ? msg.method : undefined;
    const hasId = typeof id === 'string' || typeof id === 'number';
    if (method !== undefined && hasId) {
      // 子进程 → 宿主请求（approval/request、user-question/ask）；最小集不接应答器，留待后续 issue。
      return;
    }
    if (hasId) {
      const pending = bridge.pending.get(String(id));
      if (pending === undefined) return;
      bridge.pending.delete(String(id));
      if (msg.error && typeof msg.error === 'object') {
        const err = msg.error as Record<string, unknown>;
        pending.reject(
          new SdkRpcError(
            typeof err.code === 'number' ? err.code : undefined,
            typeof err.message === 'string' ? err.message : 'JSON-RPC error',
          ),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    if (method !== undefined) {
      const params =
        msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
          ? (msg.params as Record<string, unknown>)
          : {};
      this.routeSdkNotification(bridge, method, params);
    }
  }

  /** 常驻进程状态变化回调：崩溃退避 / 不可用 / 停止时收尾在途订阅者与待决请求。 */
  feedSdkStateChange(entry: PoolEntry, _from: PoolEntryState, to: PoolEntryState): void {
    if (to !== 'restarting' && to !== 'unavailable' && to !== 'stopped') return;
    const bridge = this.sdkBridges.get(entry.id);
    if (bridge === undefined) return;
    const code = to === 'unavailable' ? 'POOL_UNAVAILABLE' : 'ENGINE_LOST';
    for (const subs of [...bridge.subscribers.values()]) {
      for (const sub of subs) this.failSdkSubscriber(sub, code, sdkStateFailureMessage(to));
    }
    bridge.subscribers.clear();
    for (const pending of bridge.pending.values()) {
      pending.reject(new SdkRpcError(undefined, `SDK 常驻进程已退出（${to}）`));
    }
    bridge.pending.clear();
    bridge.initPromise = null;
    bridge.childIdentity = undefined;
  }

  /** 关闭桥：先收尾在途 SDK turn，再优雅关闭进程池。 */
  async shutdownSdkHost(): Promise<void> {
    for (const turns of [...this.active.values()]) {
      for (const turn of turns) {
        if (turn.sdk !== undefined && !turn.finalized) {
          this.failSdkTurn(turn, 'BRIDGE_SHUTDOWN', '桥关闭，在途会话已中止');
        }
      }
    }
    if (this.sdkHost !== null) await this.sdkHost.shutdown();
  }

  getBindRecord(sessionId: string): SessionBindRecord | undefined {
    return this.mcpRuntime?.service.getRecord(sessionId);
  }

  /** 启动期探测 dsh 版本；失败不阻断启动，version 留 'unknown'。 */
  async init(): Promise<void> {
    this.version = await this.detectVersion();
    if (!process.env.DOUBAO_API_KEY) {
      console.warn('[bridge] 警告: 环境变量 DOUBAO_API_KEY 未设置，引擎调用将在 provider 侧报凭据错误');
    }
  }

  private async detectVersion(): Promise<string> {
    return new Promise((resolve) => {
      // dshCommand[0] 为可执行文件，slice(1) 为固定前缀参数；--version 为运行时探测参数，排在前缀之后。
      const file = this.config.dshCommand[0] ?? 'dsh';
      const pre = this.config.dshCommand.slice(1);
      let child: ChildProcess;
      try {
        child = spawn(file, [...pre, '--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        console.warn('[bridge] dsh --version 启动失败:', err instanceof Error ? err.message : String(err));
        resolve('unknown');
        return;
      }
      let out = '';
      let settled = false;
      const done = (value: string) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      child.stdout?.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf-8');
      });
      child.on('error', () => done('unknown'));
      child.on('close', (code) => {
        const version = out.trim().split(/\s+/)[0];
        done(code === 0 && version ? version : 'unknown');
      });
      setTimeout(() => done('unknown'), 5_000).unref();
    });
  }

  openSession(req: OpenSessionRequest): SessionRecord {
    const env = sanitizeRequestEnv(req.env);
    const orgId = normalizeOrgId(req.orgId);

    if (req.sessionId !== undefined && req.sessionId !== '') {
      if (!SESSION_ID_RE.test(req.sessionId)) {
        throw new BridgeHttpError(400, 'INVALID_SESSION_ID', 'sessionId 含非法字符');
      }
      const existing = this.sessions.get(req.sessionId);
      if (existing) {
        // 续接：复用已有目录与登记，不重建、不清空；既有登记的归属组织不被新请求覆盖。
        return existing;
      }
      const cwd = this.resolveCwd(req.cwd, req.sessionId);
      this.beginCheckout(cwd, req.sessionId);
      this.ensureDirs(cwd);
      // 24 批 24b：客户端 sid 恒作桥侧会话/事件键（NATS subject、C7 归键）；仅显式 resume=true
      // 才置 dshSid 走 --session-id 磁盘续接，否则引擎会话新建（dshSid 由引擎 session 事件回填，
      // 见 845 行附近），修复门户 chat-* 新会话被引擎拒收（session does not exist; omit --session-id）。
      const record: SessionRecord = {
        sessionId: req.sessionId,
        cwd,
        dshSid: req.resume === true ? req.sessionId : null,
        resumed: req.resume === true,
        env,
        agentPreset: req.agentPreset ?? null,
        orgId,
        createdAt: Date.now(),
      };
      this.sessions.set(record.sessionId, record);
      return record;
    }

    const sessionId = `session-${randomUUID()}`;
    const cwd = this.resolveCwd(req.cwd, sessionId);
    this.beginCheckout(cwd, sessionId);
    this.ensureDirs(cwd);
    // 不做自动清扫：close 后登记移除但目录保留；新会话 open 不删除其他会话目录，
    // 避免误删回到同一 Pod 的粘滞会话。空间回收靠显式 purge 与 Pod 重建（emptyDir 生命周期）。
    const record: SessionRecord = {
      sessionId,
      cwd,
      dshSid: null,
      resumed: false,
      env,
      agentPreset: req.agentPreset ?? null,
      orgId,
      createdAt: Date.now(),
    };
    this.sessions.set(sessionId, record);
    return record;
  }

  /**
   * L07 组织一致性校验（契约 v2 §九（二））：对照会话登记的归属组织与请求携带的 orgId。
   *
   * 口径（兼容窗口，不 fail-closed 打断现网）：
   * - 请求未带 `X-Org-Id`（`missing-request`）：放行，记告警；
   * - 会话未登记归属（`missing-record`，legacy/惰性登记会话）：放行，记告警；
   * - 归属一致（`match`）：放行；
   * - 归属不符（`mismatch`）：调用方抛 `403 ORG_MISMATCH`，不执行。
   */
  checkOrgAffiliation(sessionId: string, requestOrgId: string | undefined): OrgCheckOutcome {
    if (requestOrgId === undefined) return { status: 'allow', reason: 'missing-request' };
    const record = this.sessions.get(sessionId);
    const recordOrgId = record?.orgId ? record.orgId : undefined;
    if (recordOrgId === undefined) return { status: 'allow', reason: 'missing-record' };
    return recordOrgId === requestOrgId
      ? { status: 'allow', reason: 'match' }
      : { status: 'deny', reason: 'mismatch' };
  }

  getSession(sessionId: string): SessionRecord | undefined {
    return this.sessions.get(sessionId);
  }

  /** 恢复动作（供分配链路经内部端点调用）；未接归档钩子时返回未恢复业务结果。 */
  async restoreSession(sessionId: string, generation?: number): Promise<HookRestoreResult> {
    if (!SESSION_ID_RE.test(sessionId)) {
      throw new BridgeHttpError(400, 'INVALID_SESSION_ID', 'sessionId 含非法字符');
    }
    if (!this.archivist) return { restored: false, message: 'archive hook 未接线' };
    return this.archivist.restore(sessionId, generation);
  }

  /** 桥内归档状态观测（idle | ok | failing）。 */
  getArchiveStatus(sessionId: string): string {
    return this.archivist?.getStatus(sessionId) ?? 'idle';
  }

  /** turn 开始、spawn 子进程之前建立工作区基线快照；失败只记日志，不阻断 turn。 */
  private triggerBeginTurn(record: SessionRecord): void {
    if (!this.archivist) return;
    try {
      this.archivist.beginTurn(record.sessionId, record.cwd);
    } catch (error) {
      console.warn(`[bridge] beginTurn 归档基线异常 ${record.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * turn 自然结束/异常收尾后的异步收尾管线；不阻塞响应，失败只记日志。
   * 顺序（B31-I08，先 git 后 archive）：先跑轮末 checkin 把 `outputs/` 推回真相源；
   * checkin 内部兜底，失败只置 `pending`、不改本轮 outcome；git 收口（成功或失败）后
   * 再走既有 archive 路径，git 失败不阻塞归档与产物上传。
   */
  private triggerAfterTurn(record: SessionRecord, turn?: ActiveTurn): void {
    void this.runAfterTurnPipeline(record, turn);
  }

  private async runAfterTurnPipeline(record: SessionRecord, turn?: ActiveTurn): Promise<void> {
    // 先 git：checkin 失败收敛为 pending 结果，不向上抛；日志/错误串经模块内 redact 脱敏。
    try {
      const checkin = await checkinWorkspace({
        cwd: record.cwd,
        sessionId: record.sessionId,
        turnId: turn?.turnId,
      });
      if (checkin.state === 'pending') {
        console.warn(
          `[bridge] checkin 未推回（pending）session=${record.sessionId} ` +
            `code=${checkin.errorCode ?? 'VCS_FAILED'} ${checkin.message ?? ''}`,
        );
      }
    } catch (error) {
      console.warn(`[bridge] checkin 异常 ${record.sessionId}: ${errorMessage(error)}`);
    }

    // 后 archive：无论 git 是否推回，既有归档基线 / 增量产物上传路径照常执行。
    if (this.archivist !== null) {
      await this.archivist.afterTurn(record.sessionId, record.cwd).catch((error: unknown) => {
        console.warn(`[bridge] afterTurn 归档钩子异常 ${record.sessionId}: ${errorMessage(error)}`);
      });
    }
  }

  /**
   * 关闭会话：终止活动 turn 进程、等待其退出并移除登记。
   * 默认保留会话目录（保证多轮 / 续接复用）；仅 purge=true 时删除该会话目录。
   * Windows 下子进程以会话目录为 cwd，未退出前持有目录句柄会导致 rmSync EBUSY，
   * 因此先等进程退出再清理；purge 失败退避重试后仍失败时上抛 500 PURGE_FAILED，不假成功。
   */
  async closeSession(sessionId: string, purge = false): Promise<void> {
    const record = this.sessions.get(sessionId);
    const turns = this.active.get(sessionId) ?? [];
    for (const turn of turns) {
      turn.settled = true;
      this.terminateTurn(turn);
    }
    // 等待子进程退出释放目录句柄；超时再 SIGKILL 等一次。SDK 通道无独立子进程句柄，跳过等待。
    for (const turn of turns) {
      if (turn.child === null) continue;
      await this.waitTurnExit(turn.child, this.exitWaitMs);
      if (!turn.child.killed) {
        turn.child.kill('SIGKILL');
        await this.waitTurnExit(turn.child, this.killWaitMs);
      }
    }
    // DELETE close 是显式会话终止：收尾 supervisor 与 canonical 终态，
    // 避免被关闭的 run 永久停在 running；这不经过 cancelling 状态。
    for (const turn of turns) {
      // close/purge 场景不再触发 afterTurn，避免归档与目录清理并发读取。
      this.finalizeTurn(sessionId, turn, 'cancelled', undefined, false);
    }
    const settled = await Promise.all(turns.map((turn) => this.waitForCanonical(turn)));
    for (const turn of turns) this.turnsByRun.delete(turn.runId);
    this.active.delete(sessionId);
    this.sessions.delete(sessionId);
    this.cleanupBind(sessionId);

    if (purge && record) {
      await this.purgeDirectory(record.cwd);
    }
    if (settled.some((value) => !value)) {
      throw new BridgeHttpError(
        504,
        'EVENT_STORE_TIMEOUT',
        `关闭会话 ${sessionId} 时等待 canonical 事件落库超时（${this.eventWaitMs}ms）`,
      );
    }
  }

  /** 等待子进程退出（exit/close/error），超时照常放行交后续 SIGKILL 兜底。 */
  private waitTurnExit(child: ChildProcess, timeoutMs: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref();
      child.once('exit', finish);
      child.once('close', finish);
      child.once('error', finish);
    });
  }

  /** purge 会话目录：立即尝试一次，失败按退避表重试；仍失败上抛 PURGE_FAILED。 */
  private async purgeDirectory(cwd: string): Promise<void> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= PURGE_BACKOFF_MS.length; attempt += 1) {
      try {
        this.purger(cwd);
        // 兜底校验：个别平台/文件系统删除静默不生效（未抛错但目录仍在），按失败计入重试。
        if (!existsSync(cwd)) return;
        throw new Error('删除后目录仍存在');
      } catch (err) {
        lastErr = err;
        console.warn(`[bridge] purge 会话目录失败(第 ${attempt + 1} 次) ${cwd}: ${err instanceof Error ? err.message : String(err)}`);
        if (attempt < PURGE_BACKOFF_MS.length) {
          const delay = PURGE_BACKOFF_MS[attempt];
          if (delay !== undefined) await sleep(delay);
        }
      }
    }
    throw new BridgeHttpError(
      500,
      'PURGE_FAILED',
      `会话目录清理失败: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
    );
  }

  /** cwd 必须位于 workspaceRoot 前缀内；拒绝 `..`、绝对路径越界（/etc、/root/.dsh 等）。 */
  private resolveCwd(requested: string | undefined, sid: string): string {
    const root = path.resolve(this.config.workspaceRoot);
    const base = requested?.trim() ? path.resolve(requested.trim()) : path.join(root, sid);
    const rel = path.relative(root, base);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new BridgeHttpError(400, 'INVALID_CWD', `cwd 越出工作区根: ${requested ?? ''}`);
    }
    return base;
  }

  /** 会话目录内建 work/ out/ in/ 三子目录（幂等）。 */
  private ensureDirs(cwd: string): void {
    for (const sub of ['work', 'out', 'in']) {
      mkdirSync(path.join(cwd, sub), { recursive: true });
    }
  }

  /** B31-I07：起步工作区物化任务（Gitea checkout 到仓根）；不阻塞 open 注册。 */
  private beginCheckout(cwd: string, sessionId: string): void {
    this.checkoutTasks.set(sessionId, checkoutWorkspace({ cwd }));
  }

  /** 子进程拉起前等待物化完成；未起步直接放行；失败按 I05 闭集码上抛。 */
  private async awaitCheckout(sessionId: string): Promise<void> {
    const task = this.checkoutTasks.get(sessionId);
    if (task === undefined) return;
    await task;
  }

  /** 物化失败错误码：复用 I05 闭集；非 VcsError 兜底 VCS_FAILED，本条不另造码表。 */
  private checkoutFailureCode(err: unknown): string {
    return err instanceof VcsError ? err.code : VCS_FAILED;
  }

  /** 是否存在尚未收尾的活动 turn（BLK-9：同 session 在途并发拦截）。 */
  hasActiveTurn(sessionId: string): boolean {
    return (this.active.get(sessionId) ?? []).some((t) => !t.settled && !t.finalized);
  }

  /**
   * HTTP 响应断连：只分离 sink，run 继续执行；绝不 cancel/kill。
   * 返回 detach 后的 run 状态；未知 runId 返回 undefined（断连回调不应抛错）。
   */
  detachHttp(runId: string): RunState | undefined {
    const turn = this.findTurnByRunId(runId);
    if (turn !== undefined) {
      turn.detached = true;
      turn.sink = null;
    }
    try {
      return this.runs.detachHttp(runId).state;
    } catch (error) {
      if (error instanceof RunSupervisorError && error.code === 'RUN_NOT_FOUND') return undefined;
      throw error;
    }
  }

  /** 按 runId 查询 supervisor 状态（终态可查，供诊断/测试）。 */
  getRunState(runId: string): RunState {
    return this.runs.getState(runId);
  }

  /** 当前 session 的 run 状态；没有活动 run 时返回 null。 */
  getActiveRun(sessionId: string): { runId: string; turnId: string; state: RunState } | null {
    const turn = this.activeTurnForSession(sessionId);
    if (turn === undefined) return null;
    return {
      runId: turn.runId,
      turnId: turn.turnId,
      state: this.runs.getState(turn.runId),
    };
  }

  /** 显式取消：只有这里会进入 cancelling 并终止引擎子进程。 */
  async cancelSession(sessionId: string): Promise<{ runId: string; turnId: string; state: RunState }> {
    const record = this.sessions.get(sessionId);
    if (!record) {
      throw new BridgeHttpError(404, 'SESSION_NOT_FOUND', `桥会话不存在: ${sessionId}`);
    }
    const turn = this.activeTurnForSession(sessionId);
    if (turn === undefined) {
      throw new BridgeHttpError(409, 'NO_ACTIVE_RUN', `会话 ${sessionId} 没有在途 run`);
    }

    // 已先出现 error 终态时，cancel 只能终止进程，不得再写 cancelled 终态。
    if (turn.terminal !== undefined) {
      await this.stopTurn(turn);
      if (!turn.finalized) {
        this.finalizeTurn(
          sessionId,
          turn,
          turn.terminal === 'error' ? 'failed' : 'cancelled',
        );
      }
      if (!(await this.waitForCanonical(turn))) {
        throw new BridgeHttpError(
          504,
          'EVENT_STORE_TIMEOUT',
          `取消会话 ${sessionId} 时等待 canonical 事件落库超时（${this.eventWaitMs}ms）`,
        );
      }
      return {
        runId: turn.runId,
        turnId: turn.turnId,
        state: this.runs.getState(turn.runId),
      };
    }

    if (!turn.cancelRequested) {
      turn.cancelRequested = true;
      // 先占用终态，防止进程退出窗口里的 stdout error 行再写第二个终态。
      turn.terminal = 'cancelled';
      const snapshot = this.runs.cancel(turn.runId);
      this.enqueueCanonical(turn, 'run.cancel.requested', { reason: 'explicit' });
      await this.stopTurn(turn);
      if (!turn.finalized) {
        this.finalizeTurn(sessionId, turn, 'cancelled');
      }
      if (!(await this.waitForCanonical(turn))) {
        throw new BridgeHttpError(
          504,
          'EVENT_STORE_TIMEOUT',
          `取消会话 ${sessionId} 时等待 canonical 事件落库超时（${this.eventWaitMs}ms）`,
        );
      }
      return { runId: turn.runId, turnId: turn.turnId, state: snapshot.state };
    }

    return {
      runId: turn.runId,
      turnId: turn.turnId,
      state: this.runs.getState(turn.runId),
    };
  }

  /** SIGTERM -> 有界等待退出 -> SIGKILL -> 再等一次；cancel/DELETE 共用。SDK 通道无独立子进程句柄。 */
  private async stopTurn(turn: ActiveTurn): Promise<void> {
    this.terminateTurn(turn);
    if (turn.child === null) return;
    await this.waitTurnExit(turn.child, this.exitWaitMs);
    if (turn.child.exitCode === null && turn.child.signalCode === null) {
      turn.child.kill('SIGKILL');
      await this.waitTurnExit(turn.child, this.killWaitMs);
    }
  }

  /**
   * 按 session + cursor 回放 canonical 事件。
   * 未登记但持久化了事件的 session 仍可回放（桥重启后续接）；完全没有记录时 404。
   */
  async replayEvents(sessionId: string, afterSequence = -1): Promise<readonly CanonicalEventLike[]> {
    if (!SESSION_ID_RE.test(sessionId)) {
      throw new BridgeHttpError(400, 'INVALID_SESSION_ID', 'sessionId 含非法字符');
    }
    const events = await this.eventStore.replay(sessionId, afterSequence);
    if (events.length === 0 && !this.sessions.has(sessionId)) {
      const latest = await this.eventStore.latestSequence(sessionId);
      if (latest < 0) {
        throw new BridgeHttpError(404, 'SESSION_NOT_FOUND', `会话不存在或没有事件: ${sessionId}`);
      }
    }
    return events;
  }

  /**
   * 强制中止该会话全部活动 turn。仅内部/关闭路径使用；HTTP 断连只 detach，不得调用。
   * 这里同步收尾 supervisor 与 canonical 终态，避免遗留永远 running 的 run。
   */
  abortSession(sessionId: string): void {
    const turns = this.active.get(sessionId) ?? [];
    for (const turn of turns) {
      turn.settled = true;
      this.killTurn(turn, 'CLIENT_ABORTED');
      this.finalizeTurn(sessionId, turn, 'cancelled', undefined, false);
    }
    this.active.delete(sessionId);
  }

  private buildArgv(record: SessionRecord): string[] {
    const argv: string[] = [];
    // §7.2：每 turn spawn 前按当轮绑定状态合成会话级 patch；绑定记录缺失/为空时回退静态 base patch。
    const sessionPatch = this.resolveSessionPatch(record);
    if (sessionPatch) {
      argv.push('--patch', sessionPatch);
    } else if (this.config.patchPath && existsSync(this.config.patchPath)) {
      argv.push('--patch', this.config.patchPath);
    } else if (this.config.patchPath) {
      console.warn(`[bridge] patch 文件不存在: ${this.config.patchPath}，按默认 profile 启动`);
    }
    argv.push('--profile', 'headless', '--json');
    if (record.dshSid) {
      argv.push('--session-id', record.dshSid);
    }
    argv.push('-');
    return argv;
  }

  /**
   * 按当轮绑定记录合成会话级 patch 并落盘（0600）；返回 patch 文件路径。
   * 未绑定 / 绑定链未启用 → null（回退静态 base patch）。
   */
  private resolveSessionPatch(record: SessionRecord): string | null {
    const runtime = this.mcpRuntime;
    if (!runtime || !this.config.mcp) return null;
    const bound = runtime.service.getRecord(record.sessionId);
    if (!bound || bound.plugins.length === 0) return null;

    let basePatch: string | null = null;
    if (this.config.patchPath && existsSync(this.config.patchPath)) {
      basePatch = readFileSync(this.config.patchPath, 'utf8');
    }
    const { yaml } = synthesizePatch(bound, basePatch);
    const dir = path.join(this.config.mcp.patchStateDir, record.sessionId);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'patch.yml');
    writeFileSync(file, yaml, { mode: 0o600 });
    return file;
  }

  /**
   * 把预设单向渲染成 patch 文件（B30-I18-rework；预设 → profile patch，宿主只传 `--patch`）。
   * 复用 I09 纯函数渲染器 `renderProfilePatch`，不另写一套渲染器。三条失败路径 fail-loud：
   * - 解析器未注入 / 查不到 manifest → `PRESET_NOT_FOUND`；
   * - 渲染器抛错（缺名 / 缺模型 / 模型不在路由 / 路由歧义）→ `PRESET_RENDER_FAILED`；
   * - 目录不可建 / 文件不可写 → `PRESET_PATCH_WRITE_FAILED`。
   * 任一失败都不静默按"无预设"继续起进程。
   */
  private async resolvePresetPatch(preset: string, modelRoute: string): Promise<string> {
    const resolver = this.presetResolver;
    if (resolver === null) {
      throw new PresetBridgeError('PRESET_NOT_FOUND', `预设 manifest 解析器未装配，无法装载预设: ${preset}`);
    }
    const bundle = await resolver(preset);
    if (bundle === undefined) {
      throw new PresetBridgeError('PRESET_NOT_FOUND', `预设不存在: ${preset}`);
    }
    let rendered;
    try {
      rendered = renderProfilePatch(bundle.preset, bundle.org, bundle.routes);
    } catch (err) {
      throw new PresetBridgeError('PRESET_RENDER_FAILED', `预设渲染失败: ${errorMessage(err)}`);
    }
    try {
      return this.writePresetPatch(preset, modelRoute, rendered.patchYamlText);
    } catch (err) {
      throw new PresetBridgeError('PRESET_PATCH_WRITE_FAILED', `预设 patch 落盘失败: ${errorMessage(err)}`);
    }
  }

  /**
   * 渲染产物落盘（0600，覆盖写、不追加）。目录优先级：装配注入 `presetPatchDir` > 环境变量
   * `DSH_PATCH_DIR` > `<workspaceRoot>/preset-patches`（workspaceRoot 是 Pod 内 emptyDir，启动期已校验可写）。
   * 文件名按（预设 × 路由）归一，同一组合重渲染覆盖同一文件；不同路由互不串写。
   */
  private writePresetPatch(preset: string, modelRoute: string, yaml: string): string {
    const envDir = (process.env.DSH_PATCH_DIR ?? '').trim();
    const dir = this.presetPatchDir ?? (envDir !== '' ? envDir : path.join(this.config.workspaceRoot, 'preset-patches'));
    mkdirSync(dir, { recursive: true });
    const safePreset = preset.replace(/[^A-Za-z0-9._-]+/g, '-');
    const safeRoute = modelRoute.replace(/[^A-Za-z0-9._-]+/g, '-');
    const file = path.join(dir, `preset-${safePreset}-${safeRoute}.yml`);
    writeFileSync(file, yaml, { mode: 0o600 });
    return file;
  }

  /** 关闭会话时清理绑定记录与会话级 patch 目录。 */
  private cleanupBind(sessionId: string): void {
    if (!this.mcpRuntime) return;
    this.mcpRuntime.service.clear(sessionId);
    if (this.config.mcp) {
      const dir = path.join(this.config.mcp.patchStateDir, sessionId);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- I13：SDK 常驻进程通道 ----

  private createSdkBridge(entry: PoolEntry): SdkEntryBridge {
    const bridge: SdkEntryBridge = {
      entry,
      childIdentity: undefined,
      initPromise: null,
      pending: new Map(),
      subscribers: new Map(),
    };
    this.sdkBridges.set(entry.id, bridge);
    return bridge;
  }

  private bridgeForEntry(entry: PoolEntry): SdkEntryBridge {
    return this.sdkBridges.get(entry.id) ?? this.createSdkBridge(entry);
  }

  private async ensureSdkInitialized(
    bridge: SdkEntryBridge,
    entry: PoolEntry,
    record: SessionRecord,
  ): Promise<void> {
    const child = entry.child();
    if (bridge.initPromise !== null && bridge.childIdentity === child) {
      await bridge.initPromise;
      return;
    }
    bridge.childIdentity = child;
    const opts = this.sdkOptions;
    if (opts === null) throw new SdkRpcError(undefined, 'SDK 通道未装配路由参数');
    bridge.initPromise = this.sdkRpcRequest(bridge, 'initialize', {
      cwd: record.cwd,
      provider: opts.provider,
      model: opts.model,
    });
    try {
      await bridge.initPromise;
    } catch (err) {
      bridge.initPromise = null;
      throw err;
    }
  }

  /**
   * B30-I27 续聊先 resume：常驻进程被空闲回收、或桥重启后新起的进程，必须先 `session/resume`
   * 挂回已持久化会话；仅当错误 message 含 `not found`（会话本就不存在）才回落新建路径，
   * 由随后的 `session/query` 创建。会话已在本常驻进程打开 / 打开中（真机闭包回
   * `SDK session is already open or opening: <sid>`）按**成功幂等**处理，不阻断本轮 query。
   * 绝不对已存在会话直接 `session/query`——真机实测已存在会话直 query 回
   * `session "…" already exists`。
   */
  private async resumeSdkSession(bridge: SdkEntryBridge, sessionId: string): Promise<void> {
    try {
      await this.sdkRpcRequest(bridge, 'session/resume', { sessionId });
    } catch (err) {
      const message = errorMessage(err).toLowerCase();
      // 会话本就不存在 → 回落新建路径，由随后的 session/query 创建。
      if (message.includes('not found')) return;
      // 会话已在本进程打开 / 打开中 → 幂等成功，不影响本轮 query。
      if (ALREADY_OPEN_RESUME_RE.test(message)) return;
      throw err;
    }
  }

  private sdkRpcRequest(bridge: SdkEntryBridge, method: string, params: object): Promise<unknown> {
    const child = bridge.entry.child();
    if (child === null) {
      return Promise.reject(new SdkRpcError(undefined, 'SDK 常驻进程子进程句柄不可用'));
    }
    const id = `req_${randomUUID()}`;
    return new Promise((resolve, reject) => {
      bridge.pending.set(id, { resolve, reject });
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (err) {
        bridge.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private routeSdkNotification(
    bridge: SdkEntryBridge,
    method: string,
    params: Record<string, unknown>,
  ): void {
    switch (method) {
      case 'session.event': {
        const sessionId = asString(params.sessionId);
        const event = params.event;
        if (sessionId === null || !event || typeof event !== 'object') return;
        const rows = projectSessionEvent(event as Record<string, unknown>);
        const subs = bridge.subscribers.get(sessionId);
        if (subs === undefined) return; // 未订阅会话的事件不打扰任何在途 turn
        for (const sub of subs) {
          for (const row of rows) this.emitSdkRow(sub, row);
        }
        return;
      }
      case 'session.status': {
        const sessionId = asString(params.sessionId);
        if (sessionId === null || params.status !== 'idle') return;
        const subs = bridge.subscribers.get(sessionId);
        if (subs === undefined) return;
        for (const sub of [...subs]) this.completeSdkSubscriber(sub);
        return;
      }
      case 'session.query.completed': {
        const sessionId = asString(params.sessionId);
        if (sessionId === null) return;
        const subs = bridge.subscribers.get(sessionId);
        if (subs === undefined) return;
        const terminal: { text?: string; reason?: unknown } = {
          ...(typeof params.finalResponse === 'string' ? { text: params.finalResponse } : {}),
          reason: typeof params.finishReason === 'string' ? params.finishReason : null,
        };
        for (const sub of [...subs]) this.completeSdkSubscriber(sub, terminal);
        return;
      }
      case 'subagent.started': {
        const parentSessionId = asString(params.parentSessionId);
        if (parentSessionId === null) return;
        const row: Record<string, unknown> = {
          type: 'subagent_started',
          parentSessionId,
          childSessionId: asString(params.childSessionId) ?? '',
        };
        const subs = bridge.subscribers.get(parentSessionId);
        for (const sub of subs ?? []) this.emitSdkRow(sub, row);
        return;
      }
      case 'subagent.finished': {
        const parentSessionId = asString(params.parentSessionId);
        if (parentSessionId === null) return;
        const row: Record<string, unknown> = {
          type: 'subagent_finished',
          provider: typeof params.provider === 'string' ? params.provider : '',
          agentId: typeof params.agentId === 'string' ? params.agentId : '',
          parentSessionId,
          childSessionId: asString(params.childSessionId) ?? '',
          status: typeof params.status === 'string' ? params.status : 'unknown',
          stopReason: params.stopReason,
          ...(params.lastAssistantMessage === undefined
            ? {}
            : { lastAssistantMessage: params.lastAssistantMessage }),
        };
        const subs = bridge.subscribers.get(parentSessionId);
        for (const sub of subs ?? []) this.emitSdkRow(sub, row);
        return;
      }
      default:
        return;
    }
  }

  private emitSdkRow(sub: SdkSubscriber, row: Record<string, unknown>): void {
    const turn = sub.turn;
    const record = this.sessions.get(sub.sessionId);
    const line = JSON.stringify(row);
    if (record !== undefined) this.captureSessionId(record, line);
    this.captureCanonical(turn, line);
    if (row.type === 'status' && row.phase === 'turn_end') {
      turn.finalReason = row.reason;
    }
    // legacy 终态 final.text 取最后一条 assistant 消息的文本（对齐上游 finalResponse 口径）。
    if (row.type === 'text' && typeof row.text === 'string') {
      turn.finalText = row.text;
    }
    turn.sink?.writeLine(line);
  }

  private removeSubscriber(sub: SdkSubscriber): void {
    const list = sub.bridge.subscribers.get(sub.sessionId);
    if (list === undefined) return;
    const next = list.filter((item) => item !== sub);
    if (next.length === 0) sub.bridge.subscribers.delete(sub.sessionId);
    else sub.bridge.subscribers.set(sub.sessionId, next);
  }

  private completeSdkSubscriber(
    sub: SdkSubscriber,
    terminal?: { text?: string; reason?: unknown },
  ): void {
    const turn = sub.turn;
    if (sub.finalized || turn.finalized) return;
    sub.finalized = true;
    this.removeSubscriber(sub);
    if (terminal?.text !== undefined) turn.finalText = terminal.text;
    if (terminal?.reason !== undefined) turn.finalReason = terminal.reason;
    // 与 legacy 同构：final 行先于流结束写出，携带会话身份、turn 原因与无损正文。
    this.emitSdkRow(sub, {
      type: 'final',
      sessionId: sub.sessionId,
      reason: turn.finalReason ?? null,
      text: turn.finalText ?? '',
    });
    this.releaseSdkHandle(turn);
    this.finalizeTurn(sub.sessionId, turn, 'finished');
  }

  private failSdkSubscriber(sub: SdkSubscriber, code: string, message: string): void {
    const turn = sub.turn;
    if (sub.finalized || turn.finalized) return;
    sub.finalized = true;
    this.removeSubscriber(sub);
    this.failSdkTurn(turn, code, message);
  }

  private failSdkTurn(turn: ActiveTurn, code: string, message: string): void {
    if (turn.finalized) return;
    this.releaseSdkHandle(turn);
    this.finalizeTurn(turn.sessionId, turn, 'failed', { code, message });
  }

  private releaseSdkHandle(turn: ActiveTurn): void {
    const sdk = turn.sdk;
    if (sdk === undefined || sdk.released) return;
    sdk.released = true;
    sdk.handle?.release();
    sdk.handle = null;
    if (sdk.subscriber !== undefined) this.removeSubscriber(sdk.subscriber);
  }

  private startSdkTurn(
    record: SessionRecord,
    input: string,
    sink: TurnSink,
    runId: string,
    turnId: string,
  ): TurnHandle {
    this.runs.start(runId);
    const turn: ActiveTurn = {
      child: null,
      sdk: { handle: null, released: false },
      timer: setTimeout(() => undefined, 0),
      stderr: '',
      settled: false,
      sessionId: record.sessionId,
      runId,
      turnId,
      sink,
      eventChain: Promise.resolve(),
      eventFailureLogged: false,
      terminalScheduled: false,
      cancelRequested: false,
      detached: false,
      finalized: false,
      deltaIndex: 0,
      stepOpen: false,
    };
    turn.timer = this.armIdleTimer(turn);
    const turns = this.active.get(record.sessionId) ?? [];
    turns.push(turn);
    this.active.set(record.sessionId, turns);
    this.turnsByRun.set(runId, turn);
    this.enqueueCanonical(turn, 'run.started', { resumed: record.resumed, cwd: record.cwd });
    this.enqueueCanonical(turn, 'user.message', { text: input, turnId });
    void this.runSdkTurn(record, input, turn).catch((err: unknown) => {
      console.error(`[bridge] SDK turn 异常 ${record.sessionId}/${runId}: ${errorMessage(err)}`);
      this.failSdkTurn(turn, 'RUN_ERROR', errorMessage(err));
    });
    return { sessionId: record.sessionId, runId, turnId };
  }

  private async runSdkTurn(record: SessionRecord, input: string, turn: ActiveTurn): Promise<void> {
    // B31-I07：子进程拉起前等待工作区物化完成；失败不常驻进程、不进 turn。
    try {
      await this.awaitCheckout(record.sessionId);
    } catch (err) {
      this.failSdkTurn(turn, this.checkoutFailureCode(err), errorMessage(err));
      return;
    }
    const host = this.sdkHost;
    const opts = this.sdkOptions;
    if (host === null || opts === null) {
      this.failSdkTurn(turn, 'RUN_ERROR', 'SDK 通道未装配');
      return;
    }
    const modelRoute = this.sdkRouteResolver?.(record) ?? opts.modelRoute;
    // B30-I18-rework：`--profile` 只放内置 profile 名（进程级固定）。闭包 CLI 没有 `--preset`
    // 开关——预设由桥侧单向渲染成 patch 文件，经 `--patch <产物>` 下传；预设 id 只进池键分组。
    const preset = (record.agentPreset ?? '').trim();
    let patches: string[] = [];
    if (preset !== '') {
      let patchFile: string;
      try {
        patchFile = await this.resolvePresetPatch(preset, modelRoute);
      } catch (err) {
        const code =
          err instanceof PresetBridgeError || err instanceof PresetSourceError ? err.code : 'PRESET_RENDER_FAILED';
        console.error(`[bridge] 预设装载失败 ${record.sessionId}/${preset}: ${errorMessage(err)}`);
        this.failSdkTurn(turn, code, errorMessage(err));
        return;
      }
      patches = [patchFile];
    }
    const spec: SdkLaunchSpec = {
      key: {
        profile: opts.profile,
        modelRoute,
        // 预设进池键：一个常驻进程只挂一个预设，不同预设不能共用进程。
        ...(preset === '' ? {} : { preset }),
      },
      patches,
      home: opts.home,
      cwd: record.cwd,
      env: childEnvRecord(record, opts.home),
    };

    let handle: PoolHandle;
    try {
      handle = await host.acquire(spec);
    } catch (err) {
      const mapped =
        err instanceof SdkHostError
          ? { code: err.code, message: err.message }
          : { code: 'SPAWN_FAILED', message: errorMessage(err) };
      this.failSdkTurn(turn, mapped.code, mapped.message);
      return;
    }
    if (turn.sdk === undefined) {
      handle.release();
      return;
    }
    turn.sdk.handle = handle;
    const entry = handle.entry;
    const bridge = this.bridgeForEntry(entry);

    try {
      await this.ensureSdkInitialized(bridge, entry, record);
    } catch (err) {
      this.failSdkTurn(turn, 'INITIALIZE_FAILED', errorMessage(err));
      return;
    }

    try {
      await this.resumeSdkSession(bridge, record.sessionId);
    } catch (err) {
      this.failSdkTurn(turn, 'RESUME_FAILED', errorMessage(err));
      return;
    }

    const subscriber: SdkSubscriber = {
      bridge,
      sessionId: record.sessionId,
      turn,
      finalized: false,
    };
    const list = bridge.subscribers.get(record.sessionId) ?? [];
    list.push(subscriber);
    bridge.subscribers.set(record.sessionId, list);
    turn.sdk!.subscriber = subscriber;

    // 与 legacy 投影同构：会话首行先于事件流写出。
    this.emitSdkRow(subscriber, {
      type: 'session',
      sessionId: record.sessionId,
      cwd: record.cwd,
    });

    try {
      await this.sdkRpcRequest(bridge, 'session/query', {
        sessionId: record.sessionId,
        contentBlocks: [{ type: 'text', text: input }],
      });
    } catch (err) {
      this.removeSubscriber(subscriber);
      this.failSdkTurn(turn, 'QUERY_FAILED', errorMessage(err));
    }
  }

  /**
   * 启动一个 turn：起 base 引擎的 headless profile 进程（`--profile headless --json`，见 buildArgv），
   * stdin 送 input，stdout 逐行原样转发 NDJSON。
   *
   * 口径澄清（19 批清理项 4）：这里的 headless 是 **base 引擎 CLI 的一个运行 profile**，不是独立引擎形态；
   * 且该 one-shot 通道**不能承载 agent 预设会话**——rc.3 `@deepseek-ai/dsh-headless/lib/index.js:223`
   * 对带预设的会话直接抛错。预设装载走 preset.ts 的薄驱动通道（agents.create/resume + agentPresets.mount）。
   *
   * 首行由 HTTP 层补 bridge.session；本方法只负责引擎事件流与异常/断流处理。
   * 返回 run/turn 标识；HTTP 断连时只 detach sink，不中止 turn。
   */
  startTurn(sessionId: string, input: string, sink: TurnSink): TurnHandle {
    if (this.hasActiveTurn(sessionId)) {
      throw new BridgeHttpError(409, 'SESSION_BUSY', `会话 ${sessionId} 已有在途 turn，拒绝并发第二轮`);
    }
    let record = this.sessions.get(sessionId);
    if (!record) {
      // 惰性登记：客户端持已知 id 直接打 turns（如桥重启后续接），按续接处理。
      const cwd = this.resolveCwd(undefined, sessionId);
      this.ensureDirs(cwd);
      record = {
        sessionId,
        cwd,
        dshSid: sessionId,
        resumed: true,
        env: {},
        createdAt: Date.now(),
      };
      this.sessions.set(sessionId, record);
    }
    // 惰性登记路径补起步物化任务（open 路径已起步的不重复起）。
    if (!this.checkoutTasks.has(sessionId)) this.beginCheckout(record.cwd, sessionId);

    const runId = `run_${randomUUID()}`;
    const turnId = `turn_${randomUUID()}`;
    this.triggerBeginTurn(record);

    // I13：装配了 SdkHost 后，turn 经常驻 base 进程池驱动；未装配时走下方 legacy 分叉。
    if (this.sdkHost !== null) {
      return this.startSdkTurn(record, input, sink, runId, turnId);
    }

    // turn 通道分叉（20 批主线）：带预设的会话走薄驱动 turn 客户端（每轮重启驱动 + agents.resume
    // 冷读续跑），其余走既有 headless one-shot；两条路径的事件契约同构——驱动直接复用引擎自身的
    // `--json` 投影（dsh-headless/lib/json-stream-*.js projectJsonRun），不是自造映射。
    const decision =
      this.presetChannel?.turnCommand({
        sessionId,
        presetId: record.agentPreset ?? '',
        cwd: record.cwd,
        env: buildChildEnv(record, this.config.preset?.home),
      }) ?? { kind: 'headless' as const };

    if (decision.kind === 'unavailable') {
      // 如实报错，不静默回退 headless：headless 拒绝预设会话，回退只会得到「没有预设的会话」或引擎报错。
      this.runs.start(runId);
      this.appendStandalone(sessionId, runId, turnId, 'run.error', {
        code: decision.code,
        message: decision.message,
      });
      try {
        this.runs.fail(runId);
      } catch {
        // run 已终止时 fail 幂等；不让清理异常覆盖真实原因。
      }
      queueMicrotask(() => {
        sink.endWithError({ type: 'error', code: decision.code, message: decision.message });
      });
      return { sessionId, runId, turnId };
    }

    const command =
      decision.kind === 'preset'
        ? {
            file: decision.command.file,
            argv: decision.command.argv,
            env: decision.command.env,
          }
        : {
            // dshCommand[0] 为可执行文件，slice(1) 为固定前缀参数；运行时 argv 恒排在固定前缀之后。
            file: this.config.dshCommand[0] ?? 'dsh',
            argv: [...this.config.dshCommand.slice(1), ...this.buildArgv(record)],
            env: buildChildEnv(record, this.config.preset?.home),
          };

    let child: ChildProcessWithoutNullStreams;
    try {
      this.runs.start(runId);
      child = spawn(command.file, command.argv, {
        cwd: record.cwd,
        env: command.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.appendStandalone(sessionId, runId, turnId, 'run.error', { code: 'SPAWN_FAILED', message });
      try {
        this.runs.fail(runId);
      } catch {
        // run 已终止时 fail 幂等；不让清理异常覆盖真实 spawn 错误。
      }
      // 延后到下一个微任务，让 HTTP 层先写完响应头与 bridge.session 首行。
      queueMicrotask(() => {
        sink.endWithError({
          type: 'error',
          code: 'SPAWN_FAILED',
          message,
        });
      });
      return { sessionId, runId, turnId };
    }

    const turn: ActiveTurn = {
      child,
      timer: setTimeout(() => undefined, 0),
      stderr: '',
      settled: false,
      sessionId,
      runId,
      turnId,
      sink,
      eventChain: Promise.resolve(),
      eventFailureLogged: false,
      terminalScheduled: false,
      cancelRequested: false,
      detached: false,
      finalized: false,
      deltaIndex: 0,
      stepOpen: false,
    };
    turn.timer = this.armIdleTimer(turn);

    const turns = this.active.get(sessionId) ?? [];
    turns.push(turn);
    this.active.set(sessionId, turns);
    this.turnsByRun.set(runId, turn);
    this.enqueueCanonical(turn, 'run.started', {
      resumed: record.resumed,
      cwd: record.cwd,
    });
    // 24 批 3-1：用户侧文本入 canonical 事件链（C7 历史重建用户气泡的来源；思考/正文分离不受影响）
    this.enqueueCanonical(turn, 'user.message', { text: input, turnId: turn.turnId });

    let buffer = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf-8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim() === '') continue;
        this.captureSessionId(record, line);
        this.captureCanonical(turn, line);
        turn.sink?.writeLine(line);
      }
      this.resetIdleTimer(turn);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      turn.stderr = (turn.stderr + chunk.toString('utf-8')).slice(-STDERR_CAP);
    });

    child.on('close', (code, signal) => {
      clearTimeout(turn.timer);
      this.removeActiveTurn(sessionId, turn);
      if (turn.finalized) return;
      if (turn.cancelRequested) {
        this.finalizeTurn(sessionId, turn, 'cancelled');
        return;
      }
      if (turn.settled) return;
      if (code === 0) {
        this.finalizeTurn(sessionId, turn, 'finished');
      } else {
        this.finalizeTurn(sessionId, turn, 'failed', {
          code: 'ABNORMAL_EXIT',
          message: `dsh 进程退出 code=${code ?? 'null'} signal=${signal ?? 'null'}`,
          stderr: turn.stderr.trim() || undefined,
        });
      }
    });

    child.on('error', (err) => {
      clearTimeout(turn.timer);
      this.removeActiveTurn(sessionId, turn);
      if (turn.finalized) return;
      if (turn.cancelRequested) {
        this.finalizeTurn(sessionId, turn, 'cancelled');
        return;
      }
      if (turn.settled) return;
      this.finalizeTurn(sessionId, turn, 'failed', {
        code: 'SPAWN_ERROR',
        message: err.message,
        stderr: turn.stderr.trim() || undefined,
      });
    });

    try {
      child.stdin.write(input);
      child.stdin.end();
    } catch (err) {
      // stdin 写入失败的根因仍由 close/error 处理器收尾；这里只记录，避免同步异常漏到 HTTP 层。
      console.warn(`[bridge] turn stdin 写入失败 ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { sessionId, runId, turnId };
  }
  private captureSessionId(record: SessionRecord, line: string): void {
    if (record.dshSid) return;
    try {
      const parsed: unknown = JSON.parse(line);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        (parsed as { type?: unknown }).type === 'session' &&
        typeof (parsed as { sessionId?: unknown }).sessionId === 'string'
      ) {
        record.dshSid = (parsed as { sessionId: string }).sessionId;
      }
    } catch {
      // 非 JSON 行不影响透传
    }
  }

  /**
   * 把引擎 NDJSON 行映射成 canonical 事件。
   * 映射是增量式的：未知/元信息行不产生事件，但原行仍通过 legacy NDJSON 透传。
   */
  private captureCanonical(turn: ActiveTurn, line: string): void {
    // 终态已声明（error/cancelled）或已请求取消后，后续 stdout 只能被 legacy 透传；
    // 不得再追加任何 canonical 事件，尤其不能在 run.error 之后补 run.finished。
    if (turn.finalized || turn.cancelRequested || turn.terminal !== undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
    const raw = parsed as Record<string, unknown>;
    const nativeType = typeof raw.type === 'string' ? raw.type : '';
    const sourceSeq = readSourceSeq(raw);
    const stepId = readStepId(raw);
    const extra = {
      ...(stepId === undefined ? {} : { stepId }),
      ...(sourceSeq === undefined ? {} : { sourceSeq }),
    };

    switch (nativeType) {
      case 'thinking':
      case 'text': {
        const text = typeof raw.text === 'string' ? raw.text : '';
        if (text.trim() === '') return;
        const eventType = nativeType === 'thinking' ? 'thinking.delta' : 'text.delta';
        this.enqueueCanonical(
          turn,
          eventType,
          { index: turn.deltaIndex++, text, nativeType },
          extra,
        );
        return;
      }
      case 'tool_call': {
        this.enqueueCanonical(
          turn,
          'tool.call.started',
          {
            callId: typeof raw.callId === 'string' ? raw.callId : '',
            tool: typeof raw.tool === 'string' ? raw.tool : '',
            input: raw.input,
          },
          extra,
        );
        return;
      }
      case 'tool_result': {
        this.enqueueCanonical(
          turn,
          'tool.call.finished',
          {
            callId: typeof raw.callId === 'string' ? raw.callId : '',
            status: typeof raw.status === 'string' ? raw.status : 'unknown',
            result: raw.result,
          },
          extra,
        );
        return;
      }
      case 'status': {
        const phase = typeof raw.phase === 'string' ? raw.phase : '';
        const stepPayload = {
          phase,
          ...(raw.step === undefined ? {} : { step: raw.step }),
          ...(raw.turn === undefined ? {} : { turn: raw.turn }),
          ...(raw.usage === undefined ? {} : { usage: raw.usage }),
          ...(raw.reason === undefined ? {} : { reason: raw.reason }),
        };
        if (phase === 'step_start') {
          turn.stepOpen = true;
          this.enqueueCanonical(turn, 'step.started', stepPayload, extra);
        } else if (phase === 'step_end') {
          turn.stepOpen = false;
          this.enqueueCanonical(turn, 'step.finished', stepPayload, extra);
        }
        const reason = raw.reason;
        if (
          typeof reason === 'object' &&
          reason !== null &&
          (reason as { kind?: unknown }).kind === 'error'
        ) {
          const error = (reason as { error?: { code?: unknown; message?: unknown } }).error;
          this.claimErrorTerminal(turn, {
            code: typeof error?.code === 'string' ? error.code : 'UNKNOWN',
            message: typeof error?.message === 'string' ? error.message : '',
          });
        }
        return;
      }
      case 'final': {
        if (turn.stepOpen) {
          turn.stepOpen = false;
          this.enqueueCanonical(turn, 'step.finished', { phase: 'final' }, extra);
        }
        // final 只是完成候选：等进程真正退出后由 finalizeTurn 结合 error/cancel/
        // eventFailure 决定唯一终态，避免 final 先发 success 后又被 error 覆盖。
        turn.finalText = typeof raw.text === 'string' ? raw.text : '';
        return;
      }
      case 'error': {
        this.claimErrorTerminal(turn, {
          code: typeof raw.code === 'string' ? raw.code : 'UNKNOWN',
          message: typeof raw.message === 'string' ? raw.message : '',
        });
        return;
      }
      default:
        return;
    }
  }

  /** 引擎显式 error/status error：立即占用唯一 error 终态；run.error 作为唯一 terminal 事件入链。 */
  private claimErrorTerminal(
    turn: ActiveTurn,
    payload: { code: string; message: string },
  ): void {
    if (turn.terminal !== undefined || turn.terminalScheduled) return;
    turn.terminal = 'error';
    turn.terminalScheduled = true;
    turn.terminalFailure = payload;
    this.enqueueTerminal(turn, 'run.error', payload);
  }

  private armIdleTimer(turn: ActiveTurn): NodeJS.Timeout {
    return setTimeout(() => {
      if (turn.settled || turn.finalized) return;
      turn.settled = true;
      this.killTurn(turn, 'IDLE_TIMEOUT');
      this.finalizeTurn(turn.sessionId, turn, 'failed', {
        code: 'IDLE_TIMEOUT',
        message: `turn 空闲超过 ${this.config.idleTimeoutMs}ms 无输出，已终止进程`,
      });
    }, this.config.idleTimeoutMs);
  }

  private resetIdleTimer(turn: ActiveTurn): void {
    clearTimeout(turn.timer);
    turn.timer = this.armIdleTimer(turn);
  }

  private activeTurnForSession(sessionId: string): ActiveTurn | undefined {
    return (this.active.get(sessionId) ?? []).find((turn) => !turn.settled && !turn.finalized);
  }

  private findTurnByRunId(runId: string): ActiveTurn | undefined {
    return this.turnsByRun.get(runId);
  }

  private finalizeTurn(
    sessionId: string,
    turn: ActiveTurn,
    outcome: 'finished' | 'failed' | 'cancelled',
    failure?: { code: string; message: string; stderr?: string },
    runAfterTurn = true,
  ): void {
    if (turn.finalized) return;
    turn.finalized = true;
    turn.settled = true;
    clearTimeout(turn.timer);
    this.removeActiveTurn(sessionId, turn);

    // 终态优先级：已有 error/cancelled 不被退出码改写；新终态按 error > cancelled > success。
    if (turn.terminal === undefined) {
      turn.terminal =
        failure !== undefined || outcome === 'failed'
          ? 'error'
          : outcome === 'cancelled'
            ? 'cancelled'
            : 'success';
    }
    if (failure !== undefined) turn.terminalFailure = failure;

    // 任一 canonical 事件已失败时，禁止 success/cancelled 终态；降级为 error。
    if (turn.eventFailure !== undefined && turn.terminal !== 'error') {
      turn.terminal = 'error';
      turn.terminalFailure ??= {
        code: 'EVENT_STORE_FAILURE',
        message: `canonical event 持久化失败: ${errorMessage(turn.eventFailure)}`,
      };
    }

    if (!turn.terminalScheduled) this.scheduleTerminal(turn);

    const record = this.sessions.get(sessionId);
    void turn.eventChain.then(() => {
      // 事件持久化可能慢于客户端断连：在真正写响应前读取最新 sink，
      // 已 detach 的 HTTP 流不得再收到终态行。
      const sink = turn.sink;
      const storeFailure = turn.eventFailure;
      if (storeFailure !== undefined) {
        try {
          this.runs.fail(turn.runId);
        } catch {
          // 终态已由其它路径写入时保持幂等。
        }
        if (sink !== null) {
          sink.endWithError({
            type: 'error',
            code: 'EVENT_STORE_FAILURE',
            message: `canonical event 持久化失败: ${errorMessage(storeFailure)}`,
          });
        }
        console.error(
          `[bridge] canonical 事件持久化失败 ${sessionId}/${turn.runId}: ${errorMessage(storeFailure)}`,
        );
      } else {
        const failed = turn.terminal === 'error';
        try {
          if (failed) this.runs.fail(turn.runId);
          else this.runs.finish(turn.runId);
        } catch (error) {
          console.warn(`[bridge] run 终态写入异常 ${turn.runId}: ${errorMessage(error)}`);
        }
        if (sink !== null) {
          if (failure !== undefined && failed) {
            sink.endWithError({
              type: 'error',
              code: failure.code,
              message: failure.message,
              ...(failure.stderr === undefined ? {} : { stderr: failure.stderr }),
            });
          } else {
            sink.end();
          }
        }
      }
      if (record !== undefined && runAfterTurn) this.triggerAfterTurn(record, turn);
    }).finally(() => {
      // canonical 落库可能失败，也必须释放 run -> turn 映射与活动登记。
      this.turnsByRun.delete(turn.runId);
      this.removeActiveTurn(sessionId, turn);
    });
  }

  /** 排入唯一一个 terminal canonical 事件；后续终态只更新内存状态，不重复入队。 */
  private scheduleTerminal(turn: ActiveTurn): void {
    if (turn.terminalScheduled || turn.terminal === undefined) return;
    turn.terminalScheduled = true;

    if (turn.terminal === 'error') {
      const failure = turn.terminalFailure ?? {
        code: 'RUN_ERROR',
        message: 'run ended in error',
      };
      this.enqueueTerminal(
        turn,
        'run.error',
        {
          code: failure.code,
          message: failure.message,
          ...(failure.stderr === undefined ? {} : { stderr: failure.stderr }),
        },
      );
      return;
    }

    if (turn.terminal === 'cancelled') {
      this.enqueueTerminal(turn, 'run.finished', { outcome: 'cancelled' });
      return;
    }

    this.enqueueTerminal(turn, 'run.finished', {
      outcome: 'finished',
      ...(turn.finalText === undefined ? {} : { text: turn.finalText }),
    });
  }

  /**
   * terminal 事件是事件链最后一环。执行时重新检查 eventFailure：此前任一步失败，
   * 不再写 success/cancelled，而是尝试写一条 degraded run.error。
   */
  private enqueueTerminal(
    turn: ActiveTurn,
    type: 'run.error' | 'run.finished',
    payload: Record<string, unknown>,
  ): void {
    const input = this.buildCanonicalEvent(turn.sessionId, turn.runId, turn.turnId, type, payload);
    turn.eventChain = turn.eventChain.then(async () => {
      if (type !== 'run.error' && turn.eventFailure !== undefined) {
        turn.terminal = 'error';
        turn.terminalFailure ??= {
          code: 'EVENT_STORE_FAILURE',
          message: `canonical event 持久化失败: ${errorMessage(turn.eventFailure)}`,
        };
        await this.appendDegradedTerminal(turn);
        return;
      }

      try {
        await this.eventStore.append(input);
      } catch (error) {
        this.recordEventFailure(turn, error);
        if (type !== 'run.error') {
          turn.terminal = 'error';
          turn.terminalFailure ??= {
            code: 'EVENT_STORE_FAILURE',
            message: `canonical event 持久化失败: ${errorMessage(error)}`,
          };
          await this.appendDegradedTerminal(turn);
        }
      }
    });
  }

  /** 终态写入失败后的 best-effort 降级 run.error；再失败只记录，不再产生第二个终态。 */
  private async appendDegradedTerminal(turn: ActiveTurn): Promise<void> {
    const failure = turn.terminalFailure ?? {
      code: 'EVENT_STORE_FAILURE',
      message: `canonical event 持久化失败: ${errorMessage(turn.eventFailure)}`,
    };
    const input = this.buildCanonicalEvent(turn.sessionId, turn.runId, turn.turnId, 'run.error', {
      code: failure.code,
      message: failure.message,
      ...(failure.stderr === undefined ? {} : { stderr: failure.stderr }),
    });
    try {
      await this.eventStore.append(input);
    } catch (error) {
      this.recordEventFailure(turn, error);
    }
  }

  /**
   * cancel/DELETE 等待事件链的上限。超时后显式失败 supervisor 并回报
   * EVENT_STORE_TIMEOUT，绝不留下永远 running 的 run。
   */
  private async waitForCanonical(turn: ActiveTurn): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race<boolean>([
      turn.eventChain.then(
        () => false,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), this.eventWaitMs);
        timer.unref();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (!timedOut) return true;

    const error = new Error(`canonical 事件等待超时（${this.eventWaitMs}ms）`);
    this.recordEventFailure(turn, error);
    try {
      this.runs.fail(turn.runId);
    } catch {
      // 已由其它路径失败时保持幂等。
    }
    const sink = turn.sink;
    if (sink !== null) {
      sink.endWithError({
        type: 'error',
        code: 'EVENT_STORE_TIMEOUT',
        message: error.message,
      });
    }
    this.turnsByRun.delete(turn.runId);
    this.removeActiveTurn(turn.sessionId, turn);
    return false;
  }

  private enqueueCanonical(
    turn: ActiveTurn,
    type: string,
    payload: Record<string, unknown>,
    extra: { readonly stepId?: string; readonly sourceSeq?: number } = {},
  ): void {
    const input = this.buildCanonicalEvent(turn.sessionId, turn.runId, turn.turnId, type, payload, extra);
    turn.eventChain = turn.eventChain.then(async () => {
      try {
        await this.eventStore.append(input);
      } catch (error) {
        this.recordEventFailure(turn, error);
      }
    });
  }

  private appendStandalone(
    sessionId: string,
    runId: string,
    turnId: string,
    type: string,
    payload: Record<string, unknown>,
  ): void {
    const input = this.buildCanonicalEvent(sessionId, runId, turnId, type, payload);
    void this.eventStore.append(input).catch((error: unknown) => {
      console.error(
        `[bridge] canonical 事件写入失败 ${sessionId}/${runId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  private buildCanonicalEvent(
    sessionId: string,
    runId: string,
    turnId: string,
    type: string,
    payload: unknown,
    extra: { readonly stepId?: string; readonly sourceSeq?: number } = {},
  ): CanonicalEventInput {
    return {
      eventId: `evt_${randomUUID()}`,
      sessionId,
      runId,
      turnId,
      type,
      occurredAt: new Date().toISOString(),
      schemaVersion: '1.0',
      producer: 'engine-bridge',
      principal: { type: 'system', id: 'engine-bridge' },
      sensitivity: canonicalSensitivity(type, payload),
      traceId: runId,
      payload: compactCanonicalPayload(type, payload),
      ...(extra.stepId === undefined ? {} : { stepId: extra.stepId }),
      ...(extra.sourceSeq === undefined ? {} : { sourceSeq: extra.sourceSeq }),
    };
  }

  private recordEventFailure(turn: ActiveTurn, error: unknown): void {
    if (turn.eventFailure === undefined) turn.eventFailure = error;
    if (!turn.eventFailureLogged) {
      turn.eventFailureLogged = true;
      console.error(
        `[bridge] canonical 事件写入失败 ${turn.runId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private killTurn(turn: ActiveTurn, _reason: string): void {
    clearTimeout(turn.timer);
    if (turn.child === null) {
      this.releaseSdkHandle(turn);
      return;
    }
    if (!turn.child.killed) {
      turn.child.kill('SIGKILL');
    }
  }

  /** 关闭会话先走 SIGTERM，给子进程清理机会；退出等待由 closeSession 负责。SDK 通道归还池引用。 */
  private terminateTurn(turn: ActiveTurn): void {
    clearTimeout(turn.timer);
    if (turn.child === null) {
      this.releaseSdkHandle(turn);
      return;
    }
    if (!turn.child.killed) {
      turn.child.kill('SIGTERM');
    }
  }

  private removeActiveTurn(sessionId: string, turn: ActiveTurn): void {
    const turns = this.active.get(sessionId) ?? [];
    const next = turns.filter((t) => t !== turn);
    if (next.length === 0) {
      this.active.delete(sessionId);
    } else {
      this.active.set(sessionId, next);
    }
  }
}

/**
 * 校验并归一请求 env：键名合法、非敏感；敏感/受保护环境变量拒绝落库。
 * 违反任一键即整体 400，不做静默丢弃（避免调用方误以为覆盖生效）。
 */
function sanitizeRequestEnv(env: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (!ENV_KEY_RE.test(key)) {
      throw new BridgeHttpError(400, 'FORBIDDEN_ENV', `环境变量键名非法: ${key}`);
    }
    if (SENSITIVE_ENV_RE.test(key)) {
      throw new BridgeHttpError(400, 'FORBIDDEN_ENV', `环境变量 ${key} 为敏感/受保护键，禁止经请求覆盖`);
    }
    out[key] = String(value);
  }
  return out;
}

/** 组装子进程环境：父进程取运行时白名单 + 凭据透传名单（含可选扩展），请求 env 追加在后（已过敏感校验）。 */
function buildChildEnv(record: SessionRecord, home?: string): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {};
  // 24 批 2-1 适配（披露）：服务端 DSH_PRESET_HOME 注入子进程 DSH_HOME，
  // 否则子进程回落 ~/.dsh 默认 profile（模型/凭据配置丢失，实测报 model deepseek-flash does not exist）。
  if (home && home.trim() !== '') childEnv.DSH_HOME = home.trim();
  const passthrough = new Set([...PARENT_ENV_ALLOWLIST, ...PARENT_ENV_PASSTHROUGH_KEYS]);
  for (const extra of (process.env[PASSTHROUGH_ENV_LIST] ?? '').split(',')) {
    const key = extra.trim();
    if (key) passthrough.add(key);
  }
  for (const key of passthrough) {
    if (process.env[key] !== undefined) childEnv[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(record.env)) {
    childEnv[key] = value;
  }
  return childEnv;
}

/** 子进程环境归一为字符串值记录（SdkLaunchSpec.env 形状；undefined 条目剔除）。 */
function childEnvRecord(record: SessionRecord, home?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(buildChildEnv(record, home))) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** HTTP 层可识别的带状态码错误。 */
export class BridgeHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
