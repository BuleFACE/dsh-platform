import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { BridgePresetConfig, PresetMountOutcome, PresetRequest } from './types.js';
import type { EngineChannelMode } from './config.js';

/**
 * 预设装载通道（薄驱动，19 批主线一）。
 *
 * 设计口径（说明书 §7.1.2:770、基线 §10.8:759-761、决策台账 BL-H09:238）：预设会话由自研薄驱动
 * 直调引擎 `agents.create` / `agents.resume`，并在 `setup` 回调内 `agentPresets.mount(agentCtx, id)`；
 * **不走 headless 通道**——rc.3 源码 `@deepseek-ai/dsh-headless/lib/index.js:223` 对带预设的会话直接抛错
 * （`runs under agent preset ..., which the one-shot runner does not compose`）。
 *
 * 本模块只做「通道」：dormant 缺省关（对齐 platform-core SESSION_KV_PROJECTOR 范式），激活时以子进程
 * 拉起包内薄驱动 `driver/preset-driver.mjs`（进程内 runProfile + agents 工厂 + 注册表 mount），
 * 与既有 `--patch` 通道正交：patch 管 MCP 工具面，预设管 agent 组合面，互不替代。
 *
 * 安全口径：子进程环境显式清空模型凭据（`DEEPSEEK_API_KEY=''`），驱动内只注册进程内 stub provider，
 * 装载通道永不触发真实模型推理；预设 id 走 argv，故以白名单正则拦截注入。
 */

/** 预设 id 白名单：只放行安全字符集（装载通道以子进程 argv 传 id）。 */
export const PRESET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * 平台侧 id 形态分流（B30-I42）：`agt_…`（agentId）/ `ps_…`（presetId）是平台 DB 概念，
 * 引擎 registry 是 npm 包概念；SDK 形态下平台 id 不走引擎 mount，预设生效路径是
 * I37b 解析 → 进程级 patch 渲染。命中该前缀的值不传给薄驱动客户端，只留跳过日志。
 */
export const PLATFORM_PRESET_ID_RE = /^(agt_|ps_)/;

/**
 * 「会话已存在」归因匹配（保守）：只认明确的存在类措辞，绝不匹配 `not found`，
 * 以免把「会话不存在却走了续接」这类真实错误掩盖成一次重试。
 */
const SESSION_EXISTS_RE = /already exists|已存在|duplicate session/i;

export function isSessionExistsDetail(detail?: string): boolean {
  return detail !== undefined && SESSION_EXISTS_RE.test(detail);
}

/** 预设装载客户端（接口适配层）：真实实现＝薄驱动子进程；单测注入 fake。 */
export interface PresetClient {
  readonly kind: string;
  mount(request: PresetRequest): Promise<PresetMountOutcome>;
}

