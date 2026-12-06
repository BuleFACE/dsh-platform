import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { materializeProfile } from './profile-materialize.js';

/**
 * SDK 宿主（常驻 base 进程池，B30-I12）。
 *
 * 设计口径（说明书 §2 / §4.3 I12、D-7、I01 裁决）：
 * - 网关是 base 进程的父进程，经官方 JSON-RPC（stdio）驱动常驻进程；本模块只负责进程生命周期，
 *   协议帧解析归 I13（http-server / runner 链路）。
 * - 池键 = `(profile, 模型路由)`。profile 名由 I09 渲染产出（`<预设名>@<route>`），本模块把它当作
 *   不透明字符串，不解析、不依赖 I09 的代码；模型路由在 initialize 握手固定（I01 问②：路由是进程级），
 *   不同路由必须分进程。
 * - 一个常驻进程服务该组合下的多个会话（进程内多会话复用是设计要求，不是可选项）；引用计数归
 *   零后进入空闲，由空闲回收器按超时摘除。
 * - 启动规格含：profile、有序 patch 列表、DSH_HOME、cwd（I01 问①：patch 按 argv 顺序叠加，home 显式注入）。
 * - stderr 进日志出口；stdout 只按行交给协议解析回调，宿主不解释帧内容。
 *
 * 池上限策略（本条裁决）：**LRU 回收空闲进程**。容量已满时优先摘除最久未活动、且当前无会话引用
 * （refs=0）的常驻进程；若全部常驻进程都在服务会话（refs>0），则拒绝新组合并抛 `POOL_FULL`，
 * 绝不强杀在途会话所在进程。
 */

/** 池键：profile 名（不透明）× 模型路由标识（不透明）× 预设 id（B30-I18，可空）。 */
export interface PoolKey {
  readonly profile: string;
  readonly modelRoute: string;
  /**
   * 预设 id（可空）。**必须进池键**：一个常驻进程只挂一个预设，预设不同就不能共用进程，
   * 否则后到的会话会跑在别的预设上。空 = 未指定预设。
   *
   * 返工口径（B30-I18-rework）：闭包 CLI 没有 `--preset` 开关，预设由 bridge 侧
   * 单向渲染成 patch 文件，经 `--patch` 下传；本字段只承担进程分组事实，不再参与 argv 拼装。
   */
  readonly preset?: string;
}

/** 启动规格：profile / 有序 patch / home / cwd。 */
export interface SdkLaunchSpec {
  readonly key: PoolKey;
  /** 有序 patch 文件路径列表；按数组顺序追加 `--patch`，允许为空数组。 */
  readonly patches: readonly string[];
  /** DSH_HOME 绝对路径（注入子进程 `DSH_HOME`）。 */
  readonly home: string;
  /** 子进程工作目录。 */
  readonly cwd: string;
  /** 追加环境变量（由调用方完成敏感校验；宿主不读取、不回显值）。 */
  readonly env?: Record<string, string>;
}

/** 常驻进程状态机：starting 占位 / running 服务中 / restarting 退避重启中 / unavailable 崩溃超限不可用 / stopped 已停。 */
export type PoolEntryState = 'starting' | 'running' | 'restarting' | 'unavailable' | 'stopped';

/** 子进程最小面（便于单测注入假进程，不依赖 node ChildProcess 全类型；与 preset.ts 的 ChildLike 同思路）。 */
export interface SdkChild {
  readonly pid?: number;
  readonly killed: boolean;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  readonly stdin: NodeJS.WritableStream;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  once(event: 'close' | 'exit' | 'error', listener: (...args: unknown[]) => void): this;
}

export type SpawnFn = (
  file: string,
  argv: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: ['pipe', 'pipe', 'pipe'] },
) => SdkChild;

