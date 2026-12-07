/**
 * B31-I06 · C4 profile 启动前从 Gitea 物化三文件（说明书 §6.4，基线 :594-616）。
 *
 * 口径（契约已定，不自创格式 / 不扩大范围）：
 *  - 真相源＝Gitea 仓 `<DSH_GITEA_REPO>`（默认 `dsh-user-1/dsh-config`）；启动 / session
 *    起之前把三文件 `package.json` / `cordis.patch.yml` / `pnpm-lock.yaml` 物化到
 *    `$DSH_HOME/profiles/<profile>/`，与 `ensureSdkProfileDir` 用同一目录。
 *  - 时序：**先物化，后补缺**。本模块只负责从仓拉取并落三文件；目录占位补缺
 *    （bundle manifest / cordis.yml / 空 patch / workspace）仍归 `ensureSdkProfileDir`，
 *    补缺只填空文件，不覆盖物化产物。
 *  - 幂等＋本地手改保护：目标目录下落状态文件 `.materialized.json`，逐文件记录
 *    「源 sha256 / 写入 sha256 / 写入时间」。目标文件不存在 → 写；存在且 sha256 等于
 *    上次写入值 → 允许用新源覆盖；存在且与上次写入值不符（＝被本地改过）→
 *    **保留本地不覆盖**，warn 一次，回执记 `PROFILE_DIRTY`。
 *  - **fail-closed**：Gitea 不可达 / 鉴权失败 / 仓内缺文件 / 令牌缺失 → 明确失败
 *    （抛 `ProfileMaterializeError`，码 `PROFILE_MATERIALIZE_UNAVAILABLE`），
 *    绝不沿用旧文件当成功，也不退回本地生成。
 *  - git 访问一律走 I05 已合入的 shared 薄端口 `runGit`（argv 数组 spawn、错误码闭集、
 *    `redact()` 脱敏）；本模块不自行 `spawn git`。令牌只进远端 URL userinfo，
 *    不进日志 / 错误 / 异常串（出错消息经 `redact()` 脱敏）。
 *
 * 边界：env 读取全部收敛在本模块，不改 `config.ts`；写回配置仓（push）不在本条范围，
 * 记 B32。
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  redact,
  runGit,
  VcsError,
  type GitSpawn,
  type VcsErrorCode,
} from '@dsh/shared';

// ---------- 错误码闭集（与 docs/issues/B31.md I06 判据列对齐） ----------

/** 本地手改保护：目标文件与上次物化记录不符，保留本地、不覆盖。 */
export const PROFILE_DIRTY = 'PROFILE_DIRTY';
/** 仓不可达 / 鉴权失败 / 凭据缺失 / 仓内缺文件：fail-closed，不退回本地生成。 */
export const PROFILE_MATERIALIZE_UNAVAILABLE = 'PROFILE_MATERIALIZE_UNAVAILABLE';

export type ProfileMaterializeErrorCode =
  | typeof PROFILE_DIRTY
  | typeof PROFILE_MATERIALIZE_UNAVAILABLE;

export class ProfileMaterializeError extends Error {
  readonly code: ProfileMaterializeErrorCode;
  /** 上游 VCS 端口错误码（仅 fail-closed 透传；本地手改保护时为空）。 */
  readonly vcsCode?: VcsErrorCode;

  constructor(
    code: ProfileMaterializeErrorCode,
    message: string,
    vcsCode?: VcsErrorCode,
  ) {
    super(message);
    this.name = 'ProfileMaterializeError';
    this.code = code;
    this.vcsCode = vcsCode;
  }
}

// ---------- 常量与类型 ----------

/** 物化三文件（顺序即回执 / 状态文件顺序）。 */
export const MATERIALIZED_FILES = [
  'package.json',
  'cordis.patch.yml',
  'pnpm-lock.yaml',
] as const;

/** 状态文件名：落在 profile 目录内，记录逐文件物化指纹。 */
export const STATE_FILE = '.materialized.json';

/** 单文件物化记录。 */
export interface MaterializedFileState {
  /** 拉取时源文件 sha256（hex）。 */
  readonly sourceSha256: string;
  /** 本次写入目标文件的 sha256（hex）；与源一致。 */
  readonly writtenSha256: string;
  /** 写入时间（ISO 8601）。 */
  readonly writtenAt: string;
}

type StateMap = Record<string, MaterializedFileState>;

/** 物化配置（env 解析后的非密基线 + 令牌；令牌不回显）。 */
export interface MaterializeConfig {
  readonly baseUrl: string;
  readonly repo: string;
  readonly token: string;
}

