import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * 桌面壳配置（P0 可演示版）。
 *
 * 口径：三形态（本机 / 云主机 / 局域网远程）共用一套代码，差异只走配置 + 环境变量，
 * 不做环境分支，不硬编码 IP/绝对路径。
 *
 * 解析优先级（后层覆盖前层）：
 *   1) config/desktop.default.env（仓库内提交形态，仅回环地址与相对路径）
 *   2) desktop.local.env（未跟踪，匹配根 .gitignore 的 *.local.env 规则）
 *   3) 进程环境变量 DSH_DESKTOP_*（最高优先级）
 *
 * 凭据不进本模块、不落日志；自管子进程所需凭据由外部启动器脚本自行注入。
 */

export interface CoreSpawnConfig {
  /** 仓库根目录（解析子进程入口与日志目录用），可用 DSH_DESKTOP_REPO_ROOT 覆盖 */
  repoRoot: string;
  /** Node 可执行文件路径；留空表示按 PATH 查找 node */
  nodePath: string;
  /** platform-core 入口脚本（相对 repoRoot 或绝对路径），回退直拉模式使用 */
  entry: string;
  /** 壳自拉子进程监听地址（只用于壳自己拉起的实例；不影响别人已在跑的服务） */
  host: string;
  port: number;
  /** 子进程 stdout/stderr 日志目录（相对 repoRoot 或绝对路径） */
  logDir: string;
  /** 外部启动器脚本（相对 repoRoot 或绝对路径）；空串 = 脚本不存在/未配置，走直拉近回退 */
  launcherCmd: string;
}

/**
 * 本地形态引擎段：壳自管「engine-bridge + platform-core」整条本地实验栈。
 * 仅开发态成立；打包态安装包内不含引擎本体与仓库树，整段被强制置为禁用（见 loadConfig）。
 * 所有相对路径相对 repoRoot 解析；日志/工作区/临时目录落在 .tmp 或用户目录，不写被跟踪路径。
 */
export interface LocalEngineConfig {
  /** 是否启用本地形态自管栈；false = 与既有行为完全一致，不拉起桥/门面 */
  enabled: boolean;
  /** 自管实例监听地址（只影响壳自己拉起的实例；不改变外部实例） */
  host: string;
  /** engine-bridge 端口（默认 8102，避开并行联调占用的 8101） */
  bridgePort: number;
  /** platform-core 端口（默认 3112，避开并行联调占用的 3111） */
  platformPort: number;
  /** Node 可执行文件路径；留空回退 coreSpawn.nodePath，再留空按 PATH 查找 node */
  nodePath: string;
  /** engine-bridge 入口脚本（相对 repoRoot 或绝对路径） */
  bridgeEntry: string;
  /** platform-core 入口脚本（相对 repoRoot 或绝对路径） */
  platformEntry: string;
  /** 本机便携 dsh 运行时根目录（相对 repoRoot 或绝对路径）；bin.js 与 patch.yml 在其下 */
  runtimeRoot: string;
  /** dsh 主目录（DSH_HOME，相对 repoRoot 或绝对路径） */
  dshHome: string;
  /** 子进程隔离临时目录（TEMP/TMP/TMPDIR，相对 repoRoot 或绝对路径） */
  runtimeTmp: string;
  /** 引擎工作区根目录（相对 repoRoot 或绝对路径） */
  workspaceDir: string;
  /** 本地存档仓库目录（相对 repoRoot 或绝对路径） */
  archiveDir: string;
  /** 自管桥/门面 stdout/stderr 日志目录（相对 repoRoot 或绝对路径） */
  logDir: string;
  /** 本机回环联调占位内部令牌（非密钥；仅本机 loopback 使用） */
  token: string;
}

export interface ShellConfig {
  /** 门户地址（LibreChat 二开门户），壳只做轻外壳承载，不自研会话 UI */
  portalUrl: string;
  /** platform-core 健康检查地址 */
  coreUrl: string;
  healthPath: string;
  /** 是否由壳负责拉起/停止 platform-core；false = 只连接外部已在跑的实例，绝不替别人启动 */
  autoStartCore: boolean;
  /** 自检模式：主进程打印窗口 URL、加载结果、healthz 探测、子进程 PID 后自动退出 */
  smoke: boolean;
  pollIntervalMs: number;
  readyTimeoutMs: number;
  /** 是否打包态（electron-builder 产物内运行）；开发态恒为 false */
  packaged: boolean;
  /** 打包态用户目录（app.getPath('userData')）；开发态为空串 */
  userDataDir: string;
  coreSpawn: CoreSpawnConfig;
  /** 本地形态引擎段（bridge + platform-core 自管栈）；打包态强制禁用 */
  localEngine: LocalEngineConfig;
}