export interface SdkHostOptions {
  /** dsh 可执行文件与固定前缀 argv；首元素为可执行文件，缺省 `['dsh']`。 */
  readonly dshCommand?: readonly string[];
  /** 池内常驻进程上限；缺省 16。 */
  readonly maxProcesses?: number;
  /** 空闲回收阈值（ms）：引用归零后空闲超过该时长被回收；缺省 300_000。 */
  readonly idleTimeoutMs?: number;
  /** 心跳静默超时（ms）：有活动引用但长时间无 stdout/stderr 活动视为失活，强杀并走崩溃重启；缺省 120_000。 */
  readonly heartbeatTimeoutMs?: number;
  /** 崩溃连续重启次数上限；超出后标记 unavailable，不再自动拉起；缺省 3。 */
  readonly maxCrashRestarts?: number;
  /** 退避基数（ms），指数退避 `min(backoffCapMs, backoffBaseMs * 2^(crashCount-1))`；缺省 500。 */
  readonly backoffBaseMs?: number;
  /** 退避封顶（ms）；缺省 10_000。 */
  readonly backoffCapMs?: number;
  /** 优雅关闭等待退出超时（ms），超时后 SIGKILL；缺省 3_000。 */
  readonly exitWaitMs?: number;
  /** SIGKILL 后再等待退出超时（ms）；缺省 1_000。 */
  readonly killWaitMs?: number;
  /** 清扫周期（ms）；缺省 5_000。构造时不自动挂定时器，生产由 `start()` 启用。 */
  readonly sweepIntervalMs?: number;
  /** stderr 日志回调；缺省 `console.error`。 */
  readonly onStderr?: (entry: PoolEntry, line: string) => void;
  /** stdout 行回调（只交给协议解析；宿主不解释内容）。 */
  readonly onStdoutLine?: (entry: PoolEntry, line: string) => void;
  /** 状态变化回调（供观测 / I13 接线）。 */
  readonly onStateChange?: (entry: PoolEntry, from: PoolEntryState, to: PoolEntryState) => void;
  /** 注入进程工厂（测试用）；缺省走 `node:child_process` 的 `spawn`。 */
  readonly spawn?: SpawnFn;
  /** 注入睡眠（测试用，可控退避时长）；缺省 `setTimeout` 包装。 */
  readonly sleep?: (ms: number) => Promise<void>;
  /** 注入时钟（测试用，可控空闲 / 心跳超时）；缺省 `Date.now`。 */
  readonly now?: () => number;
  /**
   * SDK 宿主使用的闭包 profile 名；缺省取 `DSH_SDK_PROFILE`，再缺省 `sdk`。
   * 与池键 `key.profile`（进程分组事实）分离：argv `--profile` 只指向启动时幂等创建的 SDK profile。
   */
  readonly sdkProfile?: string;
  /** 注入 profile 目录幂等创建函数（测试用）；缺省 `ensureSdkProfileDir`。 */
  readonly ensureProfileDir?: (home: string, profile: string) => void;
  /**
   * 注入 profile 物化函数（测试用）；缺省 `materializeProfile`（B31-I06）。
   * 时序硬约束：物化先于 `ensureProfileDir` 补缺；物化 fail-closed，失败不拉起子进程。
   */
  readonly materializeProfileDir?: (home: string, profile: string) => Promise<void>;
}

/** 对外暴露的常驻进程视图（实时回读记录字段）。 */
export interface PoolEntry {
  readonly id: string;
  readonly key: PoolKey;
  readonly state: PoolEntryState;
  /** 当前挂载的会话引用数。 */
  readonly refs: number;
  /** 连续崩溃次数。 */
  readonly crashCount: number;
  /** 最近活动时间（epoch ms，来自注入时钟）。 */
  readonly lastActiveAt: number;
  /** 取子进程句柄（供 I13 接 stdin / stdout）；未拉起时为 null。 */
  child(): SdkChild | null;
}

/** `acquire` 返回的会话句柄；`release` 归还一个会话引用。 */
export interface PoolHandle {
  readonly entry: PoolEntry;
  readonly release: () => void;
}

