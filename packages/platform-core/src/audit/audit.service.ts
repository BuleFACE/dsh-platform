import { Inject, Injectable, Logger } from '@nestjs/common';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import type { PgPoolLike } from './pg-pool.js';
import {
  AUDIT_PRINCIPAL_PAYLOAD_KEY,
  formatAuditActor,
  isAuditActorType,
  principalFromActor,
  type AuditEventInput,
  type AuditEventRecord,
  type AuditPage,
  type AuditPrincipalRecord,
  type AuditQuery,
} from './audit.types.js';

export const AUDIT_POOL = 'AUDIT_POOL';

const REDACTED = '[REDACTED]';

/** payload 里承载组织维度的键名（调用方显式给了就按给的来，两种写法都收）。 */
export const AUDIT_ORG_ID_PAYLOAD_KEYS = ['orgId', 'org_id'] as const;

/**
 * B35-I05：解析本次审计的组织维度（`audit_events.org_id`）。优先级：
 *   1. `payload.orgId` / `payload.org_id`（调用方对本条事件最清楚，按条生效）；
 *   2. 装配面 `org.orgId`（可信单租户映射，与 c7/events 面同一口径）；
 *   3. 都没有 → `null`。
 *
 * **绝不为缺组织的事件编造 org_id**：历史行留 NULL 不回填，新行也宁可留空，
 * 也不写「default / unknown」这类假值把归属伪造出来。空串/纯空白一律当没给。
 */
export function resolveAuditOrgId(payload: Record<string, unknown> | undefined, fallback?: string): string | null {
  if (payload !== undefined && payload !== null) {
    for (const key of AUDIT_ORG_ID_PAYLOAD_KEYS) {
      const raw = payload[key];
      if (typeof raw === 'string' && raw.trim() !== '') return raw.trim();
    }
  }
  const fromConfig = typeof fallback === 'string' ? fallback.trim() : '';
  return fromConfig === '' ? null : fromConfig;
}

/** PG `undefined_column`（42703）：002 迁移未应用时 org_id 列还不存在。 */
function isUndefinedColumnError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  return (error as { code?: unknown }).code === '42703';
}

/** payload 里已带主体时读出来（形状不对就当没有，别让脏值挡住推导）。 */
function readPrincipalFromPayload(payload: Record<string, unknown> | undefined): AuditPrincipalRecord | undefined {
  if (payload === undefined || payload === null) return undefined;
  const raw = payload[AUDIT_PRINCIPAL_PAYLOAD_KEY];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const type = value.type;
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  if (!isAuditActorType(type) || id === '') return undefined;
  return {
    type,
    id,
    ...(typeof value.executorId === 'string' && value.executorId !== '' ? { executorId: value.executorId } : {}),
    ...(typeof value.homeId === 'string' && value.homeId !== '' ? { homeId: value.homeId } : {}),
  };
}

/**
 * B29-I07：解析本次审计的主体。优先级：
 *   1. 入参 `principal`（显式给的最可信）；
 *   2. `payload.principal`（调用方自己已经拼好）；
 *   3. 从 `actor` 推导（`agent:agt_x` → agent/agt_x；`platform` → system/platform；裸串 → user/裸串）。
 */
export function resolveAuditPrincipal(
  input: Pick<AuditEventInput, 'actor' | 'principal' | 'payload'>,
): AuditPrincipalRecord {
  const explicit = input.principal;
  if (explicit !== undefined && explicit !== null && isAuditActorType(explicit.type)) {
    const id = typeof explicit.id === 'string' ? explicit.id.trim() : '';
    if (id !== '') {
      return {
        type: explicit.type,
        id,
        ...(typeof explicit.executorId === 'string' && explicit.executorId !== ''
          ? { executorId: explicit.executorId }
          : {}),
        ...(typeof explicit.homeId === 'string' && explicit.homeId !== ''
          ? { homeId: explicit.homeId }
          : {}),
      };
    }
  }
  const fromPayload = readPrincipalFromPayload(input.payload);
  if (fromPayload !== undefined) return fromPayload;
  return principalFromActor(input.actor);
}

/**
 * B29-I07：actor 串。**老调用方给的 actor 一律原样保留**（改老口径会让历史行与新行对不上，
 * 且 `query({actor})` 是精确匹配）；只有没给 actor 时才用主体推导出 `<type>:<id>`。
 */
