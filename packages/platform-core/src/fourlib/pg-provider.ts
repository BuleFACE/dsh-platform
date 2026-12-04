/**
 * 四库 PG provider（IMP-5）：`FourLibProvider` 的真实 SQL 实现。
 *
 * 硬约束：
 * - list / get / upsert / delete 全部走参数化语句，谓词恒带
 *   `resource_type + scope + scope_id`（get/delete 再带 key），禁止全表扫描后内存过滤；
 * - 唯一性由 SQL 唯一约束 `uq_fourlib_resource (resource_type, scope, scope_id, key)` 保证；
 * - 身份枚举 / 空值约束先在内存侧 `validateIdentity` 校验，SQL CHECK 兜底；
 * - 归属校验不在本层（provider 只按选择器存取），由 service / 端口层归属注册表断言。
 */
import { toIso } from '../common/time.js';
import type { FourLibResource, ResourceIdentity, ResourceInput } from './fourlib.types.js';
import { normalizeScopeId, validateIdentity } from './fourlib.types.js';
import type { FourLibProvider, ResourceSelector } from './provider.js';
import type { PgPoolLike, PgQueryRow } from './pg-pool.js';

function rowToResource(row: PgQueryRow): FourLibResource {
  return {
    resourceType: String(row.resource_type) as FourLibResource['resourceType'],
    scope: String(row.scope) as FourLibResource['scope'],
    scopeId: row.scope_id === null || row.scope_id === undefined ? null : String(row.scope_id),
    key: String(row.key),
    value: String(row.value),
    ...(row.label !== null && row.label !== undefined ? { label: String(row.label) } : {}),
    ...(row.payload && typeof row.payload === 'object'
      ? { payload: row.payload as Record<string, unknown> }
      : {}),
    createdAt: toIso(row.created_at, 'pg_provider.created_at'),
    updatedAt: toIso(row.updated_at, 'pg_provider.updated_at'),
  };
}

export class PgFourLibProvider implements FourLibProvider {
  constructor(private readonly pool: PgPoolLike) {}

  async upsert(input: ResourceInput): Promise<FourLibResource> {
    validateIdentity({
      scope: input.scope,
      resourceType: input.resourceType,
      scopeId: input.scopeId,
      key: input.key,
    });
    const scopeId = normalizeScopeId(input.scope, input.scopeId);
    const key = input.key.trim();
    const payload = input.payload ? JSON.stringify(input.payload) : null;

    // 先按完整身份谓词 UPDATE；命中则保留原 createdAt。
    // 不依赖 ON CONFLICT 推断：platform 层 scope_id 恒为 NULL，PG 唯一索引中 NULL 视为互异，
    // 冲突目标推断对 NULL 列不可靠。
    const updated = await this.pool.query(
      `UPDATE fourlib_resources
         SET value = $5, label = $6, payload = $7::jsonb, updated_at = now()
       WHERE resource_type = $1 AND scope = $2 AND scope_id IS NOT DISTINCT FROM $3 AND key = $4
       RETURNING created_at, updated_at`,
      [input.resourceType, input.scope, scopeId, key, input.value, input.label ?? null, payload],
    );
    let row = updated.rows[0];

    if (!row) {
      const inserted = await this.pool.query(
        `INSERT INTO fourlib_resources
           (resource_type, scope, scope_id, key, value, label, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
         RETURNING created_at, updated_at`,
        [input.resourceType, input.scope, scopeId, key, input.value, input.label ?? null, payload],
      );
      row = inserted.rows[0];
    }

    return {
      resourceType: input.resourceType,
      scope: input.scope,
      scopeId,
      key,
      value: input.value,
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
      createdAt: String(row?.created_at ?? new Date().toISOString()),
      updatedAt: String(row?.updated_at ?? new Date().toISOString()),
    };
  }

  async list(selector: ResourceSelector): Promise<FourLibResource[]> {
    validateIdentity({
      scope: selector.scope,
      resourceType: selector.resourceType,
      scopeId: selector.scopeId,
      key: 'list-scope-placeholder',
    });
    const result = await this.pool.query(
      `SELECT * FROM fourlib_resources
       WHERE resource_type = $1 AND scope = $2 AND scope_id IS NOT DISTINCT FROM $3
       ORDER BY key ASC`,
      [selector.resourceType, selector.scope, selector.scopeId],
    );
    return result.rows.map(rowToResource);
  }

  async get(identity: ResourceIdentity): Promise<FourLibResource | null> {
    validateIdentity({
      scope: identity.scope,
      resourceType: identity.resourceType,
      scopeId: identity.scopeId,
      key: identity.key,
    });
    const result = await this.pool.query(
      `SELECT * FROM fourlib_resources
       WHERE resource_type = $1 AND scope = $2 AND scope_id IS NOT DISTINCT FROM $3 AND key = $4`,
      [identity.resourceType, identity.scope, identity.scopeId, identity.key],
    );
    const row = result.rows[0];
    return row ? rowToResource(row) : null;
  }

  async delete(identity: ResourceIdentity): Promise<boolean> {
    validateIdentity({
      scope: identity.scope,
      resourceType: identity.resourceType,
      scopeId: identity.scopeId,
      key: identity.key,
    });
    const result = await this.pool.query(
      `DELETE FROM fourlib_resources
       WHERE resource_type = $1 AND scope = $2 AND scope_id IS NOT DISTINCT FROM $3 AND key = $4
       RETURNING id`,
      [identity.resourceType, identity.scope, identity.scopeId, identity.key],
    );
    return result.rows.length > 0;
  }

  async listAll(): Promise<FourLibResource[]> {
    const result = await this.pool.query(
      `SELECT * FROM fourlib_resources
       ORDER BY resource_type ASC, scope ASC, scope_id ASC, key ASC`,
    );
    return result.rows.map(rowToResource);
  }
}
