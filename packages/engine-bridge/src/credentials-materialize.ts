/**
 * B31-I10 · C5 最小凭据重放（issue #216；基线 BL-D05，说明书 §6.5 :622 起）。
 *
 * 口径（契约 2026-12-07 定，范围卡死，不自创格式 / 不扩大范围）：
 * - 启动前把**一个** echo 凭据写进引擎子进程真正会读的 home：
 *   `<config.preset.home>/.credentials.yaml`（k8s/compose ＝ `/app-dsh-home`，即 `DSH_PRESET_HOME`）。
 *   Pod 重建（`dsh-home` 改 emptyDir，BL-D01/D09/C18）后凭据可重放。
 * - 写入位置只有这一个来源：**不**兼容桥进程自己的 home（`DSH_HOME` / `process.env.HOME`），
 *   两条来源会分叉。`config.preset.home` 为空 → fail-closed 抛错，**禁止回落 `~/.dsh`**
 *   （回落只会在容器里写出没人读的孤儿文件）。
 * - 文档内容：只写 `version: 1` + `refs: {ECHO_TOKEN: <值>}`，**不写 `records:`**；
 *   渲染逐字对齐闭包 `dsh-credentials-local` :268 口径：
 *   `version: 1\nrefs:\n  ECHO_TOKEN: <值>\n`（refs 下每行两空格缩进）。手写模板，不走
 *   `yaml.dump` 默认输出（避免 `---` 头 / 按宽度折行 / 给值加引号）。
 * - 落盘后立刻读回解析一遍：`version === 1`、`refs` 为对象、键符合
 *   `^[A-Za-z_][A-Za-z0-9_]*$`、值为非空字符串；解析不过 → 不得让启动继续。
 * - 权限：文件 `0600`、父目录 `0700`、原子写（同目录临时文件 + rename）；
 *   禁止"先写后 chmod"（中间有可读窗口）。
 * - 值来源 env `DSH_ECHO_CREDENTIAL`：有值 → 必须写成功，写失败 fail-closed；
 *   空 / 未设 → 跳过并 warn 一次，不阻断启动（lite 边界）。
 * - 已存在文件：先解析合并（保留其它 refs，只 upsert `ECHO_TOKEN`），重渲染；
 *   既有文件解析失败（未知 / 损坏格式）→ fail-closed 不覆盖（不毁掉引擎凭据文件）；
 *   注释不保留（lite 边界）。
 * - 日志纪律：任何日志 / 错误串不得出现凭据值，复用 `@dsh/shared` 的 `redact()`。
 *
 * 范围外（留后续批次，回执登记）：凭据存储后端、多凭据、轮换、加密；legacy 通道不在本条。
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { redact } from '@dsh/shared';

// ---------- 错误码闭集 ----------

/** `config.preset.home` 为空：fail-closed，不回落 `~/.dsh`。 */
export const CREDENTIAL_HOME_MISSING = 'CREDENTIAL_HOME_MISSING';
/** 既有凭据文件解析失败 / 格式非法：fail-closed，不覆盖。 */
export const CREDENTIAL_FILE_INVALID = 'CREDENTIAL_FILE_INVALID';
/** 写盘 / 原子替换失败：fail-closed。 */
export const CREDENTIAL_WRITE_FAILED = 'CREDENTIAL_WRITE_FAILED';
/** 落盘后读回解析不过 / 回读值不一致：fail-closed，不得让启动继续。 */
export const CREDENTIAL_READBACK_FAILED = 'CREDENTIAL_READBACK_FAILED';

export type CredentialMaterializeErrorCode =
  | typeof CREDENTIAL_HOME_MISSING
  | typeof CREDENTIAL_FILE_INVALID
  | typeof CREDENTIAL_WRITE_FAILED
  | typeof CREDENTIAL_READBACK_FAILED;

export class CredentialMaterializeError extends Error {
  readonly code: CredentialMaterializeErrorCode;