/** 预设 turn 请求（桥内内部形态）：env 由 runner 按白名单组装，与 headless 路径同源。 */
export interface PresetTurnRequest {
  sessionId: string;
  presetId: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** 预设 turn 的拉起命令：与 headless 同为「子进程 + stdin 送 input + stdout 逐行 NDJSON」。 */
export interface PresetTurnCommand {
  readonly file: string;
  readonly argv: string[];
  readonly env: NodeJS.ProcessEnv;
}

/**
 * legacy one-shot headless 通道的固定运行时参数（改造前逐字口径，runner.buildArgv 既有段）。
 * 运行期 `--session-id`（续接会话）与 `-`（stdin 输入）由 runner 在其后追加；
 * 本常量只固化 profile / `--json` 段，作为配置层与单测对齐的契约，不在此重复拼装完整 argv。
 */
export const LEGACY_HEADLESS_RUNTIME_ARGV: readonly string[] = ['--profile', 'headless', '--json'];

/**
 * turn 分叉判定四态：
 * - `sdk-host`：会话不带预设 → 改走常驻 SDK 宿主（SdkHost 进程池，I12/I13），不经 one-shot 子进程；
 * - `headless`：会话不带预设 → legacy `--profile headless --json` one-shot 路径（仅回退开关下使用，契约逐字不变）；
 * - `preset`：走薄驱动 turn 通道（每 turn 重启驱动 + `agents.resume` 冷读续跑）；
 * - `unavailable`：会话带预设但通道不可用 → **如实报错，不静默回退 headless**。
 *   回退＝撒谎：rc.3 `dsh-headless/lib/index.js:223` 拒绝预设会话，回退只会跑出「没有预设的会话」
 *   或直接引擎报错，两种都比明确失败更难诊断。
 *
 * `sdk-host` 决策由装配了 SdkHost 的启动链路消费（main.ts 装配 → runner.startTurn 的 SDK 分支）；
 * legacy one-shot 分支不得把它当作 headless 命令执行。
 */
export type PresetTurnDecision =
  | { readonly kind: 'sdk-host' }
  | { readonly kind: 'headless' }
  | { readonly kind: 'preset'; readonly command: PresetTurnCommand }
  | { readonly kind: 'unavailable'; readonly code: string; readonly message: string };

/** 子进程最小面（便于单测注入假进程，不依赖 node ChildProcess 全类型）。 */
export interface ChildLike {
  stdout: { on(event: 'data', listener: (chunk: Buffer | string) => void): void };
  stderr: { on(event: 'data', listener: (chunk: Buffer | string) => void): void };
  on(event: 'error', listener: (error: Error) => void): void;
  on(event: 'close', listener: (code: number | null) => void): void;
  kill(signal?: string): void;
}

export type SpawnLike = (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => ChildLike;

export interface PresetChannelDeps {
  /** 注入客户端（单测用）；缺省按配置构造薄驱动子进程客户端。 */
  client?: PresetClient;
  /** 注入 spawn（单测用）。 */
  spawnImpl?: SpawnLike;
  /** 驱动进程使用的 node 可执行文件；缺省 `process.execPath`。 */
  nodeBin?: string;
  /** 驱动脚本路径；缺省在包内 `driver/preset-driver.mjs` 逐层探测。 */
  driverEntry?: string;
  /** 日志出口；缺省 console。 */
  log?: (line: string) => void;
  warn?: (line: string) => void;
  /**
   * 主通道模式（由 `config.parseEngineChannel` 解析，B30-I14）。
   * 缺省 `legacy-headless`：保持改造前「无预设会话走 headless one-shot」的逐字行为；
   * 生产装配侧应把解析出的 `mode` 注入这里（与 SdkHost 装配口径一致）。
   */
  channelMode?: EngineChannelMode;
}

const defaultSpawn: SpawnLike = (command, args, options) =>
  spawn(command, args, { env: options.env }) as unknown as ChildLike;

/**
 * 本模块所在目录：编译产物（CommonJS）下用 `__dirname`；vitest 以 ESM 执行时 `__dirname` 不存在，
 * 捕获 ReferenceError 后回退 `process.cwd()`（单测/本地运行时 cwd 即包根）。
 */
function moduleDir(): string {
  try {
    if (typeof __dirname === 'string' && __dirname !== '') return __dirname;
  } catch {
    /* ESM 语境无 __dirname */
  }
  return process.cwd();
}

/**
 * 包内驱动脚本定位：显式值优先；否则自 `dist/`（或 `src/`、cwd）逐层上溯找
 * `driver/preset-driver.mjs`，并兼顾 monorepo 根执行时的 `packages/engine-bridge/driver/...`。
 */
export function resolveDriverEntry(explicit?: string): string | undefined {
  const trimmed = (explicit ?? '').trim();
  if (trimmed !== '') return trimmed;
  const relative = path.join('driver', 'preset-driver.mjs');
  let dir = moduleDir();
  for (let i = 0; i < 6; i += 1) {
    const candidates = [path.join(dir, relative), path.join(dir, 'packages', 'engine-bridge', relative)];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** 薄驱动子进程客户端：一次 mount ＝ 一次进程内引擎引导（rc.3 形态，无凭据）。 */
export function createDriverPresetClient(config: BridgePresetConfig, deps: PresetChannelDeps = {}): PresetClient {
  const spawnImpl = deps.spawnImpl ?? defaultSpawn;
  const nodeBin = (deps.nodeBin ?? process.execPath).trim() || process.execPath;

  return {
    kind: 'driver-subprocess',
    async mount(request: PresetRequest): Promise<PresetMountOutcome> {
      const driverEntry = resolveDriverEntry(deps.driverEntry ?? config.driverEntry);
      // 显式指定但不存在同样按未定位处理：宁可回 failed，也不 spawn 一个必然 ENOENT 的命令。
      if (driverEntry === undefined || !existsSync(driverEntry)) {
        return {
          mounted: false,
          status: 'failed',
          presetId: request.presetId,
          detail: '未定位到 driver/preset-driver.mjs（可用 DSH_PRESET_DRIVER 指定）',
        };
      }
      const args = [
        driverEntry,
        '--runtime',
        config.runtimeDir,
        '--profile',
        config.profile,
        '--session',
        request.sessionId,
        '--preset',
        request.presetId,
        '--timeout-ms',
        String(config.timeoutMs),
      ];
      if (request.resume === true) args.push('--resume');
      if ((config.home ?? '').trim() !== '') args.push('--home', config.home as string);
      if ((request.cwd ?? '').trim() !== '') args.push('--cwd', request.cwd as string);

      // 凭据隔离：装载通道不跑模型推理，显式清空模型 key；驱动内只注册进程内 stub provider。
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        DEEPSEEK_API_KEY: '',
        DSH_TELEMETRY_DISABLED: '1',
      };
      if ((config.home ?? '').trim() !== '') env.DSH_HOME = config.home as string;

      const startedAt = Date.now();
      return await new Promise<PresetMountOutcome>((resolve) => {
        let stdout = '';
        let stderr = '';
        let settled = false;
        let timedOut = false;

        const finish = (outcome: PresetMountOutcome): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(outcome);
        };

        const child = spawnImpl(nodeBin, args, { env });
        const timer = setTimeout(() => {
          timedOut = true;
          try {
            child.kill('SIGKILL');
          } catch {
            /* 已退出则忽略 */
          }
        }, config.timeoutMs);

        child.stdout.on('data', (chunk) => {
          stdout += String(chunk);
        });
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('error', (error) => {
          finish({
            mounted: false,
            status: 'failed',
            presetId: request.presetId,
            detail: `薄驱动启动失败：${error.message}`,
            durationMs: Date.now() - startedAt,
          });
        });
        child.on('close', (code) => {
          const parsed = parseDriverResult(stdout);
          if (parsed !== undefined && parsed.ok === true) {
            finish({
              mounted: true,
              status: 'mounted',
              sessionId: request.sessionId,
              presetId: String(parsed.resolvedPresetId ?? request.presetId),
              headerAgentPreset: parsed.headerAgentPreset === null ? null : String(parsed.headerAgentPreset ?? ''),
              verifiedBy: parsed.verifiedBy === 'handle' ? 'handle' : 'header',
              durationMs: Date.now() - startedAt,
            });
            return;
          }
          const detail =
            parsed !== undefined && parsed.error !== undefined
              ? String((parsed.error as { message?: string }).message ?? JSON.stringify(parsed.error)).slice(0, 300)
              : stderr.trim().slice(-300) || `薄驱动退出码 ${String(code)}`;
          finish({
            mounted: false,
            status: 'failed',
            presetId: request.presetId,
            detail: timedOut ? `薄驱动超时（${String(config.timeoutMs)}ms）：${detail}` : detail,
            durationMs: Date.now() - startedAt,
          });
        });
      });
    },
  };
}

/** 取 stdout 最后一行 JSON（驱动可能先输出引导日志）。 */
export function parseDriverResult(stdout: string): Record<string, unknown> | undefined {
  const lines = stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] as string;
    if (!line.startsWith('{')) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === 'object' && parsed !== null) return parsed as Record<string, unknown>;
    } catch {
      /* 继续向上找 */
    }
  }
  return undefined;
}

