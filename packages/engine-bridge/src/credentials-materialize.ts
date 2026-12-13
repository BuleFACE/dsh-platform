/**
 * B31-I10 · C5 最小凭据重放（issue #216；基线 BL-D05，说明书 §6.5 :622 起）
 * ＋ B39-I02 · MCP 连接凭据多键合并与写入串行化（issue #452）。
 *
 * 口径（契约 2026-12-07 定，范围卡死，不自创格式 / 不扩大范围）：
 * - 启动前把凭据写进引擎子进程真正会读的 home：
 *   `<config.preset.home>/.credentials.yaml`（k8s/compose ＝ `/app-dsh-home`，即 `DSH_PRESET_HOME`）。
 *   Pod 重建（`dsh-home` 改 emptyDir，BL-D01/D09/C18）后凭据可重放。
 * - 写入位置只有这一个来源：**不**兼容桥进程自己的 home（`DSH_HOME` / `process.env.HOME`），
 *   两条来源会分叉。`config.preset.home` 为空 → fail-closed 抛错，**禁止回落 `~/.dsh`**
 *   （回落只会在容器里写出没人读的孤儿文件）。
 * - 文档内容：只写 `version: 1` + `refs: {…}`，**不写 `records:`**；
 *   渲染逐字对齐闭包 `dsh-credentials-local` :268 口径（`refs` 下每行两空格缩进）：
 *   `version: 1\nrefs:\n  ECHO_TOKEN: <值>\n`；refs 清空时写 `refs: {}`（`refs:` 空值会被
 *   解析器判为 `null` 而 fail-closed，故不能留空行）。手写模板，不走 `yaml.dump` 默认输出。
 * - 落盘后立刻读回解析一遍：`version === 1`、`refs` 为对象、键符合
 *   `^[A-Za-z_][A-Za-z0-9_]*$`、值为非空字符串，且**每个写入键的值与写入一致**；
 *   解析不过 / 值不一致 → 不得让启动继续。
 * - 权限：文件 `0600`、父目录 `0700`、原子写（同目录临时文件 + rename）；
 *   禁止"先写后 chmod"（中间有可读窗口）。
 * - 值来源 env `DSH_ECHO_CREDENTIAL` / `DSH_MCP_CREDENTIALS`：有值 → 必须写成功，写失败
 *   fail-closed；空 / 未设 → 跳过并 warn 一次，不阻断启动（lite 边界）。
 *   显式配置了但**格式非法**（JSON 坏 / 条目缺字段 / connectionId 非法）→ fail-closed，
 *   不静默跳过（跳过会让 MCP 服务带着空凭据跑，故障现场离配置现场很远）。
 * - 已存在文件：先解析合并（保留其它 refs，只 upsert 本次键），重渲染；
 *   既有文件解析失败 → fail-closed 不覆盖（不毁掉引擎凭据文件）；注释不保留（lite 边界）。
 * - 日志纪律：任何日志 / 错误串不得出现凭据值，复用 `@dsh/shared` 的 `redact()`。
 *
 * ## 并发口径（B39-I02 立的口子）
 *
 * 原子写（tmp + rename）只保证「文件不会被写坏」，**不保证「不丢更新」**：
 * 两个写者各自 `read` 旧 refs → 各自写自己的键 → 各自 `rename`，后 rename 的覆盖前一个，
 * 丢掉一个键。所以本模块在原子写之外补 **两层串行化**：
 *
 * 1. **进程内**：模块级 Promise 互斥链（`withProcessLock`）串行所有异步写调用，
 *    临界区内「读 → 合并 → 原子写 → 读回」不可被其它异步写插入。
 * 2. **跨进程**：目标文件同目录 lockfile（`.credentials.yaml.lock`，`mkdir` 的
 *    EEXIST 即原子互斥语义）兜底；等锁超时 fail-closed（`CREDENTIAL_LOCK_TIMEOUT`），
 *    持有者进程崩溃留下的陈旧锁按 mtime 阈值回收，避免永久死锁。
 *
 * 注：`materializeEchoCredential` 保持**同步**签名（旧行为逐字不变），其临界区全同步，
 * 在单个 Node 进程内天然不可被打断，因此只取 lockfile 保守跨进程；新多键路径走异步 + 互斥链。
 *
 * 范围外（留后续批次，回执登记）：凭据存储后端、轮换、加密；legacy 通道不在本条；
 * 「N 个连接从登记表到达桥」的接线（B39-debt-01）也不在本条，本条只收 env 注入。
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
import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  credentialKeyFor,
  CredentialKeyError,
  redact,
} from '@dsh/shared';

// ---------- 错误码闭集 ----------

/** `config.preset.home` 为空：fail-closed，不回落 `~/.dsh`。 */
export const CREDENTIAL_HOME_MISSING = 'CREDENTIAL_HOME_MISSING';
/** 既有凭据文件解析失败 / 格式非法：fail-closed，不覆盖。 */
export const CREDENTIAL_FILE_INVALID = 'CREDENTIAL_FILE_INVALID';
/** 写盘 / 原子替换失败：fail-closed。 */
export const CREDENTIAL_WRITE_FAILED = 'CREDENTIAL_WRITE_FAILED';
/** 落盘后读回解析不过 / 回读值不一致：fail-closed，不得让启动继续。 */
export const CREDENTIAL_READBACK_FAILED = 'CREDENTIAL_READBACK_FAILED';
/** 写入口输入非法（env JSON 坏 / 条目缺字段 / connectionId 非法）：fail-closed，未写盘。 */
export const CREDENTIAL_INPUT_INVALID = 'CREDENTIAL_INPUT_INVALID';
/** 跨进程 lockfile 等锁超时：fail-closed（不越过锁硬写）。 */
export const CREDENTIAL_LOCK_TIMEOUT = 'CREDENTIAL_LOCK_TIMEOUT';

