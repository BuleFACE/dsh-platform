import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { LocalEngineConfig } from './config.js';
import { parseEnvFile } from './config.js';

/**
 * 本地形态引擎栈的路径解析与环境变量组装（纯逻辑，可单测）。
 *
 * 口径与 scripts/local-engine/start.ps1 的 env 契约保持一致（该脚本为只读参考，
 * 其 8101/3111 端口写死且被并行任务占用，故壳侧按本模块集中组装、端口走配置）：
 *   platform-core(:platformPort, dsh-bridge/static) -> engine-bridge(:bridgePort) -> 本机便携 dsh
 *
 * 纪律：
 * - 凭据只从仓库 config/*.local.env 运行时读入子进程环境，本模块不回显、不写日志、不落被跟踪文件；
 * - 除下方显式列出的变量外，子进程继承壳进程基线环境；临时目录隔离到 runtimeTmp，避免 spill EPERM；
 * - 所有路径在此模块一次性解析为绝对路径，进程管理模块不再散落硬编码。
 */

/** 解析后的绝对路径与运行参数（进程管理模块消费）。 */
export interface ResolvedLocalEngine {
  repoRoot: string;
  host: string;
  bridgePort: number;
  platformPort: number;
  /** Node 可执行文件（绝对路径或 'node' 按 PATH 查找） */
  nodeExe: string;
  /** node 所在目录（用于子进程 PATH 前置；nodeExe='node' 时为 null） */
  nodeDir: string | null;
  bridgeEntryAbs: string;
  platformEntryAbs: string;
  binJsAbs: string;
  patchYmlAbs: string;
  dshHomeAbs: string;
  runtimeTmpAbs: string;
  workspaceAbs: string;
  archiveAbs: string;
  logDirAbs: string;
  token: string;
}

/** 运行时注入子进程的凭据（值不进日志）。 */
export interface EngineCredentials {
  /** engine-bridge 拉起 dsh 所需模型提供方密钥（DOUBAO_API_KEY） */
  doubaoApiKey: string;
  /** 可选：审计管理员令牌（DSH__AUDIT__ADMINTOKEN），缺失则不注入 */
  adminToken: string;
}

/** 相对 repoRoot 解析为绝对路径；绝对路径原样返回。 */
function resolveAbs(repoRoot: string, raw: string): string {
  const trimmed = raw.trim();
  return path.isAbsolute(trimmed) ? trimmed : path.join(repoRoot, trimmed);
}

/**
 * 解析本地引擎配置为绝对路径与运行参数。
 * @param cfg 壳配置本地引擎段
 * @param repoRoot 仓库根（coreSpawn.repoRoot）
 * @param fallbackNodePath coreSpawn.nodePath 兜底（本地段未单独配置 Node 路径时回退）
 */
export function resolveLocalEngine(
  cfg: LocalEngineConfig,
  repoRoot: string,
  fallbackNodePath: string,
): ResolvedLocalEngine {
  const nodeRaw = (cfg.nodePath.trim() || fallbackNodePath.trim()).trim();
  const nodeExe = nodeRaw === '' ? 'node' : resolveAbs(repoRoot, nodeRaw);
  const nodeDir = nodeExe === 'node' ? null : path.dirname(nodeExe);

  const runtimeRootAbs = resolveAbs(repoRoot, cfg.runtimeRoot);
  return {
    repoRoot,
    host: cfg.host.trim() || '127.0.0.1',
    bridgePort: cfg.bridgePort,
    platformPort: cfg.platformPort,
    nodeExe,
    nodeDir,
    bridgeEntryAbs: resolveAbs(repoRoot, cfg.bridgeEntry),
    platformEntryAbs: resolveAbs(repoRoot, cfg.platformEntry),
    binJsAbs: path.join(runtimeRootAbs, 'lib', 'bin.js'),
    patchYmlAbs: path.join(runtimeRootAbs, 'config', 'patch.yml'),
    dshHomeAbs: resolveAbs(repoRoot, cfg.dshHome),
    runtimeTmpAbs: resolveAbs(repoRoot, cfg.runtimeTmp),
    workspaceAbs: resolveAbs(repoRoot, cfg.workspaceDir),
    archiveAbs: resolveAbs(repoRoot, cfg.archiveDir),
    logDirAbs: resolveAbs(repoRoot, cfg.logDir),
    token: cfg.token.trim(),
  };
}