/** 默认配置文件（提交形态）相对 packageDir 的位置 */
export const DEFAULT_CONFIG_FILE = path.join('config', 'desktop.default.env');
/** 未跟踪本地覆盖文件相对 packageDir 的位置（遵循 *.local.env 规则） */
export const LOCAL_ENV_FILE = 'desktop.local.env';

/** 代码内置兜底值：仅在默认配置文件缺失时使用，与 config/desktop.default.env 保持同口径 */
const CODE_DEFAULTS = {
  DSH_DESKTOP_PORTAL_URL: 'http://127.0.0.1:3080',
  DSH_DESKTOP_CORE_URL: 'http://127.0.0.1:3100',
  DSH_DESKTOP_HEALTH_PATH: '/healthz',
  DSH_DESKTOP_AUTO_START_CORE: 'false',
  DSH_DESKTOP_POLL_INTERVAL_MS: '1000',
  DSH_DESKTOP_READY_TIMEOUT_MS: '30000',
  DSH_DESKTOP_LAUNCHER_CMD: '.tmp/start-platform-local-dsh.ps1',
  DSH_DESKTOP_NODE_PATH: '',
  DSH_DESKTOP_CORE_ENTRY: 'packages/platform-core/dist/main.js',
  DSH_DESKTOP_CORE_HOST: '127.0.0.1',
  DSH_DESKTOP_CORE_PORT: '3110',
  DSH_DESKTOP_LOG_DIR: '.tmp/desktop-shell/core',
  // 本地形态引擎段默认值：enabled=false，不配置时行为与现状一致；端口取非冲突默认值 8102/3112
  DSH_DESKTOP_LOCAL_ENGINE_ENABLED: 'false',
  DSH_DESKTOP_LOCAL_ENGINE_HOST: '127.0.0.1',
  DSH_DESKTOP_LOCAL_ENGINE_BRIDGE_PORT: '8102',
  DSH_DESKTOP_LOCAL_ENGINE_PLATFORM_PORT: '3112',
  DSH_DESKTOP_LOCAL_ENGINE_NODE_PATH: '',
  DSH_DESKTOP_LOCAL_ENGINE_BRIDGE_ENTRY: 'packages/engine-bridge/dist/main.js',
  DSH_DESKTOP_LOCAL_ENGINE_PLATFORM_ENTRY: 'packages/platform-core/dist/main.js',
  DSH_DESKTOP_LOCAL_ENGINE_RUNTIME_ROOT: 'runtime/dsh',
  DSH_DESKTOP_LOCAL_ENGINE_DSH_HOME: 'runtime/.dsh-home',
  DSH_DESKTOP_LOCAL_ENGINE_RUNTIME_TMP: 'runtime/.tmp',
  DSH_DESKTOP_LOCAL_ENGINE_WORKSPACE_DIR: '.tmp/desktop-shell/local-engine/workspace',
  DSH_DESKTOP_LOCAL_ENGINE_ARCHIVE_DIR: '.tmp/desktop-shell/local-engine/archive-store',
  DSH_DESKTOP_LOCAL_ENGINE_LOG_DIR: '.tmp/desktop-shell/local-engine',
  DSH_DESKTOP_LOCAL_ENGINE_TOKEN: 'dsh-local-placeholder',
};

const BOOLEAN_TRUE = new Set(['1', 'true', 'yes', 'on']);

/** 去除首尾空白与成对引号（String.trim 不支持字符参数）。 */
function stripQuotes(value: string): string {
  return value.trim().replace(/^["']|["']$/g, '');
}

export function toBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  return BOOLEAN_TRUE.has(raw.trim().toLowerCase());
}

export function toInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** 解析 KEY=VALUE 形式的 env 文件；注释行与空行跳过；值去引号。不做任何回显。 */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = stripQuotes(trimmed.slice(idx + 1));
    if (key) out[key] = value;
  }
  return out;
}