export type CredentialMaterializeErrorCode =
  | typeof CREDENTIAL_HOME_MISSING
  | typeof CREDENTIAL_FILE_INVALID
  | typeof CREDENTIAL_WRITE_FAILED
  | typeof CREDENTIAL_READBACK_FAILED
  | typeof CREDENTIAL_INPUT_INVALID
  | typeof CREDENTIAL_LOCK_TIMEOUT;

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
/** 本条唯一下发的 legacy 凭据引用键（POSIX 标识符）。 */
export const ECHO_REF = 'ECHO_TOKEN';
/** legacy 值来源环境变量。 */
export const ECHO_CREDENTIAL_ENV = 'DSH_ECHO_CREDENTIAL';
/** MCP 连接凭据条目来源环境变量：JSON `[{ "connectionId": string, "token": string }]`。 */
export const MCP_CREDENTIALS_ENV = 'DSH_MCP_CREDENTIALS';

/** 文件权限 0600（闭包 `GROUP_OTHER_BITS = 0o077`，group/other 位必须为零）。 */
const FILE_MODE = 0o600;
/** 父目录权限 0700。 */
const DIR_MODE = 0o700;
const GROUP_OTHER_BITS = 0o077;
/** 闭包 `parseRefs` 键规则：POSIX 标识符（`dsh-mcp-client/src/templates.ts:18` 同形）。 */
const REF_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** lockfile 后缀（与目标文件同目录，如 `.credentials.yaml.lock`）。 */
const LOCK_SUFFIX = '.lock';
/** 等锁重试间隔（ms）。 */
const LOCK_RETRY_MS = 5;
/** 等锁重试抖动上限（ms）：错开多写者，避免同步共振。 */
const LOCK_RETRY_JITTER_MS = 10;
/** 等锁缺省上限（ms）；超时 fail-closed。 */
export const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
/** 陈旧锁缺省阈值（ms）：持有者崩溃（未执行 release）后据此回收。 */
export const DEFAULT_LOCK_STALE_MS = 10_000;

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

/** MCP 连接凭据条目（env 注入形态与内部入参同形）。 */
export interface McpCredentialEntry {
  readonly connectionId: string;
  readonly token: string;
}

export interface McpCredentialMaterializeReport {
  readonly path: string;
  readonly status: CredentialMaterializeStatus;
  /** 本次写入 / 刷新的 refs 键（已去重、已规范化）。 */
  readonly refs: readonly string[];
  readonly warnings: readonly string[];
}

export interface CredentialRemovalReport {
  readonly path: string;
  /** `removed`＝确实删了键；`skipped`＝文件或键本就不存在（幂等）。 */
  readonly status: 'removed' | 'skipped';
  readonly ref: string;
  readonly warnings: readonly string[];
}