export type SdkHostErrorCode =
  | 'INVALID_SPEC'
  | 'POOL_FULL'
  | 'POOL_UNAVAILABLE'
  | 'SPAWN_FAILED';

export class SdkHostError extends Error {
  readonly code: SdkHostErrorCode;

  constructor(code: SdkHostErrorCode, message: string) {
    super(message);
    this.name = 'SdkHostError';
    this.code = code;
  }
}

/** 子进程环境透传白名单：仅复制少数非敏感运行时变量；凭据由调用方经 spec.env 显式注入。 */
const PARENT_ENV_ALLOWLIST = new Set([
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'PATH',
  'USER',
  'USERNAME',
]);

const DEFAULT_MAX_PROCESSES = 16;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_CRASH_RESTARTS = 3;
const DEFAULT_BACKOFF_BASE_MS = 500;
const DEFAULT_BACKOFF_CAP_MS = 10_000;
const DEFAULT_EXIT_WAIT_MS = 3_000;
const DEFAULT_KILL_WAIT_MS = 1_000;
const DEFAULT_SWEEP_INTERVAL_MS = 5_000;

/** SDK 宿主使用的闭包 profile 名（B30-I25）；`DSH_PRESET_PROFILE` 只留给薄驱动通道。 */
const DEFAULT_SDK_PROFILE = 'sdk';

/** 默认物化注入位：调用真实物化模块并丢弃回执（端口签名只要求 `Promise<void>`）。 */
const defaultMaterializeProfileDir = (home: string, profile: string): Promise<void> =>
  materializeProfile(home, profile).then(() => undefined);

/** SDK profile 目录挂载的 bundle 清单（与闭包 `dsh.profile.bundles` 同构）。 */
const SDK_PROFILE_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'] as const;

/**
 * 幂等创建 SDK profile 目录：`$DSH_HOME/profiles/<profile>/`。
 * 已存在的文件一律不覆盖（对齐闭包 `initProfile` 语义）；缺文件才补写。
 * 不建目录闭包启动即报 `profile "xxx" does not exist`。
 *
 * @returns profile 目录绝对路径。
 */
export function ensureSdkProfileDir(home: string, profile: string): string {
  const dir = join(home, 'profiles', profile);
  mkdirSync(dir, { recursive: true });

  const manifestPath = join(dir, 'package.json');
  if (!existsSync(manifestPath)) {
    const manifest = {
      name: `dsh-profile-${profile}`,
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: [...SDK_PROFILE_BUNDLES] } },
    };
    writeFileSync(manifestPath, `${JSON.stringify(manifest, undefined, 2)}\n`);
  }

  const rootConfigPath = join(dir, 'cordis.yml');
  if (!existsSync(rootConfigPath)) writeFileSync(rootConfigPath, '[]\n');

  const patchPath = join(dir, 'cordis.patch.yml');
  if (!existsSync(patchPath)) writeFileSync(patchPath, '[]\n');

  const workspacePath = join(dir, 'pnpm-workspace.yaml');
  if (!existsSync(workspacePath)) writeFileSync(workspacePath, 'packages:\n  - .\n');

  return dir;
}

interface RestartToken {
  canceled: boolean;
}