/**
 * 预设通道门面：dormant / unwired / mounted / failed 四态。
 * 装载失败只 warn 不阻断（说明书 :776、基线 §12.5：预设装载失败不得杀死引擎/请求）。
 */
export class PresetChannel {
  private readonly config: BridgePresetConfig | undefined;
  private readonly deps: PresetChannelDeps;
  private readonly channelMode: EngineChannelMode;
  private cachedClient: PresetClient | undefined;
  private dormantLogged = false;
  private unwiredLogged = false;

  constructor(config: BridgePresetConfig | undefined, deps: PresetChannelDeps = {}) {
    this.config = config;
    this.deps = deps;
    this.channelMode = deps.channelMode === 'sdk-host' ? 'sdk-host' : 'legacy-headless';
  }

  get enabled(): boolean {
    return this.config?.enabled === true;
  }

  get wired(): boolean {
    return this.enabled && (this.config?.runtimeDir ?? '').trim() !== '' && (this.config?.profile ?? '').trim() !== '';
  }

  /** 未接线原因（不含任何令牌/凭据信息）。 */
  unwiredReason(): string | undefined {
    if (!this.enabled) return 'DSH_PRESET_ENABLED 未启用';
    const missing: string[] = [];
    if ((this.config?.runtimeDir ?? '').trim() === '') missing.push('DSH_RUNTIME_DIR');
    if ((this.config?.profile ?? '').trim() === '') missing.push('DSH_PRESET_PROFILE');
    return missing.length === 0 ? undefined : `缺 ${missing.join('、')}`;
  }

