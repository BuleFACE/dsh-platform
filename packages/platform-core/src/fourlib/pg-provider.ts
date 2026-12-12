/**
 * 四库 PG provider（IMP-5）：`FourLibProvider` 的真实 SQL 实现。
 *
 * 硬约束：
 * - list / get / upsert / delete / listAll 全部走参数化语句，谓词恒带
 *   `org_id + resource_type + scope + scope_id`（get/delete/upsert 再带 key），禁止全表扫描后内存过滤；
 * - 租户谓词只有两种形态（B35-I10），按 orgId 是否为空二选一，**不是** `IS NOT DISTINCT FROM`：
 *     非空 → `org_id = $n`        吃得到 004 的 uq_fourlib_resource_org_scoped / _org_platform 前缀
 *     NULL → `org_id IS NULL`     吃得到 004 的 uq_fourlib_resource_legacy_scoped / _legacy_platform
 *   用 `org_id = $1` + NULL 参数不行（NULL 让谓词判 UNKNOWN，连未绑定组织的存量行都读不到），
 *   用 `org_id IS NOT DISTINCT FROM $1` 又吃不到 btree 索引（该表达式没有索引算子），
 *   所以两种形态各自成型：语义要 NULL 安全，性能要索引命中，二者不能靠一个写法兼得；
 * - 唯一性由 004 的四条部分唯一索引保证（org_id 非空走 (org_id, ...) 前缀，NULL 行走 legacy 索引）；
 * - 身份枚举 / 空值约束先在内存侧 `validateIdentity` 校验，SQL CHECK 兜底；
 * - 归属校验不在本层（provider 只按选择器存取），由 service / 端口层归属注册表断言。
 *
 * orgId 从哪来：`ResourceInput.orgId` / `ResourceSelector.orgId` / 身份对象上的 orgId 显式传入时优先，
 * 否则回退到实例绑定的组织（`new PgFourLibProvider(pool, { orgId })`），都没绑 = null（未绑定组织）。
 * 之所以要实例绑定：`merge.ts` / `params.ts` 拼选择器时只带 scope + scopeId，请求级 provider 实例
 * 让整条读链路无条件带上租户谓词，不必逐个改调用方。
 */
import { toIso } from '../common/time.js';
import type { FourLibResource, ResourceIdentity, ResourceInput } from './fourlib.types.js';
import { normalizeOrgId, normalizeScopeId, validateIdentity } from './fourlib.types.js';
import type { FourLibProvider, FourLibProviderOptions, ResourceSelector } from './provider.js';
import { resolveOrgId } from './provider.js';
import type { PgPoolLike, PgQueryRow } from './pg-pool.js';

function rowOrgId(row: PgQueryRow): string | null {
  return row.org_id === null || row.org_id === undefined ? null : String(row.org_id);
}

function rowToResource(row: PgQueryRow): FourLibResource {
  return {
    resourceType: String(row.resource_type) as FourLibResource['resourceType'],
    scope: String(row.scope) as FourLibResource['scope'],
    scopeId: row.scope_id === null || row.scope_id === undefined ? null : String(row.scope_id),
    key: String(row.key),
    orgId: rowOrgId(row),
    value: String(row.value),
    ...(row.label !== null && row.label !== undefined ? { label: String(row.label) } : {}),
    ...(row.payload && typeof row.payload === 'object'
      ? { payload: row.payload as Record<string, unknown> }
      : {}),
    createdAt: toIso(row.created_at, 'pg_provider.created_at'),
    updatedAt: toIso(row.updated_at, 'pg_provider.updated_at'),
  };
}

/**
 * 位置参数累加器：占位符编号跟着实际入参走，org_id 缺席（NULL）时后续编号自动前移。
 * 与 pg-ownership.ts 共用（同一套租户谓词口径，两处各写一遍迟早会漂）。
 */
export class ParamBag {
  readonly values: unknown[] = [];

  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

/**
 * 租户谓词：非空 → `org_id = $n`（索引前缀）；NULL → `org_id IS NULL`（legacy 部分索引）。
 * 两条主查询路径各自命中 004 建的对应索引，不做「全表扫描后内存过滤」。
 */
export function orgPredicate(bag: ParamBag, orgId: string | null): string {
  return orgId === null ? 'org_id IS NULL' : `org_id = ${bag.add(orgId)}`;
}

/** INSERT 的 org_id 列值：有组织 → 占位符；无组织 → 字面 NULL（不是空串，空串已在上游折叠） */
export function orgValue(bag: ParamBag, orgId: string | null): string {
  return orgId === null ? 'NULL' : bag.add(orgId);
}

export class PgFourLibProvider implements FourLibProvider {
  private readonly boundOrgId: string | null;

  constructor(
    private readonly pool: PgPoolLike,
    options: FourLibProviderOptions = {},
  ) {
    this.boundOrgId = normalizeOrgId(options.orgId);
  }