export interface CredentialMaterializeOptions {
  /** 配置来源环境变量（测试用）；缺省 `process.env`。 */
  readonly env?: NodeJS.ProcessEnv;
  /** 告警回调（未配置跳过 / 回收陈旧锁时触发）；缺省 `console.warn`。 */
  readonly onWarn?: (message: string) => void;
  /** 跨进程 lockfile 等锁上限（ms）；超时 fail-closed。缺省 {@link DEFAULT_LOCK_TIMEOUT_MS}。 */
  readonly lockTimeoutMs?: number;
  /** 陈旧锁回收阈值（ms）。缺省 {@link DEFAULT_LOCK_STALE_MS}。 */
  readonly lockStaleMs?: number;
}

type RefMap = Record<string, string>;

interface ResolvedOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly onWarn: (message: string) => void;
  readonly lockTimeoutMs: number;
  readonly lockStaleMs: number;
}

function resolveOptions(options: CredentialMaterializeOptions): ResolvedOptions {
  return {
    env: options.env ?? process.env,
    onWarn: options.onWarn ?? ((message: string) => console.warn(message)),
    lockTimeoutMs: options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    lockStaleMs: options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
  };
}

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
  const entries = Object.entries(refs);
  // `refs:` 留空行会解析成 null（解析器 fail-closed），故清空时写流式空映射。
  if (entries.length === 0) return 'version: 1\nrefs: {}\n';
  const body = entries.map(([key, value]) => `  ${key}: ${value}`).join('\n');
  return `version: 1\nrefs:\n${body}\n`;
}

// ---------- 目录与原子写盘 ----------

function ensureHomeDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  // 既有目录若带 group/other 位，先收窄到 0700（目录权限前置，先于写盘）。
  const dirStat = statSync(dir);
  if ((dirStat.mode & GROUP_OTHER_BITS) !== 0) {
    chmodSync(dir, DIR_MODE);
  }
}

let tmpCounter = 0;

