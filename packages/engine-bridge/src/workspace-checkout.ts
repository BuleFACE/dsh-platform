/**
 * B31-I07：会话工作区物化（Gitea checkout 到 `<workspaceRoot>/<sid>/`，仓根 = 子进程 cwd）。
 *
 * 口径（基线 §8.4.3 / §8.5.3、R-41、BL-D09 / BL-C18；issue #214）：
 * - 形态三（云电脑 Pod）：会话目录即项目仓仓根，子进程 cwd 必须等于该仓根，不是其子目录。
 * - 未配 `DSH_WORKSPACE_REPO` → **不物化**，保持 B30 行为（只建目录），warn 一次；
 *   该边界在回执登记为 lite 边界。
 * - 已配 → 必须成功：clone / fetch / checkout 任一失败一律 fail-closed 抛 `VcsError`，
 *   不在空目录上继续跑会话；错误码复用 I05 端口闭集（`VCS_UNAVAILABLE` / `VCS_AUTH_FAILED` /
 *   `VCS_CONFLICT` / `VCS_TIMEOUT` / `VCS_FAILED`），本条不另造码表。
 * - 幂等：目录不存在 → 浅克隆；已有 `.git` 且 origin 匹配 → fetch 复用，**绝不 `reset --hard`、
 *   绝不丢弃工作树未提交 / 未推的改动**；origin 不匹配 → fail-closed，不在旧目录上硬塞副本。
 * - `work/ out/ in/` 三个会话产物目录经 `.git/info/exclude` 排除（幂等追加）；**不改仓内
 *   `.gitignore`**，避免产生不该有的 commit。
 *
 * 凭据纪律：令牌只用于组装带凭据的远端 URL，不进日志、不进错误消息（端口层 `redact()` 脱敏）；
 * env 解析在本模块内完成，不改 `config.ts`。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  VCS_FAILED,
  VcsError,
  cloneOrFetch,
  redact,
  runGit,
  type GitSpawn,
} from '@dsh/shared';

/** Gitea 基址缺省（Pod 内访问测试 VM）。 */
const DEFAULT_GITEA_BASE_URL = 'http://192.168.66.10:3300';

/** 需排除出 git 状态的会话产物目录（相对仓根，尾随斜杠对齐 git exclude 写法）。 */
const EXCLUDE_PATTERNS = ['work/', 'out/', 'in/'] as const;

/** 物化配置（全部来自进程环境；env 可注入以便单测）。 */
export interface WorkspaceCheckoutConfig {
  /** 目标仓 `<uid>/<repo>`；`null` = 未配置（lite 边界，保持 B30 只建目录行为）。 */
  readonly repoSlug: string | null;
  /** Gitea 基址（已去尾斜杠，含 scheme）。 */
  readonly baseUrl: string;
  /** 访问令牌；仅用于组装带凭据的远端 URL，不回显。 */
  readonly token: string;
}

/** 日志端口（缺省 `console.warn`；单测可注入收集）。 */
export interface CheckoutLogger {
  warn(message: string): void;
}

export interface CheckoutWorkspaceOptions {
  /** 会话目录（仓根候选）；= 子进程 cwd。 */
  cwd: string;
  /** 显式注入配置；缺省从进程环境解析。 */
  config?: WorkspaceCheckoutConfig;
  /** 注入 spawn（单测用）；缺省走 I05 端口缺省进程工厂。 */
  spawn?: GitSpawn;
  logger?: CheckoutLogger;
}

export interface CheckoutOutcome {
  /** `materialized`＝已 checkout 仓根；`lite`＝未配置，退回 B30 只建目录。 */
  mode: 'materialized' | 'lite';
  /** 仓根目录（= cwd）。 */
  cwd: string;
}

/**
 * 从进程环境解析物化配置。
 * - `DSH_WORKSPACE_REPO`：`<uid>/<repo>`；未设 / 空白 → `repoSlug = null`（lite）。
 * - `DSH_GITEA_BASE_URL`：缺省 `http://192.168.66.10:3300`。
 * - `DSH_GITEA_TOKEN`：访问令牌；空串时由 git 侧按鉴权失败归因（`VCS_AUTH_FAILED`）。
 */
export function resolveCheckoutConfig(env: NodeJS.ProcessEnv = process.env): WorkspaceCheckoutConfig {
  const slug = (env.DSH_WORKSPACE_REPO ?? '').trim();
  const baseUrl = (env.DSH_GITEA_BASE_URL ?? DEFAULT_GITEA_BASE_URL).trim().replace(/\/+$/, '');
  const token = (env.DSH_GITEA_TOKEN ?? '').trim();
  return { repoSlug: slug === '' ? null : slug, baseUrl, token };
}

