/**
 * B31-I05：一层薄 git 执行器端口（I06/I07/I08 共用，不在各调用方各自 spawn）。
 *
 * 口径：
 * - 一律以参数数组 argv 调 `spawn`：不拼 shell、不用 `exec`、不开 `shell: true`；
 *   含空格 / 引号的路径与 URL 原样进 argv，由子进程按数组逐项接收。
 * - env 走白名单：只透传调用方显式给出的键 + 固定非密最小基线，不把全量
 *   `process.env`（含 DSH 凭据 / 令牌）继承给子进程。
 * - spawn 可注入（单测替换假进程）；缺省 `node:child_process.spawn`，进程细节不泄漏到调用方。
 * - **fail-closed**：任何失败一律抛 `VcsError`，不返回任何可被调用方当作
 *   “退回本地副本 / 裸仓继续跑”的降级值；错误消息经 `redact()` 去除 URL userinfo 与 token。
 * - 本条只暴露四个最小动作（cloneOrFetch / status / commit / push），不做完整 git 门面；
 *   凭据形态（credential helper / token 注入）归 I06/I07，本层不注入凭据、不做 LFS 封装。
 */
import { spawn as defaultSpawn, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';

// ---------- 错误码闭集 ----------

export const VCS_UNAVAILABLE = 'VCS_UNAVAILABLE';
export const VCS_AUTH_FAILED = 'VCS_AUTH_FAILED';
export const VCS_CONFLICT = 'VCS_CONFLICT';
export const VCS_TIMEOUT = 'VCS_TIMEOUT';
export const VCS_FAILED = 'VCS_FAILED';

export type VcsErrorCode =
  | typeof VCS_UNAVAILABLE
  | typeof VCS_AUTH_FAILED
  | typeof VCS_CONFLICT
  | typeof VCS_TIMEOUT
  | typeof VCS_FAILED;

/** 端口层唯一异常类型；调用方按 `code` 闭集分支，不得靠消息文本反推。 */
export class VcsError extends Error {
  readonly code: VcsErrorCode;
  readonly argv: readonly string[];

  constructor(code: VcsErrorCode, message: string, argv: readonly string[]) {
    super(message);
    this.name = 'VcsError';
    this.code = code;
    this.argv = [...argv];
  }
}

// ---------- 脱敏 ----------

/** `scheme://user:pass@host` / `scheme://user@host` → `scheme://***@host`。 */
const URL_USERINFO_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+)(?::([^/\s:@]+))?@/g;
/** 常见令牌形态（GitHub gh*_、Slack xox* 等长串）脱敏。 */
const TOKEN_RE = /\b(gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;

/** 去掉错误消息中的 URL userinfo 与 token 片段；非密文本原样保留。 */
export function redact(text: string): string {
  return text
    .replace(URL_USERINFO_RE, '$1***@')
    .replace(TOKEN_RE, '***token***');
}

// ---------- spawn 端口 ----------

/** 子进程最小面（便于单测注入假进程，不依赖 node ChildProcess 全类型）。 */
export interface GitChild {
  stdout: { on(event: 'data', listener: (chunk: Buffer | string) => void): void };
  stderr: { on(event: 'data', listener: (chunk: Buffer | string) => void): void };
  on(event: 'error', listener: (error: Error) => void): void;
  on(event: 'close', listener: (code: number | null, signal: string | null) => void): void;
  kill(signal?: string): void;
}

export type GitSpawn = (
  command: string,
  args: string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; stdio: ['pipe', 'pipe', 'pipe'] },
) => GitChild;

export interface GitRunOptions {
  /** 子进程工作目录（仓根）。 */
  cwd?: string;
  /** 超时 ms；缺省 30_000。 */
  timeoutMs?: number;
  /** 白名单环境变量：只透传这里显式给出的键（覆盖同名基线）；不继承全量 `process.env`。 */
  env?: Record<string, string | undefined>;
  /** 注入 spawn（单测用）；缺省 `node:child_process.spawn`。 */
  spawn?: GitSpawn;
}

export interface GitRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** 固定透传的非密基线变量：仅路径 / 家目录 / 终端区域，不含任何凭据类键。 */
const BASE_ENV_KEYS = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
] as const;

function buildEnv(explicit?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of BASE_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (explicit !== undefined) {
    for (const [key, value] of Object.entries(explicit)) {
      if (value === undefined) continue;
      env[key] = value;
    }
  }
  return env;
}

const defaultSpawnImpl: GitSpawn = (command, args, options) =>
  defaultSpawn(command, args, options as SpawnOptions) as unknown as GitChild;

const DEFAULT_TIMEOUT_MS = 30_000;
const GIT_BIN = 'git';

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------- 失败归因 ----------

const AUTH_RE =
  /\b401\b|\b403\b|permission denied|authentication failed|invalid credentials|could not read username|fatal: authentication/i;
const CONFLICT_RE =
  /non-fast-forward|non fast forward|rejected|fetch first|updates were rejected|needs (to be )?pulled|refuse to merge/i;
const UNAVAILABLE_RE =
  /could not resolve host|unable to access|connection refused|connection timed out|network is unreachable|host (is )?down|repository not found|couldn't connect|operation timed out|could not read from remote repository/i;

