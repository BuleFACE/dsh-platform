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
 * - 未配置连接池（audit.pg.enabled=false）时写入内存环形缓冲，查询可查；
 * - PG 运行期故障（抖动/断连/冲突）时降级写入有界内存缓冲（降级缓冲），累计失败计数并打 WARN，
 *   重启前可查；PG 恢复后按序补写回 PG，不静默丢事件；
 * - 所有过滤条件走参数化语句，不拼接用户输入进 SQL 文本。
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger('AuditService');
  private memoryBuffer: AuditEventRecord[] = [];
  /** PG 写入失败后兜底的降级缓冲（有界环形），PG 恢复后由 backfillDegraded 补写回 PG */
  private degradedBuffer: AuditEventRecord[] = [];
  private memorySeq = 0;
  /** PG 写入失败累计次数（可观测计数；不随缓冲淘汰清零） */
  private degradedFailures = 0;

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

  private redactKeys(): readonly string[] {
    return this.config.audit.pg?.redactKeys ?? [];
  }

  private buildRecord(input: AuditEventInput, ts: string): AuditEventRecord {
    return {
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
      ...(input.payload ? { payload: sanitizeAuditPayload(input.payload, this.redactKeys()) } : {}),
    };
  }

  private pushBounded(buffer: AuditEventRecord[], record: AuditEventRecord): void {
    buffer.push(record);
    const capacity = this.memoryCapacity();
    if (buffer.length > capacity) {
      buffer.splice(0, buffer.length - capacity);
    }
  }

  private insertRecord(record: AuditEventRecord): Promise<unknown> {
    return this.pool!.query(
      `INSERT INTO audit_events
         (ts, actor, scope, action, resource_type, resource_id, request_id, session_id, status, latency_ms, payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
      [
        record.ts,
        record.actor,
        record.scope,
        record.action,
        record.resourceType ?? null,
        record.resourceId ?? null,
        record.requestId ?? null,
        record.sessionId ?? null,
        record.status,
        record.latencyMs ?? null,
        record.payload ? JSON.stringify(record.payload) : null,
      ],
    );
  }

  async record(input: AuditEventInput): Promise<void> {
    const ts = input.ts ?? new Date().toISOString();
    if (!this.pool) {
      if (!this.memoryEnabled) return;
      this.pushBounded(this.memoryBuffer, this.buildRecord(input, ts));
      return;
    }
    try {
      await this.insertRecord({
        id: '',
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
        ...(input.payload
          ? { payload: sanitizeAuditPayload(input.payload, this.redactKeys()) }
          : {}),
      });
      // PG 已恢复：把此前降级缓冲的事件按序补写回 PG
      if (this.degradedBuffer.length > 0) {
        await this.backfillDegraded();
      }
    } catch (error) {
      this.degradedFailures += 1;
      if (!this.memoryEnabled) {
        this.logger.warn(
          `审计写入失败且内存缓冲未启用，事件未能保留（累计失败 ${this.degradedFailures} 次）：${String(error)}`,
        );
        return;
      }
      this.pushBounded(this.degradedBuffer, this.buildRecord(input, ts));
      this.logger.warn(
        `审计 PG 写入失败，已降级写入内存缓冲（累计失败 ${this.degradedFailures} 次，缓冲 ${this.degradedBuffer.length}/${this.memoryCapacity()}，重启前可查，PG 恢复后补写）：${String(error)}`,
      );
    }
  }

  /** PG 恢复后把降级缓冲中的事件按序补写回 PG；补写失败的留在缓冲等待下一轮重试。 */
  async backfillDegraded(): Promise<{ flushed: number; pending: number }> {
    if (!this.pool || this.degradedBuffer.length === 0) {
      return { flushed: 0, pending: this.degradedBuffer.length };
    }
    let flushed = 0;
    while (this.degradedBuffer.length > 0) {
      const record = this.degradedBuffer[0]!;
      try {
        await this.insertRecord(record);
        this.degradedBuffer.shift();
        flushed += 1;
      } catch (error) {
        this.logger.warn(`降级审计事件补写失败（保留在内存缓冲，待下一轮重试）：${String(error)}`);
        break;
      }
    }
    return { flushed, pending: this.degradedBuffer.length };
  }

  /** PG 写入失败累计次数（可观测计数）。 */
  get degradedFailureCount(): number {
    return this.degradedFailures;
  }

  /** 当前降级缓冲滞留条数。 */
  get degradedBufferSize(): number {
    return this.degradedBuffer.length;
  }

  async ingest(events: AuditEventInput[]): Promise<{ accepted: number }> {
    for (const event of events) {
      await this.record(event);
    }
    return { accepted: events.length };
  }

  private filterInMemory(items: AuditEventRecord[], q: AuditQuery): AuditEventRecord[] {
    let list = [...items];
    if (q.actor) list = list.filter((i) => i.actor === q.actor);
    if (q.action) list = list.filter((i) => i.action === q.action);
    if (q.sessionId) list = list.filter((i) => i.sessionId === q.sessionId);
    if (q.resourceType) list = list.filter((i) => i.resourceType === q.resourceType);
    if (q.from) list = list.filter((i) => i.ts >= String(q.from));
    if (q.to) list = list.filter((i) => i.ts <= String(q.to));
    return list.sort((a, b) => b.ts.localeCompare(a.ts));
  }

  async query(q: AuditQuery): Promise<AuditPage> {
    const pageSize = Math.min(Math.max(Number(q.pageSize) || 20, 1), 200);
    const page = Math.max(Number(q.page) || 1, 1);
    const offset = (page - 1) * pageSize;

    if (!this.pool) {
      if (!this.memoryEnabled) return { items: [], total: 0, page: 1, pageSize: 20 };
      const items = this.filterInMemory(this.memoryBuffer, q);
      return { items: items.slice(offset, offset + pageSize), total: items.length, page, pageSize };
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
    const pgTotal = Number(countResult.rows[0]?.total ?? 0);

    params.push(pageSize, offset);
    const listResult = await this.pool.query(
      `SELECT * FROM audit_events ${where} ORDER BY ts DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const pgItems = listResult.rows.map(rowToRecord);

    // 降级缓冲为空：直接返回 PG 分页结果（PG 侧已按 offset/pageSize 切片，不再二次切片）。
    if (this.degradedBuffer.length === 0) {
      return { items: pgItems, total: pgTotal, page, pageSize };
    }

    // 降级缓冲中尚未补写回 PG 的事件一并返回（有界、短暂滞留），保证故障窗口内审计重启前可查。
    const degraded = this.filterInMemory(this.degradedBuffer, q);
    const items = [...pgItems, ...degraded].sort((a, b) => b.ts.localeCompare(a.ts));
    return { items: items.slice(offset, offset + pageSize), total: pgTotal + degraded.length, page, pageSize };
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