interface PoolRecord {
  id: string;
  key: PoolKey;
  spec: SdkLaunchSpec;
  state: PoolEntryState;
  child: SdkChild | null;
  refs: number;
  lastActiveAt: number;
  crashCount: number;
  stopping: boolean;
  restartToken: RestartToken | null;
  /** 本次子进程的退出/错误是否已收尾，避免 close 与 error 重复计入崩溃。 */
  exitHandled: boolean;
  stdoutBuf: string;
  stderrBuf: string;
  unavailableReason?: string;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const defaultSpawn: SpawnFn = (file, argv, options) =>
  spawn(file, argv, options) as unknown as SdkChild;

export class SdkHost {
  private readonly opts: Required<Omit<SdkHostOptions, 'onStderr' | 'onStdoutLine' | 'onStateChange' | 'spawn' | 'sleep' | 'now' | 'sdkProfile' | 'ensureProfileDir' | 'materializeProfileDir'>> & {
    onStderr?: SdkHostOptions['onStderr'];
    onStdoutLine?: SdkHostOptions['onStdoutLine'];
    onStateChange?: SdkHostOptions['onStateChange'];
    spawn: SpawnFn;
    sleep: (ms: number) => Promise<void>;
    now: () => number;
    sdkProfile: string;
    ensureProfileDir: (home: string, profile: string) => void;
    materializeProfileDir: (home: string, profile: string) => Promise<void>;
  };
  private readonly pool = new Map<string, PoolRecord>();
  private sweeper: NodeJS.Timeout | null = null;

  constructor(options: SdkHostOptions = {}) {
    // 空串 / 纯空白 / 未设置一律回落缺省 `sdk`（`|| DEFAULT_SDK_PROFILE` 已保证非空）。
    const sdkProfile = (options.sdkProfile ?? process.env.DSH_SDK_PROFILE ?? '').trim() || DEFAULT_SDK_PROFILE;
    this.opts = {
      dshCommand: options.dshCommand ?? ['dsh'],
      maxProcesses: options.maxProcesses ?? DEFAULT_MAX_PROCESSES,
      idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS,
      maxCrashRestarts: options.maxCrashRestarts ?? DEFAULT_MAX_CRASH_RESTARTS,
      backoffBaseMs: options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS,
      backoffCapMs: options.backoffCapMs ?? DEFAULT_BACKOFF_CAP_MS,
      exitWaitMs: options.exitWaitMs ?? DEFAULT_EXIT_WAIT_MS,
      killWaitMs: options.killWaitMs ?? DEFAULT_KILL_WAIT_MS,
      sweepIntervalMs: options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS,
      onStderr: options.onStderr ?? ((_entry, line) => console.error(`[sdk-host] ${line}`)),
      onStdoutLine: options.onStdoutLine,
      onStateChange: options.onStateChange,
      spawn: options.spawn ?? defaultSpawn,
      sleep: options.sleep ?? defaultSleep,
      now: options.now ?? (() => Date.now()),
      sdkProfile,
      ensureProfileDir: options.ensureProfileDir ?? ensureSdkProfileDir,
      materializeProfileDir: options.materializeProfileDir ?? defaultMaterializeProfileDir,
    };
    if (this.opts.maxProcesses < 1) {
      throw new SdkHostError('INVALID_SPEC', 'maxProcesses 必须 >= 1');
    }
  }

  /** 启用后台清扫（空闲回收 + 心跳失活检测）；生产由启动链路调用，单测直接调 `sweepNow()`。 */
  start(): void {
    if (this.sweeper !== null) return;
    this.sweeper = setInterval(() => {
      this.sweepNow();
    }, this.opts.sweepIntervalMs);
    this.sweeper.unref();
  }

  /**
   * 取（必要时拉起）一个常驻进程服务该组合。同键复用既有进程；新组合按容量策略准入。
   * 返回句柄；用完必须 `release()` 归还引用，否则进程永不进入空闲回收。
   */
  async acquire(spec: SdkLaunchSpec): Promise<PoolHandle> {
    this.validateSpec(spec);
    const keyStr = this.keyOf(spec.key);
    const existing = this.pool.get(keyStr);
    if (existing !== undefined) {
      if (existing.state === 'unavailable') {
        throw new SdkHostError(
          'POOL_UNAVAILABLE',
          `组合 ${this.describeKey(spec.key)} 连续崩溃超限，已标记不可用：${existing.unavailableReason ?? ''}`,
        );
      }
      existing.refs += 1;
      this.touch(existing);
      return this.makeHandle(existing);
    }

    if (this.pool.size >= this.opts.maxProcesses) {
      if (!this.evictIdleLru()) {
        throw new SdkHostError(
          'POOL_FULL',
          `进程池已达上限 ${this.opts.maxProcesses}，且无空闲进程可回收`,
        );
      }
    }

    const record = this.createRecord(spec);
    this.pool.set(keyStr, record);
    await this.spawnRecord(record);
    record.refs += 1;
    this.touch(record);
    return this.makeHandle(record);
  }

