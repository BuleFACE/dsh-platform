/**
 * B31-I08：轮末 checkin——把 `outputs/` 交付快照推回 Gitea（C3-lite，issue #221）。
 *
 * 口径（基线 §10.6.7(c) 四步、R-43 `:465`、§10.6.7(e) `:1684`）：
 * - 动作顺序：`git status --porcelain` 判幂等 → `git add -f -- outputs/` → `commit`（信息含
 *   会话 id + 轮次，不含任何凭据/令牌）→ `push`。
 * - 只 add `outputs/`；`work/ out/ in/` 不进 add 列表（I07 已走 `.git/info/exclude`）。
 * - **禁止** `--force` / `--force-with-lease` / `+refspec`；对 `proj-*` 仓库一律禁强推（§10.6.7(e)）。
 * - push 成功 → `ready` 并返回提交链接；push 失败（非快进 / 不可达 / 超时 / 鉴权 / 其余）→
 *   `pending`，下一轮重试；**绝不阻断本轮**：模块内部兜底捕获，不抛到 turn 层、不改本轮 outcome。
 * - **先 git 后 archive**：调用方在 git 收口后再走既有 archive 路径；git 失败不阻塞 archive。
 * - 错误分类复用 I05 闭集（`VCS_UNAVAILABLE / VCS_AUTH_FAILED / VCS_CONFLICT / VCS_TIMEOUT /
 *   VCS_FAILED`）；非 `VcsError` 兜底 `VCS_FAILED`；日志与错误串一律过 `redact()`，不打印令牌。
 * - 幂等：`git status --porcelain` 为空（含 `outputs/` 已无变更）→ 跳过，不产生空提交；
 *   同轮重试两次不得产生两个提交。
 *
 * 时间戳文件名由 L2 生成（§10.6.7(b)），本层不造时间戳；本层只负责把仓内既有 `outputs/` 变更
 * 纳入版本控制并推回远端。
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  VCS_FAILED,
  VcsError,
  redact,
  runGit,
  type GitSpawn,
  type VcsErrorCode,
} from '@dsh/shared';

/** 交付快照目录（相对仓根，尾随斜杠对齐 pathspec 写法）。 */
const OUTPUTS_DIR = 'outputs/';

/** 会话 scratch 目录：绝不进 add 列表（I07 已 exclude；此处仅作防御性口径记录）。 */
const SCRATCH_DIRS = ['work/', 'out/', 'in/'] as const;

/** checkin 终态：`ready`＝已推回；`pending`＝本轮未推回，下一轮重试；`skipped`＝无变更 / 非仓根，未产生提交。 */
export type CheckinState = 'ready' | 'pending' | 'skipped';

export interface CheckinLogger {
  warn(message: string): void;
}

export interface CheckinOptions {
  /** 仓根目录（= 会话 cwd，I07 物化口径）。 */
  cwd: string;
  /** 会话 id（仅用于 commit 信息与日志留痕，非凭据）。 */
  sessionId: string;
  /** 轮次标识（turnId / runId）；缺省时 commit 信息仅记 sessionId。 */
  turnId?: string;
  /** 注入 spawn（单测用）；缺省走 I05 端口缺省进程工厂。 */
  spawn?: GitSpawn;
  /** 日志出口（单测可注入收集）。 */
  logger?: CheckinLogger;
  /** 远端名；缺省由 git 按上游配置解析。 */
  remote?: string;
  /** 推送分支；缺省由 git 按上游配置解析。 */
  branch?: string;
}

export interface CheckinResult {
  /** `ready` / `pending` / `skipped`。 */
  state: CheckinState;
  /** 会话 id（回显入参，便于上层留痕）。 */
  sessionId: string;
  /** 轮次标识（回显入参；可能缺省）。 */
  turnId?: string;
  /** `ready` 时的 HEAD 提交 sha；`skipped` 为既有 HEAD 时留空。 */
  commit?: string;
  /** `ready` 时的交付库提交链接（已去 userinfo）；`pending` / `skipped` 缺省。 */
  link?: string;
  /** `pending` 时的 I05 闭集错误码；`ready` / `skipped` 缺省。 */
  errorCode?: VcsErrorCode;
  /** 脱敏后的错误摘要；不出现令牌。 */
  message?: string;
}

const DEFAULT_LOGGER: CheckinLogger = { warn: (message) => console.warn(message) };

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 错误归一：`VcsError` 透传闭集码；其余兜底 `VCS_FAILED`；消息一律脱敏。 */
function classify(error: unknown): { code: VcsErrorCode; message: string } {
  if (error instanceof VcsError) {
    return { code: error.code, message: redact(error.message) };
  }
  return { code: VCS_FAILED, message: redact(describeError(error)) };
}

/** 去掉远端 URL 的 userinfo（`scheme://user:pass@host` → `scheme://host`）与 `.git` 后缀，供拼提交链接。 */
function sanitizeRemoteUrl(url: string): string {
  return url
    .replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+)(?::([^/\s:@]+))?@/, '$1')
    .replace(/\.git$/, '');
}

/** 防 commit 信息注入：去掉换行 / 回车，仅留单行身份标识。 */
function sanitizeLabel(raw: string): string {
  return raw.replace(/[\r\n]/g, ' ').trim();
}

