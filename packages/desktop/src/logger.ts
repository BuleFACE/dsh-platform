import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

/**
 * 壳日志：同时写控制台与日志文件，行首带 ISO 时间戳。
 * 纪律：只记录事件名与非敏感字段（PID、端口、URL、文案），绝不记录环境变量值、token、密钥。
 *
 * 抗管道断开：控制台镜像一旦写失败（如父进程关闭 stdout 管道导致 EPIPE），立即永久停用控制台镜像，
 * 只保留文件日志，避免“写日志抛错 → 未捕获异常 → 兜底再写日志”的递归刷屏。
 */
export class ShellLogger {
  private readonly logFile: string;
  /** 控制台镜像是否已失效（失效后只落文件） */
  private consoleBroken = false;

  constructor(logFile: string) {
    this.logFile = logFile;
    mkdirSync(path.dirname(logFile), { recursive: true });
  }

  /** 停用控制台镜像（致命兜底阶段调用，确保兜底日志不会再触发管道错误）。 */
  silenceConsole(): void {
    this.consoleBroken = true;
  }

  private safe(value: unknown): string {
    if (typeof value === 'string') return value;
    return String(value);
  }

  private write(level: string, event: string, fields?: Record<string, unknown>): void {
    const ts = new Date().toISOString();
    const fieldText = fields
      ? ` ${Object.entries(fields).map(([k, v]) => `${k}=${this.safe(v)}`).join(' ')}`
      : '';
    const line = `[${ts}] ${level} ${event}${fieldText}`;
    if (!this.consoleBroken) {
      try {
        console.log(line);
      } catch {
        this.consoleBroken = true;
      }
    }
    try {
      appendFileSync(this.logFile, `${line}\n`, 'utf8');
    } catch {
      // 日志写盘失败不阻断主流程
    }
  }

  info(event: string, fields?: Record<string, unknown>): void {
    this.write('INFO', event, fields);
  }

  warn(event: string, fields?: Record<string, unknown>): void {
    this.write('WARN', event, fields);
  }

  error(event: string, fields?: Record<string, unknown>): void {
    this.write('ERROR', event, fields);
  }
}
