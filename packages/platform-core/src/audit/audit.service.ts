import { Inject, Injectable, Logger } from '@nestjs/common';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import type { PgPoolLike } from './pg-pool.js';
import type { AuditEventInput, AuditEventRecord, AuditPage, AuditQuery } from './audit.types.js';

export const AUDIT_POOL = 'AUDIT_POOL';

function rowToRecord(row: Record<string, unknown>): AuditEventRecord {
  return {
    id: String(row.id ?? ''),
    ts: String(row.ts ?? ''),
    actor: String(row.actor ?? ''),
    scope: String(row.scope ?? 'platform') as AuditEventRecord['scope'],
    action: String(row.action ?? ''),
    ...(row.resource_type ? { resourceType: String(row.resource_type) } : {}),
    ...(row.resource_id ? { resourceId: String(row.resource_id) } : {}),
    ...(row.request_id ? { requestId: String(row.request_id) } : {}),
    ...(row.session_id ? { sessionId: String(row.session_id) } : {}),
    status: String(row.status ?? 'unknown') as AuditEventRecord['status'],
    ...(row.latency_ms !== null && row.latency_ms !== undefined ? { latencyMs: Number(row.latency_ms) } : {}),
    ...(row.payload && typeof row.payload === 'object' ? { payload: row.payload as Record<string, unknown> } : {}),
  };
}

/**
 * 审计写入/查询服务。
 * - 写入失败只记日志、不抛异常（审计降级不阻断主流程）；
 * - 未配置连接池（audit.pg.enabled=false）时落内存环形缓冲（可显式关闭），查询走内存过滤/分页；
 * - 所有过滤条件走参数化语句，不拼接用户输入进 SQL 文本。
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger('AuditService');

  /** PG 关闭时兜底的进程内环形缓冲（local 缺省开启；重启即失，生产须走 audit PG） */
  private readonly memoryBuffer: AuditEventRecord[] = [];
  private memorySeq = 0;

  constructor(
    @Inject(AUDIT_POOL) private readonly pool: PgPoolLike | null,
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
  ) {}

  private get memoryEnabled(): boolean {
    return Boolean(this.config.audit.memory?.enabled ?? true);
  }

  private get memoryCapacity(): number {
    return Math.max(1, Number(this.config.audit.memory?.capacity) || 1000);
  }

  private writeMemory(input: AuditEventInput, ts: string): void {
    this.memorySeq += 1;
    const record: AuditEventRecord = {
      id: `mem-${this.memorySeq}`,
      ts,
      actor: input.actor,
      scope: input.scope,
      action: input.action,
      ...(input.resourceType ? { resourceType: input.resourceType } : {}),
      ...(input.resourceId ? { resourceId: input.resourceId } : {}),
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      status: input.status,
      ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
      ...(input.payload ? { payload: input.payload } : {}),
    };
    this.memoryBuffer.push(record);
    if (this.memoryBuffer.length > this.memoryCapacity) {
      this.memoryBuffer.splice(0, this.memoryBuffer.length - this.memoryCapacity);
    }
  }

  async record(input: AuditEventInput): Promise<void> {
    const ts = input.ts ?? new Date().toISOString();
    if (!this.pool) {
      if (this.memoryEnabled) this.writeMemory(input, ts);
      return;
    }
    try {
      await this.pool.query(
        `INSERT INTO audit_events
           (ts, actor, scope, action, resource_type, resource_id, request_id, session_id, status, latency_ms, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
        [
          ts,
          input.actor,
          input.scope,
          input.action,
          input.resourceType ?? null,
          input.resourceId ?? null,
          input.requestId ?? null,
          input.sessionId ?? null,
          input.status,
          input.latencyMs ?? null,
          input.payload ? JSON.stringify(input.payload) : null,
        ],
      );
    } catch (error) {
      this.logger.warn(`审计写入降级：${String(error)}`);
    }
  }

  async ingest(events: AuditEventInput[]): Promise<{ accepted: number }> {
    for (const event of events) {
      await this.record(event);
    }
    return { accepted: events.length };
  }

  async query(q: AuditQuery): Promise<AuditPage> {
    if (!this.pool) {
      if (!this.memoryEnabled) return { items: [], total: 0, page: 1, pageSize: 20 };
      const filtered = [...this.memoryBuffer]
        .sort((a, b) => b.ts.localeCompare(a.ts))
        .filter((event) => {
          if (q.actor && event.actor !== q.actor) return false;
          if (q.action && event.action !== q.action) return false;
          if (q.sessionId && event.sessionId !== q.sessionId) return false;
          if (q.resourceType && event.resourceType !== q.resourceType) return false;
          if (q.from && event.ts < q.from) return false;
          if (q.to && event.ts > q.to) return false;
          return true;
        });
      const pageSize = Math.min(Math.max(Number(q.pageSize) || 20, 1), 200);
      const page = Math.max(Number(q.page) || 1, 1);
      const offset = (page - 1) * pageSize;
      const items = filtered.slice(offset, offset + pageSize);
      return { items, total: filtered.length, page, pageSize };
    }

    const conditions: string[] = [];
    const params: unknown[] = [];
    const push = (column: string, value: string | undefined): void => {
      if (value === undefined || value === '') return;
      params.push(value);
      conditions.push(`${column} = $${params.length}`);
    };
    push('actor', q.actor);
    push('action', q.action);
    push('session_id', q.sessionId);
    push('resource_type', q.resourceType);
    if (q.from) {
      params.push(q.from);
      conditions.push(`ts >= $${params.length}`);
    }
    if (q.to) {
      params.push(q.to);
      conditions.push(`ts <= $${params.length}`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const countResult = await this.pool.query(`SELECT COUNT(*) AS total FROM audit_events ${where}`, params);
    const total = Number(countResult.rows[0]?.total ?? 0);

    const pageSize = Math.min(Math.max(Number(q.pageSize) || 20, 1), 200);
    const page = Math.max(Number(q.page) || 1, 1);
    const offset = (page - 1) * pageSize;
    params.push(pageSize, offset);

    const listResult = await this.pool.query(
      `SELECT * FROM audit_events ${where} ORDER BY ts DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    return { items: listResult.rows.map(rowToRecord), total, page, pageSize };
  }

  get ingestToken(): string {
    return this.config.audit.ingestToken;
  }

  get adminToken(): string {
    return this.config.audit.adminToken;
  }
}