  /** 启动期一次性状态行（dormant 时只留一行日志，不触碰引擎）。 */
  logStartupState(): void {
    if (!this.enabled) {
      this.deps.log?.('[bridge] 预设装载通道休眠（DSH_PRESET_ENABLED 未启用）');
      return;
    }
    if (!this.wired) {
      this.deps.warn?.(`[bridge] 预设装载通道已启用但未接线：${this.unwiredReason() ?? '未知'}`);
      return;
    }
    this.deps.log?.(
      `[bridge] 预设装载通道已接线（profile=${this.config?.profile ?? ''}，薄驱动 agents.create/resume + agentPresets.mount）`,
    );
  }

  /**
   * 装载（或续接）一个预设会话。dormant / unwired 一律返回未装载并留痕，不抛错；
   * 驱动失败同样降级为 failed 结果，由调用方决定是否记审计。
   */
  async ensure(request: PresetRequest): Promise<PresetMountOutcome> {
    // B30-I42：平台 id（agt_/ps_ 前缀）不传给引擎 mount。SDK 形态下装载通道本就是死的，
    // 平台 preset 的生效路径是 I37b 解析 → 进程级 patch 渲染；这里只留一条可 grep 的跳过日志，
    // 返回值如实标 `mounted:false`，绝不伪造成 `mounted:true`。
    if (PLATFORM_PRESET_ID_RE.test(request.presetId)) {
      this.deps.log?.(`[bridge-preset] mount=skipped reason=platform-id value=${request.presetId}`);
      return { mounted: false, status: 'skipped', presetId: request.presetId, detail: 'platform-id' };
    }
    if (!this.enabled) {
      if (!this.dormantLogged) {
        this.dormantLogged = true;
        this.deps.log?.('[bridge] 预设装载通道休眠，忽略 agentPreset 请求（DSH_PRESET_ENABLED 未启用）');
      }
      return { mounted: false, status: 'dormant', presetId: request.presetId };
    }
    if (!PRESET_ID_RE.test(request.presetId)) {
      return { mounted: false, status: 'failed', presetId: request.presetId, detail: 'INVALID_PRESET_ID' };
    }
    if (!this.wired || this.config === undefined) {
      if (!this.unwiredLogged) {
        this.unwiredLogged = true;
        this.deps.warn?.(`[bridge] 预设装载通道未接线，忽略 agentPreset=${request.presetId}：${this.unwiredReason() ?? '未知'}`);
      }
      return { mounted: false, status: 'unwired', presetId: request.presetId, detail: this.unwiredReason() };
    }

    const client = this.client();
    try {
      const outcome = await client.mount(request);
      // 防御性回退：调用方按新建装载、但引擎侧该会话已持久化时，改走 agents.resume 再试一次。
      if (!outcome.mounted && request.resume !== true && isSessionExistsDetail(outcome.detail)) {
        this.deps.log?.(
          `[bridge] 会话已存在，预设装载改走续接（agents.resume）：session=${request.sessionId}`,
        );
        const resumed = await client.mount({ ...request, resume: true });
        if (resumed.mounted) return resumed;
        return {
          ...resumed,
          detail: `${outcome.detail ?? outcome.status} | resume 重试：${resumed.detail ?? resumed.status}`,
        };
      }
      if (!outcome.mounted) {
        this.deps.warn?.(
          `[bridge] 预设装载未成功（session=${request.sessionId} preset=${request.presetId}）：${outcome.detail ?? outcome.status}`,
        );
      }
      return outcome;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.deps.warn?.(`[bridge] 预设装载异常降级（session=${request.sessionId}）：${detail}`);
      return { mounted: false, status: 'failed', presetId: request.presetId, detail };
    }
  }