/** 单文件回执状态。 */
export type MaterializeFileStatus =
  | 'written' // 目标不存在，首次写入
  | 'refreshed' // 目标与上次记录相符，被新源覆盖
  | 'unchanged' // 目标与上次记录相符，且与新源同源，不落盘
  | 'preserved-dirty'; // 本地手改，保留不覆盖（PROFILE_DIRTY）

export interface MaterializeFileReport {
  readonly file: string;
  readonly status: MaterializeFileStatus;
  readonly sourceSha256: string;
  /** 目标文件当前 sha256（不存在时缺省）。 */
  readonly targetSha256?: string;
}

/** 整次物化回执。 */
export interface MaterializeReport {
  /** profile 目录绝对路径。 */
  readonly dir: string;
  readonly files: readonly MaterializeFileReport[];
  /** 被本地手改、保留未覆盖的文件清单（PROFILE_DIRTY）。 */
  readonly dirtyFiles: readonly string[];
  /** 告警文案（每条对应一次手改保护；便于回执 / 日志落盘）。 */
  readonly warnings: readonly string[];
}

export interface MaterializeOptions {
  /** 显式注入配置（测试用）；缺省从 `env` / `process.env` 解析。 */
  readonly config?: MaterializeConfig;
  /** 配置来源环境变量（测试用）；缺省 `process.env`。 */
  readonly env?: NodeJS.ProcessEnv;
  /** 注入 git spawn（测试用）；缺省走 I05 端口缺省实现。 */
  readonly spawn?: GitSpawn;
  /** 注入时钟（测试用）；缺省 `Date.now`。 */
  readonly now?: () => number;
  /** 告警回调（手改保护时触发一次 / 文件）；缺省 `console.warn`。 */
  readonly onWarn?: (message: string) => void;
  /** git 超时 ms；缺省 30_000。 */
  readonly timeoutMs?: number;
}

const DEFAULT_BASE_URL = 'http://192.168.66.10:3300';
const DEFAULT_REPO = 'dsh-user-1/dsh-config';
const DEFAULT_TIMEOUT_MS = 30_000;

// ---------- env 解析 ----------

/**
 * 从环境变量解析物化配置。令牌缺失即 fail-closed（不静默跳过、不沿用本地副本）。
 * 本函数不回显令牌值；缺省值与契约一致。
 */
export function readMaterializeConfig(
  env: NodeJS.ProcessEnv = process.env,
): MaterializeConfig {
  const baseUrl = env.DSH_GITEA_BASE_URL?.trim() || DEFAULT_BASE_URL;
  const repo = env.DSH_GITEA_REPO?.trim() || DEFAULT_REPO;
  const token = env.DSH_GITEA_TOKEN?.trim() ?? '';
  if (token === '') {
    throw new ProfileMaterializeError(
      PROFILE_MATERIALIZE_UNAVAILABLE,
      'DSH_GITEA_TOKEN 缺失：配置仓凭据 fail-closed，不静默跳过、不沿用本地副本',
    );
  }
  return { baseUrl, repo, token };
}

// ---------- 内部工具 ----------

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function buildRemoteUrl(config: MaterializeConfig): string {
  const base = config.baseUrl.replace(/\/+$/, '');
  const repoPath = config.repo.replace(/\.git$/, '');
  // 令牌走 URL userinfo（I05 端口约定：远端 URL 可内嵌凭据，错误消息经 redact 脱敏）。
  // userinfo 必须落在 scheme 与 host 之间：`http://oauth2:<token>@host:port/owner/repo.git`。
  // 真机教训（B31-I09b 第三跑）：此前写成 `${base}/oauth2:<token>@<repo>`，`oauth2:` 段
  // 落到 path 里，Gitea 直接回 404 `remote: Not found.`，看起来像令牌失效、其实是 URL 拼错。
  const userinfo = `oauth2:${encodeURIComponent(config.token)}`;
  const matched = /^([a-z][a-z0-9+.-]*:\/\/)(.*)$/i.exec(base);
  if (matched === null) return `${base}/${repoPath}.git`;
  return `${matched[1]}${userinfo}@${matched[2]}/${repoPath}.git`;
}

