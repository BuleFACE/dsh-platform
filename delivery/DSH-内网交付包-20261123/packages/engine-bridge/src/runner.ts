import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type {
  BridgeConfig,
  BridgeErrorEvent,
  OpenSessionRequest,
  SessionRecord,
} from './types.js';

/** 会话句柄合法字符集：字母数字开头，可含 . _ -。 */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** stderr 收集上限（字节），超出只保留尾部。 */
const STDERR_CAP = 8192;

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

export class EngineRunner {
  private readonly config: BridgeConfig;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly active = new Map<string, ActiveTurn[]>();
  version = 'unknown';

  constructor(config: BridgeConfig) {
    this.config = config;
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
    const cwd = req.cwd?.trim() || this.config.defaultCwd;
    const env = { ...(req.env ?? {}) };

    if (req.sessionId !== undefined && req.sessionId !== '') {
      if (!SESSION_ID_RE.test(req.sessionId)) {
        throw new BridgeHttpError(400, 'INVALID_SESSION_ID', 'sessionId 含非法字符');
      }
      const existing = this.sessions.get(req.sessionId);
      if (existing) {
        return existing;
      }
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

  /** 关闭会话：杀掉活动 turn 进程并移除登记；磁盘会话数据保留。幂等。 */
  closeSession(sessionId: string): void {
    const turns = this.active.get(sessionId) ?? [];
    for (const turn of turns) {
      turn.settled = true;
      this.killTurn(turn, 'SESSION_CLOSED');
    }
    this.active.delete(sessionId);
    this.sessions.delete(sessionId);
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
    if (this.config.patchPath && existsSync(this.config.patchPath)) {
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
   * 启动一个 turn：起 dsh headless 进程，stdin 送 input，stdout 逐行原样转发 NDJSON。
   * 首行由 HTTP 层补 bridge.session；本方法只负责引擎事件流与异常/断流处理。
   */
  startTurn(sessionId: string, input: string, sink: TurnSink): void {
    let record = this.sessions.get(sessionId);
    if (!record) {
      // 惰性登记：客户端持已知 id 直接打 turns（如桥重启后续接），按续接处理。
      record = {
        sessionId,
        cwd: this.config.defaultCwd,
        dshSid: sessionId,
        resumed: true,
        env: {},
        createdAt: Date.now(),
      };
      this.sessions.set(sessionId, record);
    }

    const argv = this.buildArgv(record);
    const childEnv = { ...process.env, ...record.env };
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