  /** 快照全部常驻进程（观测 / 测试用）。 */
  snapshot(): readonly PoolEntry[] {
    return [...this.pool.values()].map((record) => this.toEntry(record));
  }

  /** 取指定组合的进程视图；不存在返回 undefined。 */
  get(key: PoolKey): PoolEntry | undefined {
    const record = this.pool.get(this.keyOf(key));
    return record === undefined ? undefined : this.toEntry(record);
  }

  /** 单步执行一次清扫（空闲回收 + 心跳失活），便于单测确定性触发。 */
  sweepNow(): void {
    const now = this.opts.now();
    for (const record of [...this.pool.values()]) {
      if (record.stopping || record.state === 'unavailable') continue;

      // 心跳失活：有在途会话但长时间无任何流活动，判定卡死，强杀后走崩溃退避重启。
      if (
        record.state === 'running' &&
        record.refs > 0 &&
        now - record.lastActiveAt > this.opts.heartbeatTimeoutMs
      ) {
        this.killChild(record, 'SIGKILL');
        this.handleExit(record, null, 'heartbeat-timeout');
        continue;
      }

      // 空闲回收：引用归零且空闲超时，优雅停止并摘除。
      if (
        record.refs === 0 &&
        record.state !== 'restarting' &&
        now - record.lastActiveAt > this.opts.idleTimeoutMs
      ) {
        void this.gracefulStop(record);
        this.pool.delete(this.keyOf(record.key));
      }
    }
  }

  /** 优雅关闭全部常驻进程：SIGTERM → 有界等待 → SIGKILL 兜底；清空池并停清扫。 */
  async shutdown(): Promise<void> {
    this.stopSweeper();
    for (const record of [...this.pool.values()]) {
      record.restartToken = { canceled: true };
      await this.gracefulStop(record);
    }
    this.pool.clear();
  }

  // ---- 内部 ----

  private keyOf(key: PoolKey): string {
    return `${key.profile}\u0000${key.modelRoute}\u0000${(key.preset ?? '').trim()}`;
  }

  private describeKey(key: PoolKey): string {
    const preset = (key.preset ?? '').trim();
    return `${key.profile}${preset === '' ? '' : `+${preset}`}@${key.modelRoute}`;
  }

  private validateSpec(spec: SdkLaunchSpec): void {
    const missing: string[] = [];
    if (spec.key.profile.trim() === '') missing.push('profile');
    if (spec.key.modelRoute.trim() === '') missing.push('modelRoute');
    if (spec.home.trim() === '') missing.push('home');
    if (spec.cwd.trim() === '') missing.push('cwd');
    if (!Array.isArray(spec.patches)) missing.push('patches');
    if (missing.length > 0) {
      throw new SdkHostError('INVALID_SPEC', `启动规格缺字段: ${missing.join(', ')}`);
    }
  }

  private createRecord(spec: SdkLaunchSpec): PoolRecord {
    return {
      id: `proc_${randomUUID()}`,
      key: spec.key,
      spec,
      state: 'starting',
      child: null,
      refs: 0,
      lastActiveAt: this.opts.now(),
      crashCount: 0,
      stopping: false,
      restartToken: null,
      exitHandled: false,
      stdoutBuf: '',
      stderrBuf: '',
    };
  }