/** 读取未跟踪的本地凭据文件；文件缺失或键缺失返回空串（不回显值）。 */
function readCredentialFile(repoRoot: string, fileName: string): Record<string, string> {
  const filePath = path.join(repoRoot, 'config', fileName);
  if (!existsSync(filePath)) return {};
  try {
    return parseEnvFile(readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

/** 从 config/engine.local.env 与 config/admin.local.env 读取运行时凭据；不记录值。 */
export function readEngineCredentials(repoRoot: string): EngineCredentials {
  const engine = readCredentialFile(repoRoot, 'engine.local.env');
  const admin = readCredentialFile(repoRoot, 'admin.local.env');
  return {
    doubaoApiKey: (engine.DOUBAO_API_KEY ?? '').trim(),
    adminToken: (admin.DSH__AUDIT__ADMINTOKEN ?? '').trim(),
  };
}

/** 子进程基线环境：继承壳进程，前置便携 node 目录，隔离临时目录到可写 runtimeTmp。 */
function baseChildEnv(resolved: ResolvedLocalEngine): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.TEMP = resolved.runtimeTmpAbs;
  env.TMP = resolved.runtimeTmpAbs;
  env.TMPDIR = resolved.runtimeTmpAbs;
  if (resolved.nodeDir) {
    env.Path = `${resolved.nodeDir};${env.Path ?? ''}`;
    env.PATH = env.Path;
  }
  return env;
}

/**
 * 组装 engine-bridge 子进程环境。
 * 链路：bridge -> 本机便携 dsh（DSH_BIN / DSH_BIN_ARGS / DSH_PATCH_PATH）。
 */
export function buildBridgeEnv(
  resolved: ResolvedLocalEngine,
  cred: EngineCredentials,
): NodeJS.ProcessEnv {
  const env = baseChildEnv(resolved);
  env.DSH_BRIDGE_PORT = String(resolved.bridgePort);
  env.DSH_BIN = resolved.nodeExe;
  // DSH_BIN_ARGS 为固定前缀参数（单元素命令、不做分词），入口脚本带引号原样传入
  env.DSH_BIN_ARGS = `"${resolved.binJsAbs}"`;
  env.DSH_PATCH_PATH = resolved.patchYmlAbs;
  env.DSH_WORKSPACE_ROOT = resolved.workspaceAbs;
  env.DSH_ARCHIVE_PLATFORM_URL = `http://127.0.0.1:${resolved.platformPort}`;
  env.DSH_ARCHIVE_INTERNAL_TOKEN = resolved.token;
  env.DSH_INTERNAL_TOKEN = resolved.token;
  env.DSH_HOME = resolved.dshHomeAbs;
  env.DSH_PERMISSION_MODE = 'workspace-write';
  env.DSH_BRIDGE_PASSTHROUGH_ENV = 'DSH_HOME,DSH_PERMISSION_MODE';
  if (cred.doubaoApiKey) {
    env.DOUBAO_API_KEY = cred.doubaoApiKey;
  }
  return env;
}

/**
 * 组装 platform-core 子进程环境。
 * 口径：resolver=static / adapter=dsh-bridge / baseUrl=桥地址；scheduler URL 显式置空，
 * 不回探任何调度器/VM 地址。
 */
export function buildPlatformEnv(
  resolved: ResolvedLocalEngine,
  cred: EngineCredentials,
): NodeJS.ProcessEnv {
  const env = baseChildEnv(resolved);
  env.DSH_ENV = 'local';
  env.DSH__SERVER__HOST = resolved.host;
  env.DSH__SERVER__PORT = String(resolved.platformPort);
  env.DSH__LOGGING__LEVEL = 'debug';
  env.DSH__ENGINE__ADAPTER = 'dsh-bridge';
  env.DSH__ENGINE__RESOLVER = 'static';
  env.DSH__ENGINE__BASEURL = `http://127.0.0.1:${resolved.bridgePort}`;
  // static 模式显式置空：不回探调度器
  env.DSH__ENGINE__SCHEDULERURL = '';
  env.DSH__ENGINE__WORKSPACEROOT = resolved.workspaceAbs;
  env.DSH__ARCHIVE__INTERNALTOKEN = resolved.token;
  env.DSH__ARCHIVE__STORE__LOCALPATH = resolved.archiveAbs;
  env.DSH__ARCHIVE__WORKSPACEROOT = resolved.workspaceAbs;
  env.DSH__ARCHIVE__STATEROOT = resolved.dshHomeAbs;
  env.DSH__FACADE__APIKEY = resolved.token;
  if (cred.adminToken) {
    env.DSH__AUDIT__ADMINTOKEN = cred.adminToken;
  }
  return env;
}