function atomicWrite(targetPath: string, text: string): void {
  const dir = dirname(targetPath);
  ensureHomeDir(dir);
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

/**
 * 落盘 + 立刻读回校验：每个写入键的值必须与写入一致。
 * 读回解析不过 / 值漂移 → `CREDENTIAL_READBACK_FAILED`（fail-closed，不得让启动继续）。
 */
function renderAndVerify(targetPath: string, refs: RefMap): void {
  atomicWrite(targetPath, renderDocument(refs));
  const readbackRefs = parseCredentialDocument(readFileSync(targetPath, 'utf8'), '落盘后读回');
  for (const [key, value] of Object.entries(refs)) {
    if (readbackRefs[key] !== value) {
      throw new CredentialMaterializeError(
        CREDENTIAL_READBACK_FAILED,
        `落盘后读回校验：${key} 与写入值不一致（fail-closed）`,
      );
    }
  }
}

interface ExistingRefs {
  readonly refs: RefMap;
  readonly existed: boolean;
}

function readExistingRefsSync(targetPath: string): ExistingRefs {
  if (!existsSync(targetPath)) return { refs: {}, existed: false };
  // 既有文件先解析合并：解析失败 → fail-closed 不覆盖，别毁掉引擎的凭据文件。
  return { refs: parseCredentialDocument(readFileSync(targetPath, 'utf8'), '既有凭据文件'), existed: true };
}

async function readExistingRefs(targetPath: string): Promise<ExistingRefs> {
  let text: string;
  try {
    text = await readFile(targetPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { refs: {}, existed: false };
    throw new CredentialMaterializeError(
      CREDENTIAL_WRITE_FAILED,
      `凭据文件读取失败（fail-closed）：${redact(describeError(error))}`,
    );
  }
  return { refs: parseCredentialDocument(text, '既有凭据文件'), existed: true };
}

// ---------- 跨进程 lockfile ----------

interface CredentialLock {
  release(): void;
}

function lockDirFor(targetPath: string): string {
  return `${targetPath}${LOCK_SUFFIX}`;
}

/** 同步临界区的阻塞等待（不空转 CPU）；Node 主线程允许 `Atomics.wait`。 */
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(sleepCell, 0, 0, ms);
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function retryDelayMs(): number {
  return LOCK_RETRY_MS + Math.floor(Math.random() * (LOCK_RETRY_JITTER_MS + 1));
}

function lockRelease(lockDir: string): () => void {
  return () => {
    try {
      rmSync(lockDir, { recursive: true, force: true });
    } catch {
      // 释放失败不掩盖主流程成功：陈旧锁由下一次写入按 mtime 阈值回收。
    }
  };
}

/**
 * 同步取锁：`mkdir` 的原子互斥语义；`EEXIST` ⇒ 别人持有 ⇒ 退避重试。
 * 超时 fail-closed；持有者崩溃留下的陈旧锁（mtime 超阈值）回收后重试。
 */
function acquireLockSync(targetPath: string, options: ResolvedOptions): CredentialLock {
  const lockDir = lockDirFor(targetPath);
  const deadline = Date.now() + options.lockTimeoutMs;
  for (;;) {
    try {
      mkdirSync(lockDir, { mode: DIR_MODE });
      return { release: lockRelease(lockDir) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new CredentialMaterializeError(
          CREDENTIAL_WRITE_FAILED,
          `凭据锁创建失败（fail-closed）：${redact(describeError(error))}`,
        );
      }
    }
    if (reclaimStaleLockSync(lockDir, options)) continue;
    if (Date.now() >= deadline) throw lockTimeoutError(lockDir, options);
    sleepSync(retryDelayMs());
  }
}

/** 异步取锁：语义与 {@link acquireLockSync} 相同，等锁期间让出事件循环。 */
async function acquireLock(targetPath: string, options: ResolvedOptions): Promise<CredentialLock> {
  const lockDir = lockDirFor(targetPath);
  const deadline = Date.now() + options.lockTimeoutMs;
  for (;;) {
    try {
      await mkdir(lockDir, { mode: DIR_MODE });
      return { release: lockRelease(lockDir) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new CredentialMaterializeError(
          CREDENTIAL_WRITE_FAILED,
          `凭据锁创建失败（fail-closed）：${redact(describeError(error))}`,
        );
      }
    }
    if (await reclaimStaleLock(lockDir, options)) continue;
    if (Date.now() >= deadline) throw lockTimeoutError(lockDir, options);
    await delay(retryDelayMs());
  }
}

function lockTimeoutError(lockDir: string, options: ResolvedOptions): CredentialMaterializeError {
  return new CredentialMaterializeError(
    CREDENTIAL_LOCK_TIMEOUT,
    `跨进程凭据锁等待超时（>${options.lockTimeoutMs}ms，fail-closed，不越过锁硬写）：${lockDir}`,
  );
}

function isStale(mtimeMs: number, options: ResolvedOptions): boolean {
  return Date.now() - mtimeMs > options.lockStaleMs;
}

function reclaimStaleLockSync(lockDir: string, options: ResolvedOptions): boolean {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(lockDir).mtimeMs;
  } catch {
    return true; // 已释放：立刻重试即可
  }
  if (!isStale(mtimeMs, options)) return false;
  options.onWarn(`发现陈旧凭据锁（>${options.lockStaleMs}ms 未释放），回收后重试：${lockDir}`);
  rmSync(lockDir, { recursive: true, force: true });
  return true;
}

async function reclaimStaleLock(lockDir: string, options: ResolvedOptions): Promise<boolean> {
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(lockDir)).mtimeMs;
  } catch {
    return true;
  }
  if (!isStale(mtimeMs, options)) return false;
  options.onWarn(`发现陈旧凭据锁（>${options.lockStaleMs}ms 未释放），回收后重试：${lockDir}`);
  rmSync(lockDir, { recursive: true, force: true });
  return true;
}

// ---------- 进程内串行化 ----------

/**
 * 模块级 Promise 互斥链：所有异步写调用按调用顺序排队，临界区不被其它异步写插入。
 * 前一任务失败不阻断后续（`then(task, task)` 两侧都跑同一个任务）。
 */
let processWriteChain: Promise<unknown> = Promise.resolve();