/**
 * 轮末 checkin 单轮编排。任何 git 失败都收敛为 `pending` 结果返回，不向上抛；
 * 调用方据此决定是否继续走 archive，本层不触碰本轮 outcome。
 */
export async function checkinWorkspace(options: CheckinOptions): Promise<CheckinResult> {
  const { cwd, sessionId, turnId } = options;
  const logger = options.logger ?? DEFAULT_LOGGER;
  const spawnOpts = options.spawn === undefined ? {} : { spawn: options.spawn };
  const base: Pick<CheckinResult, 'sessionId' | 'turnId'> = {
    sessionId,
    ...(turnId === undefined ? {} : { turnId }),
  };

  // lite / 非仓根边界：目录下无 `.git`（I07 未物化，形态一 / 二本机盘场景）→ 不做任何 git 操作。
  if (!existsSync(path.join(cwd, '.git'))) {
    return { ...base, state: 'skipped', message: '工作区非 git 仓（lite 边界），跳过 checkin' };
  }

  // ① 幂等判定：porcelain 为空（含 outputs/ 无变更）→ 跳过，不产生空提交。
  let statusStdout: string;
  try {
    const statusResult = await runGit(['status', '--porcelain'], { ...spawnOpts, cwd });
    statusStdout = statusResult.stdout;
  } catch (error) {
    const { code, message } = classify(error);
    logger.warn(`[bridge-checkin] status 读取失败 session=${sessionId} code=${code} ${message}`);
    return { ...base, state: 'pending', errorCode: code, message };
  }

  const dirtyLines = statusStdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (dirtyLines.length === 0) {
    return { ...base, state: 'skipped', message: '工作区无变更，跳过 checkin（幂等）' };
  }

  // ② 仅暂存 outputs/；必须带 `-f`（outputs/ 可能被 .gitignore 挡住）；work/ out/ in/ 不进 add 列表。
  try {
    await runGit(['add', '-f', '--', OUTPUTS_DIR], { ...spawnOpts, cwd });
  } catch (error) {
    const { code, message } = classify(error);
    logger.warn(`[bridge-checkin] add 失败 session=${sessionId} code=${code} ${message}`);
    return { ...base, state: 'pending', errorCode: code, message };
  }

  // add 后二次判定：若暂存区为空（变更全部落在被排除的 scratch 目录）→ 不产生空提交。
  try {
    const staged = await runGit(['status', '--porcelain'], { ...spawnOpts, cwd });
    if (staged.stdout.trim() === '') {
      return { ...base, state: 'skipped', message: '暂存区为空，跳过 commit（幂等）' };
    }
  } catch (error) {
    const { code, message } = classify(error);
    logger.warn(`[bridge-checkin] 暂存区复核失败 session=${sessionId} code=${code} ${message}`);
    return { ...base, state: 'pending', errorCode: code, message };
  }

  // ③ commit：信息含会话 id + 轮次；不含任何凭据 / 令牌。
  const turnLabel = turnId === undefined ? '' : ` turn=${sanitizeLabel(turnId)}`;
  const commitMessage = `checkin(b31): session=${sanitizeLabel(sessionId)}${turnLabel}`;
  let commitSha: string | undefined;
  try {
    await runGit(['commit', '-m', commitMessage], { ...spawnOpts, cwd });
    const head = await runGit(['rev-parse', 'HEAD'], { ...spawnOpts, cwd });
    commitSha = head.stdout.trim();
  } catch (error) {
    // 「nothing to commit」视为幂等跳过，不当作远端失败；其余 commit 失败收敛 pending。
    const text = describeError(error);
    if (/nothing to commit|nothing added to commit/i.test(text)) {
      return { ...base, state: 'skipped', message: '无内容可提交，跳过 commit（幂等）' };
    }
    const { code, message } = classify(error);
    logger.warn(`[bridge-checkin] commit 失败 session=${sessionId} code=${code} ${message}`);
    return { ...base, state: 'pending', errorCode: code, message };
  }

  // ④ push：普通快进推送；不允许 --force / --force-with-lease / +refspec。
  const pushArgs = ['push'];
  if (options.remote !== undefined) pushArgs.push(options.remote);
  if (options.branch !== undefined) pushArgs.push(options.branch);
  try {
    await runGit(pushArgs, { ...spawnOpts, cwd });
  } catch (error) {
    const { code, message } = classify(error);
    logger.warn(`[bridge-checkin] push 未推回 session=${sessionId} code=${code} ${message}`);
    return { ...base, state: 'pending', errorCode: code, message, commit: commitSha };
  }

  // 拼交付库提交链接：远端 URL 去 userinfo；取远端失败不影响 ready 结论，链接留空。
  let link: string | undefined;
  try {
    const remoteName = options.remote ?? 'origin';
    const remoteResult = await runGit(['remote', 'get-url', remoteName], { ...spawnOpts, cwd });
    const remoteUrl = sanitizeRemoteUrl(remoteResult.stdout.trim());
    if (remoteUrl !== '' && commitSha !== undefined && commitSha !== '') {
      link = `${remoteUrl}/commit/${commitSha}`;
    }
  } catch {
    link = undefined;
  }

  return { ...base, state: 'ready', commit: commitSha, link };
}

/** 供日志 / 回执引用的 scratch 目录清单（防御性口径；add pathspec 永不包含它们）。 */
export const CHECKIN_SCRATCH_DIRS: readonly string[] = SCRATCH_DIRS;