/** 组装带凭据的克隆 / 拉取 URL：`scheme://oauth2:<token>@host/<slug>.git`。 */
function buildAuthenticatedUrl(cfg: WorkspaceCheckoutConfig): string {
  const bare = `${cfg.baseUrl}/${cfg.repoSlug ?? ''}.git`;
  if (cfg.token === '') return bare;
  return bare.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)/, `$1oauth2:${encodeURIComponent(cfg.token)}@`);
}

/** 归一化远端 URL 以便比对：去 scheme / userinfo / `.git` 后缀 / 尾斜杠，host 段小写。 */
function normalizeRemoteUrl(url: string): string {
  const noScheme = url.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
  const at = noScheme.indexOf('@');
  const noUser = at >= 0 ? noScheme.slice(at + 1) : noScheme;
  return noUser.replace(/\.git$/, '').replace(/\/+$/, '').toLowerCase();
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 校验既有仓的 origin 与目标仓一致；不一致 fail-closed，不在旧目录上硬塞副本。 */
async function assertRemoteMatches(cwd: string, expectedUrl: string, spawn?: GitSpawn): Promise<void> {
  let existingUrl: string;
  try {
    const result = await runGit(['remote', 'get-url', 'origin'], { cwd, spawn });
    existingUrl = result.stdout.trim();
  } catch (err) {
    throw new VcsError(VCS_FAILED, redact(`读取既有仓 origin 失败: ${describeError(err)}`), []);
  }
  if (normalizeRemoteUrl(existingUrl) !== normalizeRemoteUrl(expectedUrl)) {
    throw new VcsError(
      VCS_FAILED,
      '既有目录 origin 与目标仓不一致，拒绝在旧目录上物化（fail-closed）',
      [],
    );
  }
}

/** 幂等追加 `.git/info/exclude` 条目；已存在的模式不重复写，不碰仓内 `.gitignore`。 */
function ensureGitExclude(repoDir: string): void {
  const excludePath = path.join(repoDir, '.git', 'info', 'exclude');
  let existing = '';
  if (existsSync(excludePath)) existing = readFileSync(excludePath, 'utf8');
  const existingLines = existing.split(/\r?\n/);
  const missing = EXCLUDE_PATTERNS.filter((pattern) => !existingLines.includes(pattern));
  if (missing.length === 0) return;
  mkdirSync(path.dirname(excludePath), { recursive: true });
  const needsLineBreak = existing !== '' && !existing.endsWith('\n');
  appendFileSync(excludePath, `${needsLineBreak ? '\n' : ''}${missing.join('\n')}\n`);
}

// lite 边界的「warn 一次」标记：进程生命周期内只提示一行，避免每个会话重复刷日志。
let liteWarned = false;

/** 测试钩子：重置 lite 边界的 warn-once 标记。 */
export function __resetWorkspaceCheckoutWarned(): void {
  liteWarned = false;
}

/**
 * 物化会话工作区。
 *
 * @returns `{ mode: 'lite', cwd }` 未配置仓（B30 行为）；`{ mode: 'materialized', cwd }` 已 checkout。
 * @throws {VcsError} 已配仓但 clone / fetch / 远端校验失败；错误码走 I05 闭集，消息经脱敏。
 */
export async function checkoutWorkspace(options: CheckoutWorkspaceOptions): Promise<CheckoutOutcome> {
  const { cwd } = options;
  const cfg = options.config ?? resolveCheckoutConfig();
  const logger: CheckoutLogger = options.logger ?? { warn: (m) => console.warn(m) };

  // lite 边界：未配 DSH_WORKSPACE_REPO → 不物化，保持 B30 只建目录行为。
  if (cfg.repoSlug === null) {
    if (!liteWarned) {
      liteWarned = true;
      logger.warn('[bridge] DSH_WORKSPACE_REPO 未配置：工作区不物化，保持 B30 只建目录行为（lite 边界）');
    }
    return { mode: 'lite', cwd };
  }

  const expectedUrl = buildAuthenticatedUrl(cfg);
  const spawnOpts = options.spawn === undefined ? {} : { spawn: options.spawn };

  const hasGit = existsSync(path.join(cwd, '.git'));
  if (existsSync(cwd) && !hasGit && readdirSync(cwd).length > 0) {
    // 目录存在、非空且不是 git 仓：拒绝在旧内容上硬塞副本（fail-closed，不丢弃既有文件）。
    throw new VcsError(VCS_FAILED, `会话目录已存在非空内容但非 git 仓，拒绝物化: ${cwd}`, []);
  }
  if (hasGit) {
    await assertRemoteMatches(cwd, expectedUrl, options.spawn);
    // 已有仓：fetch 复用；绝不 reset --hard、不丢弃工作树改动。
    await cloneOrFetch({ url: expectedUrl, dir: cwd, depth: 1, ...spawnOpts });
  } else {
    // 目录不存在（或为空目录）：浅克隆到 cwd，仓根即 cwd。
    await cloneOrFetch({ url: expectedUrl, dir: cwd, depth: 1, ...spawnOpts });
  }

  ensureGitExclude(cwd);
  return { mode: 'materialized', cwd };
}