  private buildLaunch(spec: SdkLaunchSpec): { file: string; argv: string[]; env: NodeJS.ProcessEnv } {
    const command = this.opts.dshCommand;
    const file = command[0] ?? 'dsh';
    const prefix = command.slice(1);
    // 闭包 CLI 只认 `--profile <内置 profile 名>` 与可重复的 `--patch <路径>`；
    // 没有 `--preset` 开关（实测 unknown option '--preset'）。预设由 bridge 侧渲染成
    // patch 产物后经 `spec.patches` 下传；`spec.key.preset` 仅用于进程分组，不进 argv。
    // I25：argv `--profile` 指向启动时幂等创建的 SDK profile（`DSH_SDK_PROFILE`，缺省 `sdk`）；
    // 池键 `key.profile` 只是进程分组事实，不再决定拉起哪个闭包 profile。
    const argv: string[] = [
      ...prefix,
      '--profile',
      this.opts.sdkProfile,
      ...spec.patches.flatMap((patch) => ['--patch', patch]),
    ];
    const env: NodeJS.ProcessEnv = { DSH_HOME: spec.home };
    for (const key of PARENT_ENV_ALLOWLIST) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    for (const [key, value] of Object.entries(spec.env ?? {})) {
      env[key] = value;
    }
    return { file, argv, env };
  }