function readEnvFileSafe(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};
  return parseEnvFile(readFileSync(filePath, 'utf8'));
}

function resolveRepoRoot(packageDir: string, explicit: string | undefined): string {
  if (explicit && explicit.trim()) return path.resolve(explicit.trim());
  // packages/desktop → packages → 仓库根
  return path.resolve(packageDir, '..', '..');
}

export interface LoadConfigOptions {
  packageDir: string;
  env: NodeJS.ProcessEnv;
  argv?: string[];
  /** 打包态标识（来自 app.isPackaged）；缺省 false（开发态），既有单测不传即保持现状 */
  packaged?: boolean;
  /** 打包态用户目录（app.getPath('userData')）；打包态本地覆盖 env 文件落在此目录 */
  userDataDir?: string;
}

export function loadConfig(options: LoadConfigOptions): ShellConfig {
  const { packageDir, env } = options;
  const argv = options.argv ?? [];
  const packaged = options.packaged === true;
  const userDataDir = (options.userDataDir ?? '').trim();

  const fileEnv = readEnvFileSafe(path.join(packageDir, DEFAULT_CONFIG_FILE));
  // 开发态本地覆盖文件在包目录下（未跟踪）；打包态安装目录只读且不含 local.env，
  // 本地覆盖改读用户目录，部署方把 desktop.local.env 放到用户目录即可改门户/服务地址。
  const localEnvFile = packaged
    ? path.join(userDataDir, LOCAL_ENV_FILE)
    : path.join(packageDir, LOCAL_ENV_FILE);
  const localEnv = readEnvFileSafe(localEnvFile);

  /** 进程环境变量 > 本地未跟踪 env 文件 > 提交默认文件 > 代码兜底 */
  const pick = (key: string, fallback: string): string => {
    const fromEnv = env[key];
    if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
    const fromLocal = localEnv[key];
    if (fromLocal !== undefined) return fromLocal;
    const fromFile = fileEnv[key];
    if (fromFile !== undefined) return fromFile;
    return fallback;
  };

  // 开发态：repoRoot 由 packageDir 上溯两级（或 DSH_DESKTOP_REPO_ROOT 显式覆盖）；
  // 打包态：仓库树不进安装包，repoRoot 退化为用户目录占位，自管引擎入口默认不可用（P1 不打包引擎本体）。
  const repoRoot = packaged ? userDataDir : resolveRepoRoot(packageDir, pick('DSH_DESKTOP_REPO_ROOT', ''));
  const smokeArg = argv.includes('--smoke');

  const portalUrl = pick('DSH_DESKTOP_PORTAL_URL', CODE_DEFAULTS.DSH_DESKTOP_PORTAL_URL).replace(/\/+$/, '');
  const coreUrl = pick('DSH_DESKTOP_CORE_URL', CODE_DEFAULTS.DSH_DESKTOP_CORE_URL).replace(/\/+$/, '');

  // 打包态强制不自管引擎：安装包内不含 dsh 引擎本体与仓库工作区，拉起入口一律置空；
  // 门户/服务地址仍可由默认文件、用户目录 local.env、DSH_DESKTOP_* 环境变量三层覆盖。
  const autoStartCore = packaged
    ? false
    : toBool(pick('DSH_DESKTOP_AUTO_START_CORE', 'false'), false);

  return {
    portalUrl,
    coreUrl,
    healthPath: pick('DSH_DESKTOP_HEALTH_PATH', CODE_DEFAULTS.DSH_DESKTOP_HEALTH_PATH),
    autoStartCore,
    smoke: smokeArg || toBool(pick('DSH_DESKTOP_SMOKE', ''), false),
    pollIntervalMs: toInt(pick('DSH_DESKTOP_POLL_INTERVAL_MS', '1000'), 1000),
    readyTimeoutMs: toInt(pick('DSH_DESKTOP_READY_TIMEOUT_MS', '30000'), 30000),
    packaged,
    userDataDir,
    coreSpawn: {
      repoRoot,
      nodePath: packaged ? '' : pick('DSH_DESKTOP_NODE_PATH', ''),
      entry: packaged ? '' : pick('DSH_DESKTOP_CORE_ENTRY', CODE_DEFAULTS.DSH_DESKTOP_CORE_ENTRY),
      host: pick('DSH_DESKTOP_CORE_HOST', CODE_DEFAULTS.DSH_DESKTOP_CORE_HOST),
      port: toInt(pick('DSH_DESKTOP_CORE_PORT', '3110'), 3110),
      logDir: packaged ? path.join(userDataDir, 'logs', 'core') : pick('DSH_DESKTOP_LOG_DIR', CODE_DEFAULTS.DSH_DESKTOP_LOG_DIR),
      launcherCmd: packaged ? '' : pick('DSH_DESKTOP_LAUNCHER_CMD', CODE_DEFAULTS.DSH_DESKTOP_LAUNCHER_CMD),
    },
    localEngine: {
      // 打包态强制禁用本地引擎自管栈：安装包内不含 dsh 引擎本体、便携运行时与仓库工作区。
      enabled: packaged ? false : toBool(pick('DSH_DESKTOP_LOCAL_ENGINE_ENABLED', 'false'), false),
      host: pick('DSH_DESKTOP_LOCAL_ENGINE_HOST', CODE_DEFAULTS.DSH_DESKTOP_LOCAL_ENGINE_HOST),
      bridgePort: toInt(pick('DSH_DESKTOP_LOCAL_ENGINE_BRIDGE_PORT', '8102'), 8102),
      platformPort: toInt(pick('DSH_DESKTOP_LOCAL_ENGINE_PLATFORM_PORT', '3112'), 3112),
      nodePath: packaged ? '' : pick('DSH_DESKTOP_LOCAL_ENGINE_NODE_PATH', ''),
      bridgeEntry: packaged ? '' : pick('DSH_DESKTOP_LOCAL_ENGINE_BRIDGE_ENTRY', CODE_DEFAULTS.DSH_DESKTOP_LOCAL_ENGINE_BRIDGE_ENTRY),
      platformEntry: packaged ? '' : pick('DSH_DESKTOP_LOCAL_ENGINE_PLATFORM_ENTRY', CODE_DEFAULTS.DSH_DESKTOP_LOCAL_ENGINE_PLATFORM_ENTRY),
      runtimeRoot: packaged ? '' : pick('DSH_DESKTOP_LOCAL_ENGINE_RUNTIME_ROOT', CODE_DEFAULTS.DSH_DESKTOP_LOCAL_ENGINE_RUNTIME_ROOT),
      dshHome: packaged
        ? path.join(userDataDir, '.dsh-home')
        : pick('DSH_DESKTOP_LOCAL_ENGINE_DSH_HOME', CODE_DEFAULTS.DSH_DESKTOP_LOCAL_ENGINE_DSH_HOME),
      runtimeTmp: packaged
        ? path.join(userDataDir, 'tmp')
        : pick('DSH_DESKTOP_LOCAL_ENGINE_RUNTIME_TMP', CODE_DEFAULTS.DSH_DESKTOP_LOCAL_ENGINE_RUNTIME_TMP),
      workspaceDir: packaged
        ? path.join(userDataDir, 'workspace')
        : pick('DSH_DESKTOP_LOCAL_ENGINE_WORKSPACE_DIR', CODE_DEFAULTS.DSH_DESKTOP_LOCAL_ENGINE_WORKSPACE_DIR),
      archiveDir: packaged
        ? path.join(userDataDir, 'archive-store')
        : pick('DSH_DESKTOP_LOCAL_ENGINE_ARCHIVE_DIR', CODE_DEFAULTS.DSH_DESKTOP_LOCAL_ENGINE_ARCHIVE_DIR),
      logDir: packaged
        ? path.join(userDataDir, 'logs', 'local-engine')
        : pick('DSH_DESKTOP_LOCAL_ENGINE_LOG_DIR', CODE_DEFAULTS.DSH_DESKTOP_LOCAL_ENGINE_LOG_DIR),
      token: pick('DSH_DESKTOP_LOCAL_ENGINE_TOKEN', CODE_DEFAULTS.DSH_DESKTOP_LOCAL_ENGINE_TOKEN),
    },
  };
}