  constructor(code: CredentialMaterializeErrorCode, message: string) {
    super(message);
    this.name = 'CredentialMaterializeError';
    this.code = code;
  }
}

// ---------- 常量 ----------

/** 闭包 `CREDENTIALS_FILENAME`（`@deepseek-ai/dsh-credentials-local` src/index.ts:61）。 */
export const CREDENTIALS_FILENAME = '.credentials.yaml';
/** 本条唯一下发的凭据引用键（POSIX 标识符）。 */
export const ECHO_REF = 'ECHO_TOKEN';
/** 值来源环境变量。 */
export const ECHO_CREDENTIAL_ENV = 'DSH_ECHO_CREDENTIAL';

/** 文件权限 0600（闭包 `GROUP_OTHER_BITS = 0o077`，group/other 位必须为零）。 */
const FILE_MODE = 0o600;
/** 父目录权限 0700。 */
const DIR_MODE = 0o700;
const GROUP_OTHER_BITS = 0o077;
/** 闭包 `parseRefs` 键规则：POSIX 标识符（`dsh-mcp-client/src/templates.ts:18` 同形）。 */
const REF_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// ---------- 类型 ----------

export type CredentialMaterializeStatus = 'written' | 'refreshed' | 'skipped';

export interface CredentialMaterializeReport {
  /** 目标文件路径（与传入 home 同形）。 */
  readonly path: string;
  /** `written`＝首次写入；`refreshed`＝既有文件合并重渲染；`skipped`＝env 未配置，跳过。 */
  readonly status: CredentialMaterializeStatus;
  readonly ref: string;
  readonly warnings: readonly string[];
}

export interface CredentialMaterializeOptions {
  /** 配置来源环境变量（测试用）；缺省 `process.env`。 */
  readonly env?: NodeJS.ProcessEnv;
  /** 告警回调（未配置跳过时触发一次）；缺省 `console.warn`。 */
  readonly onWarn?: (message: string) => void;
}

type RefMap = Record<string, string>;

// ---------- 解析与校验 ----------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 解析并校验凭据文档；非法即抛 `CREDENTIAL_FILE_INVALID`（fail-closed）。
 * 错误消息不回显任何 refs 值；未知顶层键（如 `records:`）按闭包 `ignoredKeys` 口径忽略。
 */
function parseCredentialDocument(text: string, label: string): RefMap {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (error) {
    throw new CredentialMaterializeError(
      CREDENTIAL_FILE_INVALID,
      `${label}：YAML 解析失败（fail-closed，不覆盖既有凭据文件）：${redact(describeError(error))}`,
    );
  }
  if (!isPlainObject(doc)) {
    throw new CredentialMaterializeError(
      CREDENTIAL_FILE_INVALID,
      `${label}：顶层不是对象（fail-closed，不覆盖既有凭据文件）`,
    );
  }
  if (doc.version !== 1) {
    throw new CredentialMaterializeError(
      CREDENTIAL_FILE_INVALID,
      `${label}：version 缺失或不等于 1（fail-closed，不覆盖既有凭据文件）`,
    );
  }
  const refsRaw = doc.refs;
  if (refsRaw === undefined) return {};
  if (!isPlainObject(refsRaw)) {
    throw new CredentialMaterializeError(
      CREDENTIAL_FILE_INVALID,
      `${label}：refs 不是对象（fail-closed，不覆盖既有凭据文件）`,
    );
  }
  const refs: RefMap = {};
  for (const [key, value] of Object.entries(refsRaw)) {
    if (!REF_KEY_RE.test(key)) {
      throw new CredentialMaterializeError(
        CREDENTIAL_FILE_INVALID,
        `${label}：refs 键不符合 POSIX 标识符规则（fail-closed，不覆盖既有凭据文件）`,
      );
    }
    if (typeof value !== 'string' || value === '') {
      throw new CredentialMaterializeError(
        CREDENTIAL_FILE_INVALID,
        `${label}：refs 值必须为非空字符串（fail-closed，不覆盖既有凭据文件）`,
      );
    }
    refs[key] = value;
  }
  return refs;
}