function readState(statePath: string): StateMap {
  if (!existsSync(statePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as {
      files?: StateMap;
    };
    return parsed.files ?? {};
  } catch {
    // 状态文件损坏不阻断物化；按「无上次记录」处理，既有目标文件按手改保护保留。
    return {};
  }
}

function writeState(statePath: string, state: StateMap): void {
  const payload = { version: 1, files: state };
  writeFileSync(statePath, `${JSON.stringify(payload, undefined, 2)}\n`);
}

function wrapUnavailable(error: unknown): ProfileMaterializeError {
  if (error instanceof ProfileMaterializeError) return error;
  const vcsCode = error instanceof VcsError ? error.code : undefined;
  const message = redact(error instanceof Error ? error.message : String(error));
  return new ProfileMaterializeError(
    PROFILE_MATERIALIZE_UNAVAILABLE,
    `profile 物化失败（fail-closed，不退回本地生成）：${message}`,
    vcsCode,
  );
}

// ---------- 主流程 ----------

/**
 * 启动前把配置仓三文件物化到 `$DSH_HOME/profiles/<profile>/`。
 *
 * fail-closed：任何拉取 / 校验失败都抛 `ProfileMaterializeError`，不返回可被当作
 * 「本地副本可用」的降级结果；临时克隆目录在 finally 中清理。
 */
export async function materializeProfile(
  home: string,
  profile: string,
  options: MaterializeOptions = {},
): Promise<MaterializeReport> {
  const config = options.config ?? readMaterializeConfig(options.env);
  const now = options.now ?? (() => Date.now());
  const onWarn = options.onWarn ?? ((message: string) => console.warn(message));
  const dir = join(home, 'profiles', profile);
  mkdirSync(dir, { recursive: true });

  const statePath = join(dir, STATE_FILE);
  const prevState = readState(statePath);
  const warnings: string[] = [];
  const reports: MaterializeFileReport[] = [];

  let tmpRoot = '';
  let cloneDir = '';
  try {
    const remoteUrl = buildRemoteUrl(config);
    tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-profile-mat-'));
    cloneDir = join(tmpRoot, 'repo');

    // 走 I05 端口：argv 数组 spawn、白名单 env、超时 / 失败归因闭集；不自行 spawn git。
    await runGit(['clone', '--depth', '1', remoteUrl, cloneDir], {
      spawn: options.spawn,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      env: { GIT_TERMINAL_PROMPT: '0' },
    });

    // 仓内三文件缺一不可：缺文件视为配置仓不完整，fail-closed，不用本地旧文件兜底。
    for (const file of MATERIALIZED_FILES) {
      if (!existsSync(join(cloneDir, file))) {
        throw new ProfileMaterializeError(
          PROFILE_MATERIALIZE_UNAVAILABLE,
          `配置仓缺物化文件 ${file}（fail-closed，不沿用本地副本）`,
        );
      }
    }

    const nextState: StateMap = { ...prevState };

    for (const file of MATERIALIZED_FILES) {
      const sourceBuf = readFileSync(join(cloneDir, file));
      const sourceSha = sha256(sourceBuf);
      const targetPath = join(dir, file);
      const last = prevState[file];

      if (!existsSync(targetPath)) {
        writeFileSync(targetPath, sourceBuf);
        nextState[file] = {
          sourceSha256: sourceSha,
          writtenSha256: sourceSha,
          writtenAt: new Date(now()).toISOString(),
        };
        reports.push({ file, status: 'written', sourceSha256: sourceSha });
        continue;
      }

      const targetSha = sha256(readFileSync(targetPath));

      if (last !== undefined && targetSha === last.writtenSha256) {
        // 与上次物化记录相符：允许用新源覆盖；同源则不落盘（幂等）。
        if (targetSha === sourceSha) {
          reports.push({
            file,
            status: 'unchanged',
            sourceSha256: sourceSha,
            targetSha256: targetSha,
          });
          continue;
        }
        writeFileSync(targetPath, sourceBuf);
        nextState[file] = {
          sourceSha256: sourceSha,
          writtenSha256: sourceSha,
          writtenAt: new Date(now()).toISOString(),
        };
        reports.push({
          file,
          status: 'refreshed',
          sourceSha256: sourceSha,
          targetSha256: targetSha,
        });
      } else {
        // 本地手改（或无上次记录）：保留本地不覆盖，warn 一次，回执记 PROFILE_DIRTY。
        const message = `profile 文件 ${file} 已被本地修改（与上次物化记录不符），保留本地不覆盖（${PROFILE_DIRTY}）`;
        warnings.push(message);
        onWarn(message);
        reports.push({
          file,
          status: 'preserved-dirty',
          sourceSha256: sourceSha,
          targetSha256: targetSha,
        });
      }
    }

    writeState(statePath, nextState);

    return {
      dir,
      files: reports,
      dirtyFiles: reports
        .filter((r) => r.status === 'preserved-dirty')
        .map((r) => r.file),
      warnings,
    };
  } catch (error) {
    throw wrapUnavailable(error);
  } finally {
    if (tmpRoot !== '') {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
}