  async upsert(input: ResourceInput): Promise<FourLibResource> {
    validateIdentity({
      scope: input.scope,
      resourceType: input.resourceType,
      scopeId: input.scopeId,
      key: input.key,
    });
    const orgId = resolveOrgId(this.boundOrgId, input.orgId);
    const scopeId = normalizeScopeId(input.scope, input.scopeId);
    const key = input.key.trim();
    const payload = input.payload ? JSON.stringify(input.payload) : null;

    // 先按完整身份谓词（org_id 打头）UPDATE；命中则保留原 createdAt。
    // 不依赖 ON CONFLICT 推断：platform 层 scope_id 恒为 NULL，PG 唯一索引中 NULL 视为互异，
    // 冲突目标推断对 NULL 列不可靠。
    const updateBag = new ParamBag();
    const updateOrg = orgPredicate(updateBag, orgId);
    const setValue = updateBag.add(input.value);
    const setLabel = updateBag.add(input.label ?? null);
    const setPayload = updateBag.add(payload);
    const whereType = updateBag.add(input.resourceType);
    const whereScope = updateBag.add(input.scope);
    const whereScopeId = updateBag.add(scopeId);
    const whereKey = updateBag.add(key);
    const updated = await this.pool.query(
      `UPDATE fourlib_resources
         SET value = ${setValue}, label = ${setLabel}, payload = ${setPayload}::jsonb, updated_at = now()
       WHERE ${updateOrg}
         AND resource_type = ${whereType} AND scope = ${whereScope}
         AND scope_id IS NOT DISTINCT FROM ${whereScopeId} AND key = ${whereKey}
       RETURNING created_at, updated_at`,
      updateBag.values,
    );
    let row = updated.rows[0];

    if (!row) {
      const insertBag = new ParamBag();
      const values = [
        orgValue(insertBag, orgId),
        insertBag.add(input.resourceType),
        insertBag.add(input.scope),
        insertBag.add(scopeId),
        insertBag.add(key),
        insertBag.add(input.value),
        insertBag.add(input.label ?? null),
        `${insertBag.add(payload)}::jsonb`,
      ];
      const inserted = await this.pool.query(
        `INSERT INTO fourlib_resources
           (org_id, resource_type, scope, scope_id, key, value, label, payload)
         VALUES (${values.join(', ')})
         RETURNING created_at, updated_at`,
        insertBag.values,
      );
      row = inserted.rows[0];
    }

    return {
      resourceType: input.resourceType,
      scope: input.scope,
      scopeId,
      key,
      orgId,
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
    const orgId = resolveOrgId(this.boundOrgId, selector.orgId);
    const bag = new ParamBag();
    const org = orgPredicate(bag, orgId);
    const type = bag.add(selector.resourceType);
    const scope = bag.add(selector.scope);
    const scopeId = bag.add(selector.scopeId);
    const result = await this.pool.query(
      `SELECT * FROM fourlib_resources
       WHERE ${org}
         AND resource_type = ${type} AND scope = ${scope} AND scope_id IS NOT DISTINCT FROM ${scopeId}
       ORDER BY key ASC`,
      bag.values,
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
    const orgId = resolveOrgId(this.boundOrgId, identity.orgId);
    const bag = new ParamBag();
    const org = orgPredicate(bag, orgId);
    const type = bag.add(identity.resourceType);
    const scope = bag.add(identity.scope);
    const scopeId = bag.add(identity.scopeId);
    const key = bag.add(identity.key);
    const result = await this.pool.query(
      `SELECT * FROM fourlib_resources
       WHERE ${org}
         AND resource_type = ${type} AND scope = ${scope}
         AND scope_id IS NOT DISTINCT FROM ${scopeId} AND key = ${key}`,
      bag.values,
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
    const orgId = resolveOrgId(this.boundOrgId, identity.orgId);
    const bag = new ParamBag();
    const org = orgPredicate(bag, orgId);
    const type = bag.add(identity.resourceType);
    const scope = bag.add(identity.scope);
    const scopeId = bag.add(identity.scopeId);
    const key = bag.add(identity.key);
    const result = await this.pool.query(
      `DELETE FROM fourlib_resources
       WHERE ${org}
         AND resource_type = ${type} AND scope = ${scope}
         AND scope_id IS NOT DISTINCT FROM ${scopeId} AND key = ${key}
       RETURNING id`,
      bag.values,
    );
    return result.rows.length > 0;
  }

  async listAll(orgId?: string | null): Promise<FourLibResource[]> {
    const scopedOrgId = resolveOrgId(this.boundOrgId, orgId);
    const bag = new ParamBag();
    const org = orgPredicate(bag, scopedOrgId);
    const result = await this.pool.query(
      `SELECT * FROM fourlib_resources
       WHERE ${org}
       ORDER BY resource_type ASC, scope ASC, scope_id ASC, key ASC`,
      bag.values,
    );
    return result.rows.map(rowToResource);
  }
}
