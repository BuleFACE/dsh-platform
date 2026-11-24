import { Inject, Injectable, Logger } from '@nestjs/common';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import type { PgPoolLike } from './pg-pool.js';
import type { AuditEventInput, AuditEventRecord, AuditPage, AuditQuery } from './audit.types.js';

export const AUDIT_POOL = 'AUDIT_POOL';

const REDACTED = '[REDACTED]';

function redactValue(value: unknown, keys: Set<string>, depth: number): unknown {
  if (depth <= 0) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.map((item) => redactValue(item, keys, depth - 1));
  if (!value || typeof value !== 'object') return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    result[key] = keys.has(key.toLowerCase()) ? REDACTED : redactValue(item, keys, depth - 1);
  }
  return result;
}

/** 审计 payload 脱敏：递归到 4 层，键名大小写不敏感；不修改调用方对象。 */
export function sanitizeAuditPayload(
  payload: Record<string, unknown> | undefined,
  redactKeys: readonly string[],
): Record<string, unknown> | undefined {
  if (!payload) return payload;
  return redactValue(payload, new Set(redactKeys.map((k) => k.toLowerCase())), 4) as Record<string, unknown>;
}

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
 * - 未配置连接池（audit.pg.enabled=false）时记录为 no-op，查询返回空页；
 * - 所有过滤条件走参数化语句，不拼接用户输入进 SQL 文本。
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger('AuditService');
  private memoryBuffer: AuditEventRecord[] = [];
  private memorySeq = 0;

  constructor(
    @Inject(AUDIT_POOL) private readonly pool: PgPoolLike | null,
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
  ) {}

  private get memoryEnabled(): boolean {
    return Boolean(this.config.audit.memory?.enabled);
  }

  private memoryCapacity(): number {
    return Math.max(1, Number(this.config.audit.memory?.capacity) || 1000);
  }

  private writeMemory(input: AuditEventInput, ts: string): void {
    const redactKeys = this.config.audit.pg?.redactKeys ?? [];
    const record: AuditEventRecord = {
      id: `mem-${++this.memorySeq}`,
      ts,
      actor: input.actor,
      scope: input.scope,
      action: input.action,
      status: input.status,
      ...(input.resourceType ? { resourceType: input.resourceType } : {}),
      ...(input.resourceId ? { resourceId: input.resourceId } : {}),
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
      ...(input.payload ? { payload: sanitizeAuditPayload(input.payload, redactKeys) } : {}),
    };
    this.memoryBuffer.push(record);
    const capacity = this.memoryCapacity();
    if (this.memoryBuffer.length > capacity) {
      this.memoryBuffer.splice(0, this.memoryBuffer.length - capacity);
    }
  }

  async record(input: AuditEventInput): Promise<void> {
    const ts = input.ts ?? new Date().toISOString();
    if (!this.pool) {
      if (!this.memoryEnabled) return;
      this.writeMemory(input, ts);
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
          input.payload
            ? JSON.stringify(sanitizeAuditPayload(input.payload, this.config.audit.pg?.redactKeys ?? []))
            : null,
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
      let items = [...this.memoryBuffer];
      if (q.actor) items = items.filter((i) => i.actor === q.actor);
      if (q.action) items = items.filter((i) => i.action === q.action);
      if (q.sessionId) items = items.filter((i) => i.sessionId === q.sessionId);
      if (q.resourceType) items = items.filter((i) => i.resourceType === q.resourceType);
      if (q.from) items = items.filter((i) => i.ts >= String(q.from));
      if (q.to) items = items.filter((i) => i.ts <= String(q.to));
      items.sort((a, b) => b.ts.localeCompare(a.ts));
      const total = items.length;
      const pageSize = Math.min(Math.max(Number(q.pageSize) || 20, 1), 200);
      const page = Math.max(Number(q.page) || 1, 1);
      const offset = (page - 1) * pageSize;
      return { items: items.slice(offset, offset + pageSize), total, page, pageSize };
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

  /** 按保留策略清理旧审计；返回清理行数。retentionDays<=0 或未启 PG 时 no-op。 */
  async prune(retentionDays = this.config.audit.pg?.retentionDays ?? 0): Promise<number> {
    if (!this.pool || retentionDays <= 0) return 0;
    const result = await this.pool.query(
      `DELETE FROM audit_events WHERE ts < now() - make_interval(days => $1) RETURNING id`,
      [retentionDays],
    );
    return result.rows.length;
  }

  get ingestToken(): string {
    return this.config.audit.ingestToken;
  }

  get adminToken(): string {
    return this.config.audit.adminToken;
  }
}