  private async spawnRecord(record: PoolRecord): Promise<void> {
    // B31-I06 时序硬约束（说明书 §6.4.3③）：先从 Gitea 物化三文件，再由补缺函数填空文件；
    // 物化 fail-closed：不可达 / 鉴权失败不沿用本地副本，记崩溃失败、不拉起子进程。
    try {
      await this.opts.materializeProfileDir(record.spec.home, this.opts.sdkProfile);
    } catch (error) {
      this.registerSpawnFailure(record, error);
      return;
    }
    // 幂等确保 SDK profile 目录存在（package.json bundles / cordis.yml / cordis.patch.yml /
    // pnpm-workspace.yaml）；缺目录闭包启动即报 `profile "xxx" does not exist`。
    try {
      this.opts.ensureProfileDir(record.spec.home, this.opts.sdkProfile);
    } catch (error) {
      this.registerSpawnFailure(record, error);
      return;
    }
    const { file, argv, env } = this.buildLaunch(record.spec);
    let child: SdkChild;
    try {
      child = this.opts.spawn(file, argv, {
        cwd: record.spec.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      this.registerSpawnFailure(record, error);
      return;
    }
    record.child = child;
    record.exitHandled = false;
    this.wireChild(record, child);
    this.setState(record, 'running');
  }

  private wireChild(record: PoolRecord, child: SdkChild): void {
    child.stdout.on('data', (chunk: Buffer | string) => {
      this.feedStream(record, chunk, 'stdout');
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      this.feedStream(record, chunk, 'stderr');
    });
    child.on('close', (code, signal) => {
      this.handleExit(record, code, signal ?? null);
    });
    child.on('error', (error) => {
      this.registerSpawnFailure(record, error);
    });
  }

  private feedStream(record: PoolRecord, chunk: Buffer | string, channel: 'stdout' | 'stderr'): void {
    const text = chunk.toString('utf-8');
    if (channel === 'stdout') {
      record.stdoutBuf += text;
      const lines = record.stdoutBuf.split('\n');
      record.stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim() !== '') this.opts.onStdoutLine?.(this.toEntry(record), line);
      }
    } else {
      record.stderrBuf += text;
      const lines = record.stderrBuf.split('\n');
      record.stderrBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim() !== '') this.opts.onStderr?.(this.toEntry(record), line);
      }
    }
    this.touch(record);
  }

  private registerSpawnFailure(record: PoolRecord, error: unknown): void {
    record.child = null;
    const message = error instanceof Error ? error.message : String(error);
    // spawn 失败同样计入连续崩溃，走退避重启；不在这里同步抛错打断 acquire 链路。
    this.handleExit(record, null, `spawn: ${message}`);
  }

  private handleExit(record: PoolRecord, code: number | null, signal: NodeJS.Signals | string | null): void {
    if (record.exitHandled) return;
    record.exitHandled = true;
    if (record.stopping) {
      this.setState(record, 'stopped');
      return;
    }
    record.crashCount += 1;
    this.touch(record);

    if (record.crashCount > this.opts.maxCrashRestarts) {
      record.unavailableReason = `退出 code=${code ?? 'null'} signal=${signal ?? 'null'}`;
      this.setState(record, 'unavailable');
      return;
    }

    this.setState(record, 'restarting');
    void this.scheduleRestart(record);
  }

  private async scheduleRestart(record: PoolRecord): Promise<void> {
    const token: RestartToken = { canceled: false };
    record.restartToken = token;
    const delay = this.backoffDelay(record.crashCount);
    await this.opts.sleep(delay);
    if (token.canceled || record.stopping) return;
    // 重启瞬间已无会话引用：不再空转拉起，直接摘除，等下次 acquire 再冷启动。
    if (record.refs === 0) {
      this.pool.delete(this.keyOf(record.key));
      return;
    }
    await this.spawnRecord(record);
  }

  private backoffDelay(crashCount: number): number {
    const exponent = Math.max(0, crashCount - 1);
    const raw = this.opts.backoffBaseMs * 2 ** exponent;
    return Math.min(this.opts.backoffCapMs, raw);
  }

  private evictIdleLru(): boolean {
    const idle = [...this.pool.values()]
      .filter((record) => record.refs === 0 && record.state !== 'unavailable')
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);
    const victim = idle[0];
    if (victim === undefined) return false;
    void this.gracefulStop(victim);
    this.pool.delete(this.keyOf(victim.key));
    return true;
  }

  private async gracefulStop(record: PoolRecord): Promise<void> {
    record.stopping = true;
    if (record.restartToken !== null) record.restartToken.canceled = true;
    const child = record.child;
    if (child === null) return;
    this.killChild(record, 'SIGTERM');
    await this.waitExit(child, this.opts.exitWaitMs);
    if (!this.isDead(child)) {
      this.killChild(record, 'SIGKILL');
      await this.waitExit(child, this.opts.killWaitMs);
    }
    this.setState(record, 'stopped');
  }

  private killChild(record: PoolRecord, signal: NodeJS.Signals): void {
    const child = record.child;
    if (child === null || child.killed) return;
    try {
      child.kill(signal);
    } catch {
      // 进程已退出时 kill 抛错忽略；终态由 close/error 处理器收尾。
    }
  }

  private isDead(child: SdkChild): boolean {
    return child.exitCode !== null || child.signalCode !== null || child.killed;
  }

  private waitExit(child: SdkChild, timeoutMs: number): Promise<void> {
    if (this.isDead(child)) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref();
      child.once('close', finish);
      child.once('exit', finish);
      child.once('error', finish);
    });
  }

  private setState(record: PoolRecord, state: PoolEntryState): void {
    if (record.state === state) return;
    const from = record.state;
    record.state = state;
    this.opts.onStateChange?.(this.toEntry(record), from, state);
  }

  private touch(record: PoolRecord): void {
    record.lastActiveAt = this.opts.now();
  }

  private makeHandle(record: PoolRecord): PoolHandle {
    return {
      entry: this.toEntry(record),
      release: () => {
        if (record.refs > 0) record.refs -= 1;
        this.touch(record);
      },
    };
  }

  private toEntry(record: PoolRecord): PoolEntry {
    return {
      id: record.id,
      key: record.key,
      get state() {
        return record.state;
      },
      get refs() {
        return record.refs;
      },
      get crashCount() {
        return record.crashCount;
      },
      get lastActiveAt() {
        return record.lastActiveAt;
      },
      child: () => record.child,
    };
  }

  private stopSweeper(): void {
    if (this.sweeper !== null) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
  }
}