function withProcessLock<T>(task: () => T | Promise<T>): Promise<T> {
  const run = processWriteChain.then(task, task);
  processWriteChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function withFileLockSync<T>(
  targetPath: string,
  options: ResolvedOptions,
  task: () => T,
): T {
  ensureHomeDir(dirname(targetPath));
  const lock = acquireLockSync(targetPath, options);
  try {
    return task();
  } finally {
    lock.release();
  }
}

async function withFileLock<T>(
  targetPath: string,
  options: ResolvedOptions,
  task: () => T | Promise<T>,
): Promise<T> {
  ensureHomeDir(dirname(targetPath));
  const lock = await acquireLock(targetPath, options);
  try {
    return await task();
  } finally {
    lock.release();
  }
}

// ---------- 输入校验 ----------

function requireHome(config: { readonly presetHome: string }): string {
  const home = (config.presetHome ?? '').trim();
  if (home === '') {
    throw new CredentialMaterializeError(
      CREDENTIAL_HOME_MISSING,
      'config.preset.home 为空：凭据重放 fail-closed，禁止回落 ~/.dsh（两条 home 来源会分叉）',
    );
  }
  return home;
}

function requireTokenValue(token: unknown, label: string): string {
  if (typeof token !== 'string' || token.trim() === '') {
    throw new CredentialMaterializeError(
      CREDENTIAL_INPUT_INVALID,
      `${label} 的 token 为空或非字符串（fail-closed，未写盘）`,
    );
  }
  return token;
}

/** connectionId → 键；键约定违反统一折算成 `CREDENTIAL_INPUT_INVALID`（fail-closed，未写盘）。 */
function requireCredentialKey(connectionId: unknown, label: string): string {
  if (typeof connectionId !== 'string') {
    throw new CredentialMaterializeError(
      CREDENTIAL_INPUT_INVALID,
      `${label} 的 connectionId 不是字符串（fail-closed，未写盘）`,
    );
  }
  try {
    return credentialKeyFor(connectionId);
  } catch (error) {
    if (error instanceof CredentialKeyError) {
      throw new CredentialMaterializeError(
        CREDENTIAL_INPUT_INVALID,
        `${label} 的 connectionId 非法（fail-closed，未写盘）：${error.reason}`,
      );
    }
    throw error;
  }
}

/**
 * 解析 env `DSH_MCP_CREDENTIALS`：JSON 数组，元素 `{ connectionId, token }`。
 * 空 / 未设由调用方判跳过；有值但形状非法 → `CREDENTIAL_INPUT_INVALID`（不静默跳过）。
 */
export function parseMcpCredentialEntries(raw: string): McpCredentialEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CredentialMaterializeError(
      CREDENTIAL_INPUT_INVALID,
      `${MCP_CREDENTIALS_ENV} 不是合法 JSON（fail-closed，未写盘）：${redact(describeError(error))}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new CredentialMaterializeError(
      CREDENTIAL_INPUT_INVALID,
      `${MCP_CREDENTIALS_ENV} 必须是 JSON 数组（fail-closed，未写盘）`,
    );
  }
  return parsed.map((item, index) => {
    const label = `${MCP_CREDENTIALS_ENV}[${index}]`;
    if (!isPlainObject(item)) {
      throw new CredentialMaterializeError(
        CREDENTIAL_INPUT_INVALID,
        `${label} 不是对象（fail-closed，未写盘）`,
      );
    }
    if (typeof item.connectionId !== 'string') {
      throw new CredentialMaterializeError(
        CREDENTIAL_INPUT_INVALID,
        `${label} 缺 connectionId（fail-closed，未写盘）`,
      );
    }
    return {
      connectionId: item.connectionId,
      token: requireTokenValue(item.token, label),
    };
  });
}

// ---------- 主流程：legacy 单键（行为不变） ----------

/**
 * 启动前把唯一 echo 凭据物化到引擎子进程真正读取的 home。
 *
 * fail-closed：home 缺失 / 既有文件非法 / 写盘失败 / 读回校验不过一律抛
 * `CredentialMaterializeError`；env 未配置则跳过且不阻断启动。
 *
 * 同步签名保持不变（旧行为逐字不变）；临界区全同步，进程内天然不可打断，
 * 跨进程由 lockfile 兜底。
 */
export function materializeEchoCredential(
  config: { readonly presetHome: string },
  options: CredentialMaterializeOptions = {},
): CredentialMaterializeReport {
  const resolved = resolveOptions(options);
  const warnings: string[] = [];
  const onWarn = (message: string) => {
    warnings.push(message);
    resolved.onWarn(message);
  };

  const home = requireHome(config);

  const rawValue = resolved.env[ECHO_CREDENTIAL_ENV] ?? '';
  const value = rawValue.trim() === '' ? '' : rawValue;
  if (value === '') {
    onWarn('未配置 echo 凭据（DSH_ECHO_CREDENTIAL），跳过重放（lite 边界，不阻断启动）');
    return {
      path: join(home, CREDENTIALS_FILENAME),
      status: 'skipped',
      ref: ECHO_REF,
      warnings,
    };
  }

  const targetPath = join(home, CREDENTIALS_FILENAME);
  const existed = withFileLockSync(targetPath, resolved, () => {
    const state = readExistingRefsSync(targetPath);
    renderAndVerify(targetPath, { ...state.refs, [ECHO_REF]: value });
    return state.existed;
  });

  return {
    path: targetPath,
    status: existed ? 'refreshed' : 'written',
    ref: ECHO_REF,
    warnings,
  };
}

// ---------- 主流程：MCP 多键合并（B39-I02） ----------

/**
 * 把 env `DSH_MCP_CREDENTIALS` 里的 N 条连接凭据**一次**合并进凭据文件：
 * 一次 read-modify-write、一次原子写、一次读回校验 ⇒ 天然无「写一半」。
 *
 * 并发：进程内 Promise 互斥链串行 + 跨进程 lockfile；三层叠加后
 * 「并发写 3 个连接 ⇒ 3 个键都在」。
 *
 * fail-closed：home 缺失 / 既有文件非法 / 输入非法 / 写盘或读回失败 / 等锁超时；
 * env 空 / 未设 ⇒ 跳过并 warn 一次（不阻断启动）。
 */
export async function materializeMcpCredentials(
  config: { readonly presetHome: string },
  options: CredentialMaterializeOptions = {},
): Promise<McpCredentialMaterializeReport> {
  const resolved = resolveOptions(options);
  const warnings: string[] = [];
  const onWarn = (message: string) => {
    warnings.push(message);
    resolved.onWarn(message);
  };

  const home = requireHome(config);
  const targetPath = join(home, CREDENTIALS_FILENAME);

  const raw = (resolved.env[MCP_CREDENTIALS_ENV] ?? '').trim();
  if (raw === '') {
    onWarn(`未配置 MCP 连接凭据（${MCP_CREDENTIALS_ENV}），跳过 MCP 键物化（lite 边界，不阻断启动）`);
    return { path: targetPath, status: 'skipped', refs: [], warnings };
  }

  // 先全量校验（键 + 值），任何一条非法 ⇒ 一个键都不写。
  const upserts = new Map<string, string>();
  for (const entry of parseMcpCredentialEntries(raw)) {
    const key = requireCredentialKey(entry.connectionId, `connectionId=${entry.connectionId}`);
    upserts.set(key, requireTokenValue(entry.token, `connectionId=${entry.connectionId}`));
  }

  const existed = await withProcessLock(() =>
    withFileLock(targetPath, resolved, async () => {
      const state = await readExistingRefs(targetPath);
      renderAndVerify(targetPath, { ...state.refs, ...Object.fromEntries(upserts) });
      return state.existed;
    }),
  );

  return {
    path: targetPath,
    status: existed ? 'refreshed' : 'written',
    refs: [...upserts.keys()],
    warnings,
  };
}

/**
 * 删除某个连接的凭据键，**保留其余键**（键所有权归连接）。
 *
 * 幂等：文件不存在 / 键本就不存在 ⇒ `skipped`，不创建也不重写文件。
 * 删到 refs 空 ⇒ 写 `refs: {}`（不删文件：引擎侧仍需要一个可解析的凭据文档）。
 */
export async function removeCredentialKey(
  config: { readonly presetHome: string },
  connectionId: string,
  options: CredentialMaterializeOptions = {},
): Promise<CredentialRemovalReport> {
  const base = resolveOptions(options);
  const warnings: string[] = [];
  const resolved: ResolvedOptions = {
    ...base,
    onWarn: (message: string) => {
      warnings.push(message);
      base.onWarn(message);
    },
  };

  const home = requireHome(config);
  const targetPath = join(home, CREDENTIALS_FILENAME);
  const ref = requireCredentialKey(connectionId, 'removeCredentialKey');

  const status = await withProcessLock(() =>
    withFileLock(targetPath, resolved, async () => {
      const state = await readExistingRefs(targetPath);
      if (!state.existed) return 'skipped' as const;
      if (!Object.prototype.hasOwnProperty.call(state.refs, ref)) return 'skipped' as const;
      const next: RefMap = { ...state.refs };
      delete next[ref];
      renderAndVerify(targetPath, next);
      return 'removed' as const;
    }),
  );

  return { path: targetPath, status, ref, warnings };
}
