import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  BridgeConfig,
  BridgeErrorEvent,
  OpenSessionRequest,
  SessionRecord,
} from './types.js';
import type { BridgeArchivist } from './archive/bridge-archivist.js';
import type { HookRestoreResult } from './archive/port.js';
import type { BridgeMcpRuntime } from './mcp/mcp-runtime.js';
import type { SessionBindRecord } from './mcp/bind.js';
import { synthesizePatch } from './mcp/patch-synth.js';

/** 会话句柄合法字符集：字母数字开头，可含 . _ -。 */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** stderr 收集上限（字节），超出只保留尾部。 */
const STDERR_CAP = 8192;
/**
 * 敏感/受保护环境变量模式：请求 env 不得覆盖凭据、令牌、路径、运行时注入变量。
 * 命中即拒绝（400 FORBIDDEN_ENV），防止调用方劫持二进制解析路径或窃取/注入凭据。
 */
const SENSITIVE_ENV_RE = /^(DOUBAO_API_KEY|.*_KEY|.*_TOKEN|.*SECRET.*|PATH|HOME|DSH_.+|NODE_.+|LD_.+)$/i;
/** 父进程环境透传白名单：仅复制少数非敏感运行时变量，其余内部注入变量不进子进程。 */
const PARENT_ENV_ALLOWLIST = new Set(['LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'TMP', 'TEMP', 'USER', 'USERNAME', 'PATH']);
/**
 * 需透传给 dsh 子进程的提供方凭据环境变量名（只列键名，不含任何值）。
 * 暖池 manifest 以 secretKeyRef 注入提供方凭据（当前为 DOUBAO_API_KEY）；
 * 不透传则子进程 provider 侧解析为空，必报 MISSING_CREDENTIAL，本地与生产同样跑不通。
 * 桥只转发变量，不读取、不记录、不回显明文；请求侧 env 仍受 SENSITIVE_ENV_RE 拦截。
 */
const PARENT_ENV_PASSTHROUGH_KEYS = new Set(['DOUBAO_API_KEY']);
/** 可选扩展透传名单：进程环境 `DSH_BRIDGE_PASSTHROUGH_ENV` 逗号分隔追加，缺省为空。 */
const PASSTHROUGH_ENV_LIST = 'DSH_BRIDGE_PASSTHROUGH_ENV';
/** 请求 env 键名合法字符集。 */
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** 关闭会话等待子进程退出的默认超时（ms）：超时后 SIGKILL 并再等一次。 */
const DEFAULT_EXIT_WAIT_MS = 3_000;
/** SIGKILL 后等待子进程退出的默认超时（ms）。 */
const DEFAULT_KILL_WAIT_MS = 1_000;
/** purge 目录失败后的退避重试间隔（ms）；首轮立即尝试，随后按表重试 3 次。 */
const PURGE_BACKOFF_MS = [100, 200, 400];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface TurnSink {
  /** 原样写入一行 NDJSON（不含换行符）。 */
  writeLine(line: string): void;
  /** 下发一条桥错误事件后结束流。 */
  endWithError(event: BridgeErrorEvent): void;
  /** 正常结束流。 */
  end(): void;
}

interface ActiveTurn {
  child: ChildProcessWithoutNullStreams;
  timer: NodeJS.Timeout;
  stderr: string;
  /** 终态已下发（正常结束/超时/异常/中止），后续 close/error 事件不再重复下发。 */
  settled: boolean;
}

/** 目录删除动作（可注入桩便于单测 purge 失败语义）。 */
export type Purger = (cwd: string) => void;

export class EngineRunner {
  private readonly config: BridgeConfig;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly active = new Map<string, ActiveTurn[]>();
  private readonly archivist: BridgeArchivist | null;
  private readonly purger: Purger;
  private readonly exitWaitMs: number;
  private readonly killWaitMs: number;
  private mcpRuntime: BridgeMcpRuntime | null = null;
  version = 'unknown';

  constructor(config: BridgeConfig, archivist?: BridgeArchivist, purger?: Purger) {
    this.config = config;
    this.archivist = archivist ?? null;
    this.purger = purger ?? ((cwd: string) => rmSync(cwd, { recursive: true, force: true }));
    this.exitWaitMs = config.exitWaitMs ?? DEFAULT_EXIT_WAIT_MS;
    this.killWaitMs = config.killWaitMs ?? DEFAULT_KILL_WAIT_MS;
  }

  /** 装配 MCP 绑定链运行时（在 runner 构造后调用，端口回指 runner 的会话/忙锁状态）。 */
  attachMcpRuntime(runtime: BridgeMcpRuntime | null): void {
    this.mcpRuntime = runtime;
  }

  /** 绑定链未启用时返回 null。 */
  get mcp(): BridgeMcpRuntime | null {
    return this.mcpRuntime;
  }

  getBindRecord(sessionId: string): SessionBindRecord | undefined {
    return this.mcpRuntime?.service.getRecord(sessionId);
  }

  /** 启动期探测 dsh 版本；失败不阻断启动，version 留 'unknown'。 */
  async init(): Promise<void> {
    this.version = await this.detectVersion();
    if (!process.env.DOUBAO_API_KEY) {
      console.warn('[bridge] 警告: 环境变量 DOUBAO_API_KEY 未设置，引擎调用将在 provider 侧报凭据错误');
    }
  }

  private async detectVersion(): Promise<string> {
    return new Promise((resolve) => {
      const file = this.config.dshCommand[0] ?? 'dsh';
      const pre = this.config.dshCommand.slice(1);
      let child: ChildProcess;
      try {
        child = spawn(file, [...pre, '--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        console.warn('[bridge] dsh --version 启动失败:', err instanceof Error ? err.message : String(err));
        resolve('unknown');
        return;
      }
      let out = '';
      let settled = false;
      const done = (value: string) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      child.stdout?.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf-8');
      });
      child.on('error', () => done('unknown'));
      child.on('close', (code) => {
        const version = out.trim().split(/\s+/)[0];
        done(code === 0 && version ? version : 'unknown');
      });
      setTimeout(() => done('unknown'), 5_000).unref();
    });
  }

  openSession(req: OpenSessionRequest): SessionRecord {
    const env = sanitizeRequestEnv(req.env);

    if (req.sessionId !== undefined && req.sessionId !== '') {
      if (!SESSION_ID_RE.test(req.sessionId)) {
        throw new BridgeHttpError(400, 'INVALID_SESSION_ID', 'sessionId 含非法字符');
      }
      const existing = this.sessions.get(req.sessionId);
      if (existing) {
        // 续接：复用已有目录与登记，不重建、不清空
        return existing;
      }
      const cwd = this.resolveCwd(req.cwd, req.sessionId);
      this.ensureDirs(cwd);
      const record: SessionRecord = {
        sessionId: req.sessionId,
        cwd,
        dshSid: req.sessionId,
        resumed: true,
        env,
        createdAt: Date.now(),
      };
      this.sessions.set(record.sessionId, record);
      return record;
    }

    const sessionId = `session-${randomUUID()}`;
    const cwd = this.resolveCwd(req.cwd, sessionId);
    this.ensureDirs(cwd);
    // 不做自动清扫：close 后登记移除但目录保留；新会话 open 不删除其他会话目录，
    // 避免误删回到同一 Pod 的粘滞会话。空间回收靠显式 purge 与 Pod 重建（emptyDir 生命周期）。
    const record: SessionRecord = {
      sessionId,
      cwd,
      dshSid: null,
      resumed: false,
      env,
      createdAt: Date.now(),
    };
    this.sessions.set(sessionId, record);
    return record;
  }

  getSession(sessionId: string): SessionRecord | undefined {
    return this.sessions.get(sessionId);
  }

  /** 恢复动作（供分配链路经内部端点调用）；未接归档钩子时返回未恢复业务结果。 */
  async restoreSession(sessionId: string, generation?: number): Promise<HookRestoreResult> {
    if (!SESSION_ID_RE.test(sessionId)) {
      throw new BridgeHttpError(400, 'INVALID_SESSION_ID', 'sessionId 含非法字符');
    }
    if (!this.archivist) return { restored: false, message: 'archive hook 未接线' };
    return this.archivist.restore(sessionId, generation);
  }

  /** 桥内归档状态观测（idle | ok | failing）。 */
  getArchiveStatus(sessionId: string): string {
    return this.archivist?.getStatus(sessionId) ?? 'idle';
  }

  /** turn 自然结束/异常收尾后异步触发归档与产物上传；不阻塞响应，失败只记日志。 */
  private triggerAfterTurn(record: SessionRecord): void {
    if (!this.archivist) return;
    void this.archivist.afterTurn(record.sessionId, record.cwd).catch((error: unknown) => {
      console.warn(`[bridge] afterTurn 归档钩子异常 ${record.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /**
   * 关闭会话：终止活动 turn 进程、等待其退出并移除登记。
   * 默认保留会话目录（保证多轮 / 续接复用）；仅 purge=true 时删除该会话目录。
   * Windows 下子进程以会话目录为 cwd，未退出前持有目录句柄会导致 rmSync EBUSY，
   * 因此先等进程退出再清理；purge 失败退避重试后仍失败时上抛 500 PURGE_FAILED，不假成功。
   */
  async closeSession(sessionId: string, purge = false): Promise<void> {
    const record = this.sessions.get(sessionId);
    const turns = this.active.get(sessionId) ?? [];
    for (const turn of turns) {
      turn.settled = true;
      this.terminateTurn(turn);
    }
    // 等待子进程退出释放目录句柄；超时再 SIGKILL 等一次。
    for (const turn of turns) {
      await this.waitTurnExit(turn.child, this.exitWaitMs);
      if (!turn.child.killed) {
        turn.child.kill('SIGKILL');
        await this.waitTurnExit(turn.child, this.killWaitMs);
      }
    }
    this.active.delete(sessionId);
    this.sessions.delete(sessionId);
    this.cleanupBind(sessionId);

    if (purge && record) {
      await this.purgeDirectory(record.cwd);
    }
  }

  /** 等待子进程退出（exit/close/error），超时照常放行交后续 SIGKILL 兜底。 */
  private waitTurnExit(child: ChildProcess, timeoutMs: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref();
      child.once('exit', finish);
      child.once('close', finish);
      child.once('error', finish);
    });
  }

  /** purge 会话目录：立即尝试一次，失败按退避表重试；仍失败上抛 PURGE_FAILED。 */
  private async purgeDirectory(cwd: string): Promise<void> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= PURGE_BACKOFF_MS.length; attempt += 1) {
      try {
        this.purger(cwd);
        // 兜底校验：个别平台/文件系统删除静默不生效（未抛错但目录仍在），按失败计入重试。
        if (!existsSync(cwd)) return;
        throw new Error('删除后目录仍存在');
      } catch (err) {
        lastErr = err;
        console.warn(`[bridge] purge 会话目录失败(第 ${attempt + 1} 次) ${cwd}: ${err instanceof Error ? err.message : String(err)}`);
        if (attempt < PURGE_BACKOFF_MS.length) {
          const delay = PURGE_BACKOFF_MS[attempt];
          if (delay !== undefined) await sleep(delay);
        }
      }
    }
    throw new BridgeHttpError(
      500,
      'PURGE_FAILED',
      `会话目录清理失败: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
    );
  }

  /** cwd 必须位于 workspaceRoot 前缀内；拒绝 `..`、绝对路径越界（/etc、/root/.dsh 等）。 */
  private resolveCwd(requested: string | undefined, sid: string): string {
    const root = path.resolve(this.config.workspaceRoot);
    const base = requested?.trim() ? path.resolve(requested.trim()) : path.join(root, sid);
    const rel = path.relative(root, base);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new BridgeHttpError(400, 'INVALID_CWD', `cwd 越出工作区根: ${requested ?? ''}`);
    }
    return base;
  }

  /** 会话目录内建 work/ out/ in/ 三子目录（幂等）。 */
  private ensureDirs(cwd: string): void {
    for (const sub of ['work', 'out', 'in']) {
      mkdirSync(path.join(cwd, sub), { recursive: true });
    }
  }

  /** 是否存在尚未收尾的活动 turn（BLK-9：同 session 在途并发拦截）。 */
  hasActiveTurn(sessionId: string): boolean {
    return (this.active.get(sessionId) ?? []).some((t) => !t.settled);
  }

  /** 客户端断开连接时调用：终止该会话全部活动 turn。 */
  abortSession(sessionId: string): void {
    const turns = this.active.get(sessionId) ?? [];
    for (const turn of turns) {
      turn.settled = true;
      this.killTurn(turn, 'CLIENT_ABORTED');
    }
    this.active.delete(sessionId);
  }

  private buildArgv(record: SessionRecord): string[] {
    const argv: string[] = [];
    // §7.2：每 turn spawn 前按当轮绑定状态合成会话级 patch；绑定记录缺失/为空时回退静态 base patch。
    const sessionPatch = this.resolveSessionPatch(record);
    if (sessionPatch) {
      argv.push('--patch', sessionPatch);
    } else if (this.config.patchPath && existsSync(this.config.patchPath)) {
      argv.push('--patch', this.config.patchPath);
    } else if (this.config.patchPath) {
      console.warn(`[bridge] patch 文件不存在: ${this.config.patchPath}，按默认 profile 启动`);
    }
    argv.push('--profile', 'headless', '--json');
    if (record.dshSid) {
      argv.push('--session-id', record.dshSid);
    }
    argv.push('-');
    return argv;
  }

  /**
   * 按当轮绑定记录合成会话级 patch 并落盘（0600）；返回 patch 文件路径。
   * 未绑定 / 绑定链未启用 → null（回退静态 base patch）。
   */
  private resolveSessionPatch(record: SessionRecord): string | null {
    const runtime = this.mcpRuntime;
    if (!runtime || !this.config.mcp) return null;
    const bound = runtime.service.getRecord(record.sessionId);
    if (!bound || bound.plugins.length === 0) return null;

    let basePatch: string | null = null;
    if (this.config.patchPath && existsSync(this.config.patchPath)) {
      basePatch = readFileSync(this.config.patchPath, 'utf8');
    }
    const { yaml } = synthesizePatch(bound, basePatch);
    const dir = path.join(this.config.mcp.patchStateDir, record.sessionId);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'patch.yml');
    writeFileSync(file, yaml, { mode: 0o600 });
    return file;
  }

  /** 关闭会话时清理绑定记录与会话级 patch 目录。 */
  private cleanupBind(sessionId: string): void {
    if (!this.mcpRuntime) return;
    this.mcpRuntime.service.clear(sessionId);
    if (this.config.mcp) {
      const dir = path.join(this.config.mcp.patchStateDir, sessionId);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * 启动一个 turn：起 dsh headless 进程，stdin 送 input，stdout 逐行原样转发 NDJSON。
   * 首行由 HTTP 层补 bridge.session；本方法只负责引擎事件流与异常/断流处理。
   */
  startTurn(sessionId: string, input: string, sink: TurnSink): void {
    if (this.hasActiveTurn(sessionId)) {
      throw new BridgeHttpError(409, 'SESSION_BUSY', `会话 ${sessionId} 已有在途 turn，拒绝并发第二轮`);
    }
    let record = this.sessions.get(sessionId);
    if (!record) {
      // 惰性登记：客户端持已知 id 直接打 turns（如桥重启后续接），按续接处理。
      const cwd = this.resolveCwd(undefined, sessionId);
      this.ensureDirs(cwd);
      record = {
        sessionId,
        cwd,
        dshSid: sessionId,
        resumed: true,
        env: {},
        createdAt: Date.now(),
      };
      this.sessions.set(sessionId, record);
    }

    const argv = this.buildArgv(record);
    const childEnv = buildChildEnv(record);
    const file = this.config.dshCommand[0] ?? 'dsh';
    const pre = this.config.dshCommand.slice(1);

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(file, [...pre, ...argv], {
        cwd: record.cwd,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      sink.endWithError({
        type: 'error',
        code: 'SPAWN_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const turn: ActiveTurn = { child, timer: setTimeout(() => undefined, 0), stderr: '', settled: false };
    turn.timer = this.armIdleTimer(turn, sink);

    const turns = this.active.get(sessionId) ?? [];
    turns.push(turn);
    this.active.set(sessionId, turns);

    let buffer = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf-8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim() === '') continue;
        this.captureSessionId(record, line);
        sink.writeLine(line);
      }
      this.resetIdleTimer(turn, sink);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      turn.stderr = (turn.stderr + chunk.toString('utf-8')).slice(-STDERR_CAP);
    });

    child.on('close', (code, signal) => {
      clearTimeout(turn.timer);
      this.removeActiveTurn(sessionId, turn);
      if (turn.settled) return;
      turn.settled = true;
      if (code === 0) {
        sink.end();
      } else {
        sink.endWithError({
          type: 'error',
          code: 'ABNORMAL_EXIT',
          message: `dsh 进程退出 code=${code ?? 'null'} signal=${signal ?? 'null'}`,
          stderr: turn.stderr.trim() || undefined,
        });
      }
      this.triggerAfterTurn(record);
    });

    child.on('error', (err) => {
      clearTimeout(turn.timer);
      this.removeActiveTurn(sessionId, turn);
      if (turn.settled) return;
      turn.settled = true;
      sink.endWithError({
        type: 'error',
        code: 'SPAWN_ERROR',
        message: err.message,
        stderr: turn.stderr.trim() || undefined,
      });
      this.triggerAfterTurn(record);
    });

    child.stdin.write(input);
    child.stdin.end();
  }

  private captureSessionId(record: SessionRecord, line: string): void {
    if (record.dshSid) return;
    try {
      const parsed: unknown = JSON.parse(line);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        (parsed as { type?: unknown }).type === 'session' &&
        typeof (parsed as { sessionId?: unknown }).sessionId === 'string'
      ) {
        record.dshSid = (parsed as { sessionId: string }).sessionId;
      }
    } catch {
      // 非 JSON 行不影响透传
    }
  }

  private armIdleTimer(turn: ActiveTurn, sink: TurnSink): NodeJS.Timeout {
    return setTimeout(() => {
      if (turn.settled) return;
      turn.settled = true;
      this.killTurn(turn, 'IDLE_TIMEOUT');
      sink.endWithError({
        type: 'error',
        code: 'IDLE_TIMEOUT',
        message: `turn 空闲超过 ${this.config.idleTimeoutMs}ms 无输出，已终止进程`,
      });
    }, this.config.idleTimeoutMs);
  }

  private resetIdleTimer(turn: ActiveTurn, sink: TurnSink): void {
    clearTimeout(turn.timer);
    turn.timer = this.armIdleTimer(turn, sink);
  }

  private killTurn(turn: ActiveTurn, _reason: string): void {
    clearTimeout(turn.timer);
    if (!turn.child.killed) {
      turn.child.kill('SIGKILL');
    }
  }

  /** 关闭会话先走 SIGTERM，给子进程清理机会；退出等待由 closeSession 负责。 */
  private terminateTurn(turn: ActiveTurn): void {
    clearTimeout(turn.timer);
    if (!turn.child.killed) {
      turn.child.kill('SIGTERM');
    }
  }

  private removeActiveTurn(sessionId: string, turn: ActiveTurn): void {
    const turns = this.active.get(sessionId) ?? [];
    const next = turns.filter((t) => t !== turn);
    if (next.length === 0) {
      this.active.delete(sessionId);
    } else {
      this.active.set(sessionId, next);
    }
  }
}

/**
 * 校验并归一请求 env：键名合法、非敏感；敏感/受保护环境变量拒绝落库。
 * 违反任一键即整体 400，不做静默丢弃（避免调用方误以为覆盖生效）。
 */
function sanitizeRequestEnv(env: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (!ENV_KEY_RE.test(key)) {
      throw new BridgeHttpError(400, 'FORBIDDEN_ENV', `环境变量键名非法: ${key}`);
    }
    if (SENSITIVE_ENV_RE.test(key)) {
      throw new BridgeHttpError(400, 'FORBIDDEN_ENV', `环境变量 ${key} 为敏感/受保护键，禁止经请求覆盖`);
    }
    out[key] = String(value);
  }
  return out;
}

/** 组装子进程环境：父进程取运行时白名单 + 凭据透传名单（含可选扩展），请求 env 追加在后（已过敏感校验）。 */
function buildChildEnv(record: SessionRecord): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {};
  const passthrough = new Set([...PARENT_ENV_ALLOWLIST, ...PARENT_ENV_PASSTHROUGH_KEYS]);
  for (const extra of (process.env[PASSTHROUGH_ENV_LIST] ?? '').split(',')) {
    const key = extra.trim();
    if (key) passthrough.add(key);
  }
  for (const key of passthrough) {
    if (process.env[key] !== undefined) childEnv[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(record.env)) {
    childEnv[key] = value;
  }
  return childEnv;
}

/** HTTP 层可识别的带状态码错误。 */
export class BridgeHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
