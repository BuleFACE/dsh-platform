import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface AuditEvent {
  ts: string;
  type: string;
  sessionId?: string;
  pod?: string;
  message: string;
  detail?: Record<string, unknown>;
}

/**
 * 审计日志：内存环形缓冲（供 /v1/status 复核）+ JSONL 追加落盘（重启可追溯）。
 * 覆盖 allocate / release / sticky / migrate / probe-rebuild / probe-recovered /
 * idle-ttl-reclaim / drain-recycle / deploy-create / deploy-upgrade / pod-gone。
 */
export class AuditLog {
  private readonly events: AuditEvent[] = [];

  constructor(
    private readonly filePath: string,
    private readonly capacity = 500,
  ) {}

  record(type: string, message: string, fields: { sessionId?: string; pod?: string; detail?: Record<string, unknown> } = {}): void {
    const event: AuditEvent = {
      ts: new Date().toISOString(),
      type,
      message,
      sessionId: fields.sessionId,
      pod: fields.pod,
      detail: fields.detail,
    };
    this.events.push(event);
    if (this.events.length > this.capacity) this.events.shift();

    if (this.filePath) {
      mkdirSync(dirname(this.filePath), { recursive: true });
      appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, 'utf8');
    }
  }

  list(): AuditEvent[] {
    return [...this.events];
  }

  get persisted(): boolean {
    return Boolean(this.filePath) && existsSync(this.filePath);
  }
}