export function resolveAuditActor(input: Pick<AuditEventInput, 'actor' | 'principal' | 'payload'>): string {
  const raw = typeof input.actor === 'string' ? input.actor.trim() : '';
  if (raw !== '') return raw;
  return formatAuditActor(resolveAuditPrincipal(input));
}

/** 把主体并进 payload（`payload.principal` 由服务端统一落，不靠调用方记得）。 */
export function withAuditPrincipal(
  payload: Record<string, unknown> | undefined,
  principal: AuditPrincipalRecord,
): Record<string, unknown> {
  return { ...(payload ?? {}), [AUDIT_PRINCIPAL_PAYLOAD_KEY]: principal };
}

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
  /** B35-I05：org_id 列缺失（002 迁移未应用）的 WARN 只打一次，避免每条审计刷屏 */
  private orgIdColumnWarned = false;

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

  /**
   * B29-I07：记录形状的唯一构造点（内存缓冲、PG 写入、降级缓冲、补写全走这里）。
   * 主体推导与 `payload.principal` 落盘只在这里做一次——早前 `record()` 与 `buildRecord()`
   * 各拼一遍，加字段时必然漏一处。
   */
  private buildRecord(input: AuditEventInput, ts: string, id: string): AuditEventRecord {
    const principal = resolveAuditPrincipal(input);
    const actor = resolveAuditActor(input);
    return {
      id,
      ts,
      actor,
      scope: input.scope,
      action: input.action,
      status: input.status,
      ...(input.resourceType ? { resourceType: input.resourceType } : {}),
      ...(input.resourceId ? { resourceId: input.resourceId } : {}),
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
      // 主体先并进去，再统一脱敏：主体里的 id 是标识不是秘密，但仍受 redactKeys 约束
      payload: sanitizeAuditPayload(withAuditPrincipal(input.payload, principal), this.redactKeys()),
    };
  }

  private pushBounded(buffer: AuditEventRecord[], record: AuditEventRecord): void {
    buffer.push(record);
    const capacity = this.memoryCapacity();
    if (buffer.length > capacity) {
      buffer.splice(0, buffer.length - capacity);
    }
  }

  /**
   * B35-I05：写一行审计。`org_id` 显式给（见 `resolveAuditOrgId`），不再靠 payload 里翻。
   *
   * 列顺序：`org_id` 追加在末尾（$12），既有 $1..$11 的位置口径一律不动——老库/老工具按位置读参不受影响。
   * 兜底：002 迁移尚未应用的库（42703 undefined_column）降级为不写 org_id 并打一次 WARN，
   * 宁可本条少组织维度，也不要整条审计写失败把事件全丢进降级缓冲。
   */
  private async insertRecord(record: AuditEventRecord): Promise<unknown> {
    const base = [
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
    ];
    try {
      return await this.pool!.query(
        `INSERT INTO audit_events
           (ts, actor, scope, action, resource_type, resource_id, request_id, session_id, status, latency_ms, payload, org_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)`,
        [...base, resolveAuditOrgId(record.payload, this.config.org?.orgId)],
      );
    } catch (error) {
      if (!isUndefinedColumnError(error) || this.orgIdColumnWarned) throw error;
      this.orgIdColumnWarned = true;
      this.logger.warn(
        '审计表缺 org_id 列（002_audit_org_id 迁移未应用），本条及后续记录暂不写组织维度；请先执行 audit 迁移后再恢复：' +
          String(error),
      );
      return await this.pool!.query(
        `INSERT INTO audit_events
           (ts, actor, scope, action, resource_type, resource_id, request_id, session_id, status, latency_ms, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
        base,
      );
    }
  }

  async record(input: AuditEventInput): Promise<void> {
    const ts = input.ts ?? new Date().toISOString();
    if (!this.pool) {
      if (!this.memoryEnabled) return;
      this.memorySeq += 1;
      this.pushBounded(this.memoryBuffer, this.buildRecord(input, ts, `mem-${this.memorySeq}`));
      return;
    }
    try {
      // id 由 PG 的 DEFAULT/序列负责，这里传空串只占位（`insertRecord` 不写 id 列）
      await this.insertRecord(this.buildRecord(input, ts, ''));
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
      this.memorySeq += 1;
      this.pushBounded(this.degradedBuffer, this.buildRecord(input, ts, `mem-${this.memorySeq}`));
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