  /**
   * turn 分叉判定（20 批主线）：只在「会话带预设 id」时接管 turn。
   * 通道休眠/未接线/驱动缺失一律 `unavailable`（附可读原因），由 runner 直接下发 error 终态。
   */
  turnCommand(request: PresetTurnRequest): PresetTurnDecision {
    const presetId = (request.presetId ?? '').trim();
    if (presetId === '') {
      // 无预设会话：SDK 常驻 base 进程为主路径；legacy 回退开关下保持改造前的 headless one-shot。
      return this.channelMode === 'legacy-headless'
        ? { kind: 'headless' }
        : { kind: 'sdk-host' };
    }
    if (!this.enabled) {
      return {
        kind: 'unavailable',
        code: 'PRESET_TURN_UNAVAILABLE',
        message:
          `会话 ${request.sessionId} 带预设 ${presetId}，但预设装载通道休眠（DSH_PRESET_ENABLED 未启用）；` +
          'headless one-shot 通道拒绝预设会话（rc.3 dsh-headless/lib/index.js:223），故不回退',
      };
    }
    if (!PRESET_ID_RE.test(presetId)) {
      return { kind: 'unavailable', code: 'INVALID_PRESET_ID', message: `agentPreset 含非法字符: ${presetId}` };
    }
    if (!this.wired || this.config === undefined) {
      return {
        kind: 'unavailable',
        code: 'PRESET_TURN_UNWIRED',
        message: `预设 turn 通道未接线：${this.unwiredReason() ?? '未知'}`,
      };
    }
    const driverEntry = resolveDriverEntry(this.deps.driverEntry ?? this.config.driverEntry);
    if (driverEntry === undefined || !existsSync(driverEntry)) {
      return {
        kind: 'unavailable',
        code: 'PRESET_DRIVER_MISSING',
        message: '未定位到 driver/preset-driver.mjs（可用 DSH_PRESET_DRIVER 指定）',
      };
    }

    const nodeBin = (this.deps.nodeBin ?? process.execPath).trim() || process.execPath;
    const argv = [
      driverEntry,
      '--mode',
      'turn',
      '--runtime',
      this.config.runtimeDir,
      '--profile',
      this.config.profile,
      '--session',
      request.sessionId,
      '--preset',
      presetId,
      // turn 恒为续接：会话已由装载通道在引擎侧持久化（agents.create），每轮冷读 resume 续跑。
      '--resume',
      '--timeout-ms',
      String(this.config.timeoutMs),
    ];
    if ((this.config.home ?? '').trim() !== '') argv.push('--home', this.config.home as string);
    if ((request.cwd ?? '').trim() !== '') argv.push('--cwd', request.cwd);

    // 与装载通道同一凭据口径：显式清空模型 key（本通道用进程内 stub provider，不跑真实推理）。
    const env: NodeJS.ProcessEnv = {
      ...request.env,
      DEEPSEEK_API_KEY: '',
      DSH_TELEMETRY_DISABLED: '1',
    };
    if ((this.config.home ?? '').trim() !== '') env.DSH_HOME = this.config.home as string;

    return { kind: 'preset', command: { file: nodeBin, argv, env } };
  }

  private client(): PresetClient {
    if (this.deps.client !== undefined) return this.deps.client;
    if (this.cachedClient === undefined && this.config !== undefined) {
      this.cachedClient = createDriverPresetClient(this.config, this.deps);
    }
    if (this.cachedClient === undefined) {
      // 理论不可达（wired 已保证 config 存在）；兜底为失败态而非抛错。
      return {
        kind: 'unavailable',
        async mount(request: PresetRequest): Promise<PresetMountOutcome> {
          return { mounted: false, status: 'failed', presetId: request.presetId, detail: '预设通道未配置' };
        },
      };
    }
    return this.cachedClient;
  }
}