function classifyFailure(stderr: string, stdout: string): VcsErrorCode {
  const text = `${stderr}\n${stdout}`;
  if (AUTH_RE.test(text)) return VCS_AUTH_FAILED;
  if (CONFLICT_RE.test(text)) return VCS_CONFLICT;
  if (UNAVAILABLE_RE.test(text)) return VCS_UNAVAILABLE;
  return VCS_FAILED;
}

// ---------- 执行器 ----------

/**
 * 执行一条 git 命令（argv 数组，不拼 shell）。
 *
 * fail-closed：退出码非 0、spawn error、超时一律抛 `VcsError`；成功才返回 `GitRunResult`。
 * 不提供任何“失败但返回本地副本 / 空仓状态”之类的降级返回值。
 */
export async function runGit(args: readonly string[], opts: GitRunOptions = {}): Promise<GitRunResult> {
  const spawnImpl = opts.spawn ?? defaultSpawnImpl;
  const env = buildEnv(opts.env);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const argv = [...args];

  let child: GitChild;
  try {
    child = spawnImpl(GIT_BIN, argv, {
      cwd: opts.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw new VcsError(
      VCS_UNAVAILABLE,
      redact(`git 进程拉起失败：${describeError(error)}`),
      argv,
    );
  }

  let stdout = '';
  let stderr = '';
  let exitCode: number | null = null;
  let spawnError: Error | undefined;
  let timedOut = false;
  let settled = false;

  const wait = new Promise<void>((resolve) => {
    let timer: NodeJS.Timeout | null = null;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve();
    };

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (err) => {
      spawnError = err;
      finish();
    });
    child.on('close', (code) => {
      exitCode = code;
      finish();
    });

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill();
        } catch {
          /* 进程已退出，kill 失败忽略 */
        }
        finish();
      }, timeoutMs);
    }
  });

  await wait;

  if (timedOut) {
    throw new VcsError(
      VCS_TIMEOUT,
      redact(`git 超时（${timeoutMs}ms）未退出：${stderr || stdout || '无输出'}`),
      argv,
    );
  }
  if (spawnError !== undefined) {
    throw new VcsError(
      VCS_UNAVAILABLE,
      redact(`git 不可用：${describeError(spawnError)}`),
      argv,
    );
  }
  if (exitCode !== 0) {
    const code = classifyFailure(stderr, stdout);
    throw new VcsError(
      code,
      redact(`git 退出码 ${exitCode ?? 'null'}：${stderr || stdout || '无输出'}`),
      argv,
    );
  }
  return { exitCode: exitCode ?? 0, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() };
}

// ---------- 四个最小动作 ----------

export interface CloneOrFetchOptions extends GitRunOptions {
  /** 远端 URL（可内嵌凭据；错误消息会经 `redact` 脱敏）。 */
  url: string;
  /** 目标目录：已存在 → `fetch`（cwd=dir）；不存在 → `clone` 到 dir。 */
  dir: string;
  /** 检出的 ref（分支 / 标签）；clone 时经 `--branch` 传递。 */
  ref?: string;
  /** 浅克隆深度（可选，>0 才传 `--depth`）。 */
  depth?: number;
}

/**
 * 目录已存在则 fetch，否则 clone。不复用本地旧副本作成功结果——fetch 失败照样抛错。
 */
export async function cloneOrFetch(options: CloneOrFetchOptions): Promise<GitRunResult> {
  const { url, dir, ref, depth } = options;
  if (existsSync(dir)) {
    const args = ['fetch'];
    if (ref !== undefined) args.push('origin', ref);
    return runGit(args, { ...options, cwd: dir });
  }
  const args = ['clone'];
  if (typeof depth === 'number' && depth > 0) args.push('--depth', String(depth));
  if (ref !== undefined) args.push('--branch', ref);
  args.push(url, dir);
  return runGit(args, options);
}

/** 读工作区状态（porcelain）；原始 stdout 交调用方解析，本层不判定脏净。 */
export async function status(cwd: string, opts: GitRunOptions = {}): Promise<GitRunResult> {
  return runGit(['status', '--porcelain=v1', '--branch'], { ...opts, cwd });
}

export interface CommitOptions extends GitRunOptions {
  cwd: string;
  message: string;
  /** 暂存路径（相对仓根）；给空则只提交已入索引的变更。 */
  paths?: readonly string[];
}

/** 先 `add -- <paths>`（显式路径，不经通配），再 `commit -m <message>`。 */
export async function commit(options: CommitOptions): Promise<GitRunResult> {
  const { cwd, message, paths } = options;
  if (paths !== undefined && paths.length > 0) {
    await runGit(['add', '--', ...paths], { ...options, cwd });
  }
  return runGit(['commit', '-m', message], { ...options, cwd });
}

export interface PushOptions extends GitRunOptions {
  cwd: string;
  /** 远端名；缺省由 git 按上游配置解析。 */
  remote?: string;
  /** 推送分支；缺省由 git 按上游配置解析。 */
  branch?: string;
}

/** `git push [remote] [branch]`；非快进 / 被拒归 `VCS_CONFLICT`。 */
export async function push(options: PushOptions): Promise<GitRunResult> {
  const args = ['push'];
  if (options.remote !== undefined) args.push(options.remote);
  if (options.branch !== undefined) args.push(options.branch);
  return runGit(args, { ...options, cwd: options.cwd });
}