// ---------- 渲染（手写模板，对齐闭包 :268） ----------

function renderDocument(refs: RefMap): string {
  const body = Object.entries(refs)
    .map(([key, value]) => `  ${key}: ${value}`)
    .join('\n');
  return `version: 1\nrefs:\n${body}\n`;
}

// ---------- 原子写盘 ----------

let tmpCounter = 0;

function atomicWrite(targetPath: string, text: string): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  // 既有目录若带 group/other 位，先收窄到 0700（目录权限前置，先于写盘）。
  const dirStat = statSync(dir);
  if ((dirStat.mode & GROUP_OTHER_BITS) !== 0) {
    chmodSync(dir, DIR_MODE);
  }
  tmpCounter += 1;
  const tmpPath = join(dir, `.credentials.yaml.tmp-${process.pid}-${tmpCounter}`);
  try {
    // 临时文件创建即 0600，不存在"先写后 chmod"的可读窗口；同目录 rename 保证原子性。
    writeFileSync(tmpPath, text, { mode: FILE_MODE, encoding: 'utf8' });
    renameSync(tmpPath, targetPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw new CredentialMaterializeError(
      CREDENTIAL_WRITE_FAILED,
      `凭据文件写盘失败（fail-closed）：${redact(describeError(error))}`,
    );
  }
}

// ---------- 主流程 ----------

/**
 * 启动前把唯一 echo 凭据物化到引擎子进程真正读取的 home。
 *
 * fail-closed：home 缺失 / 既有文件非法 / 写盘失败 / 读回校验不过一律抛
 * `CredentialMaterializeError`；env 未配置则跳过且不阻断启动。
 */
export function materializeEchoCredential(
  config: { readonly presetHome: string },
  options: CredentialMaterializeOptions = {},
): CredentialMaterializeReport {
  const env = options.env ?? process.env;
  const onWarn = options.onWarn ?? ((message: string) => console.warn(message));
  const warnings: string[] = [];

  const home = (config.presetHome ?? '').trim();
  if (home === '') {
    throw new CredentialMaterializeError(
      CREDENTIAL_HOME_MISSING,
      'config.preset.home 为空：凭据重放 fail-closed，禁止回落 ~/.dsh（两条 home 来源会分叉）',
    );
  }

  const rawValue = env[ECHO_CREDENTIAL_ENV] ?? '';
  const value = rawValue.trim() === '' ? '' : rawValue;
  if (value === '') {
    const message = '未配置 echo 凭据（DSH_ECHO_CREDENTIAL），跳过重放（lite 边界，不阻断启动）';
    warnings.push(message);
    onWarn(message);
    return {
      path: join(home, CREDENTIALS_FILENAME),
      status: 'skipped',
      ref: ECHO_REF,
      warnings,
    };
  }

  const targetPath = join(home, CREDENTIALS_FILENAME);
  let refs: RefMap;
  let existed: boolean;
  if (existsSync(targetPath)) {
    // 既有文件先解析合并：解析失败 → fail-closed 不覆盖，别毁掉引擎的凭据文件。
    refs = parseCredentialDocument(readFileSync(targetPath, 'utf8'), '既有凭据文件');
    existed = true;
  } else {
    refs = {};
    existed = false;
  }
  refs[ECHO_REF] = value;

  atomicWrite(targetPath, renderDocument(refs));

  // 落盘后立刻读回解析一遍；解析不过 → fail-closed，不得让启动继续。
  const readbackRefs = parseCredentialDocument(readFileSync(targetPath, 'utf8'), '落盘后读回');
  if (readbackRefs[ECHO_REF] !== value) {
    throw new CredentialMaterializeError(
      CREDENTIAL_READBACK_FAILED,
      '落盘后读回校验：ECHO_TOKEN 与写入值不一致（fail-closed）',
    );
  }

  return {
    path: targetPath,
    status: existed ? 'refreshed' : 'written',
    ref: ECHO_REF,
    warnings,
  };
}
