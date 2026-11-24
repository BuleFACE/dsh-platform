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
  coreSpawn: CoreSpawnConfig;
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
}

export function loadConfig(options: LoadConfigOptions): ShellConfig {
  const { packageDir, env } = options;
  const argv = options.argv ?? [];

  const fileEnv = readEnvFileSafe(path.join(packageDir, DEFAULT_CONFIG_FILE));
  const localEnv = readEnvFileSafe(path.join(packageDir, LOCAL_ENV_FILE));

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

  const repoRoot = resolveRepoRoot(packageDir, pick('DSH_DESKTOP_REPO_ROOT', ''));
  const smokeArg = argv.includes('--smoke');

  const portalUrl = pick('DSH_DESKTOP_PORTAL_URL', CODE_DEFAULTS.DSH_DESKTOP_PORTAL_URL).replace(/\/+$/, '');
  const coreUrl = pick('DSH_DESKTOP_CORE_URL', CODE_DEFAULTS.DSH_DESKTOP_CORE_URL).replace(/\/+$/, '');

  return {
    portalUrl,
    coreUrl,
    healthPath: pick('DSH_DESKTOP_HEALTH_PATH', CODE_DEFAULTS.DSH_DESKTOP_HEALTH_PATH),
    autoStartCore: toBool(pick('DSH_DESKTOP_AUTO_START_CORE', 'false'), false),
    smoke: smokeArg || toBool(pick('DSH_DESKTOP_SMOKE', ''), false),
    pollIntervalMs: toInt(pick('DSH_DESKTOP_POLL_INTERVAL_MS', '1000'), 1000),
    readyTimeoutMs: toInt(pick('DSH_DESKTOP_READY_TIMEOUT_MS', '30000'), 30000),
    coreSpawn: {
      repoRoot,
      nodePath: pick('DSH_DESKTOP_NODE_PATH', ''),
      entry: pick('DSH_DESKTOP_CORE_ENTRY', CODE_DEFAULTS.DSH_DESKTOP_CORE_ENTRY),
      host: pick('DSH_DESKTOP_CORE_HOST', CODE_DEFAULTS.DSH_DESKTOP_CORE_HOST),
      port: toInt(pick('DSH_DESKTOP_CORE_PORT', '3110'), 3110),
      logDir: pick('DSH_DESKTOP_LOG_DIR', CODE_DEFAULTS.DSH_DESKTOP_LOG_DIR),
      launcherCmd: pick('DSH_DESKTOP_LAUNCHER_CMD', CODE_DEFAULTS.DSH_DESKTOP_LAUNCHER_CMD),
    },
  };
}
