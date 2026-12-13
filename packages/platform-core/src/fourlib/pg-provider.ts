/**
 * 四库 PG provider（IMP-5）：`FourLibProvider` 的真实 SQL 实现。
 *
 * 硬约束：
 * - list / get / upsert / delete / listAll 全部走参数化语句，谓词恒带
 *   `org_id + resource_type + scope + scope_id`（get/delete/upsert 再带 key），禁止全表扫描后内存过滤；
 * - 租户谓词恒以 `COALESCE(org_id, '') = COALESCE($1, '')` 打头（B35-I10 引入租户谓词，B35-I13 对齐索引）。
 *   为什么是 COALESCE 而不是 `=`：`=` 在 org_id 为 NULL 时把谓词判成 UNKNOWN，连「未绑定组织」的存量行都
 *   读不到，本地/历史形态直接坏掉。COALESCE 把两侧的 NULL 都归一成 ''，因此 NULL 只命中 NULL、
 *   org-a 只命中 org-a，两个方向都不串 —— 与 IS NOT DISTINCT FROM 在**所有非空串取值上语义等价**
 *   （唯一差别是 org_id 真的存了空串时会被当成"未绑定组织"；空串已在 `normalizeOrgId` 折叠成 NULL，
 *   脏数据里的空串归入 NULL 空间属可接受）。
 *   为什么必须换掉 IS NOT DISTINCT FROM：PostgreSQL 的 btree 用不了它，退化成全表扫描；
 *   而 004 建的唯一索引是表达式索引
 *   `(COALESCE(org_id,''), resource_type, scope, COALESCE(scope_id,''), key)` —— 只有写成
 *   `COALESCE(...) = COALESCE($n, ...)` 才能整条命中该索引，get/delete/upsert 是全列匹配，
 *   list 命中前缀，listAll 至少命中首列。`scope_id` 同理（platform 层恒 NULL）。
 *   这条谓词改形的实际收益：把"谓词带 org_id"从正确性保证升级成"带 org_id 且不退化扫描"；
 * - 唯一性由 SQL 唯一索引 `uq_fourlib_resource_org` 保证（见 migrations/004：按 COALESCE 归一 NULL 的
 *   五元组，含 org_id）；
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
    const updated = await this.pool.query(
      `UPDATE fourlib_resources
         SET value = $6, label = $7, payload = $8::jsonb, updated_at = now()
       WHERE COALESCE(org_id, '') = COALESCE($1, '')
         AND resource_type = $2 AND scope = $3 AND COALESCE(scope_id, '') = COALESCE($4, '') AND key = $5
       RETURNING created_at, updated_at`,
      [orgId, input.resourceType, input.scope, scopeId, key, input.value, input.label ?? null, payload],
    );
    let row = updated.rows[0];

    if (!row) {
      const inserted = await this.pool.query(
        `INSERT INTO fourlib_resources
           (org_id, resource_type, scope, scope_id, key, value, label, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         RETURNING created_at, updated_at`,
        [orgId, input.resourceType, input.scope, scopeId, key, input.value, input.label ?? null, payload],
      );
      row = inserted.rows[0];
    }

    // B36-I15：时间必须与读路径同一个出口（`toIso`）。
    // `pg` 把 `timestamptz` 解成 JS `Date`，原先写 `String(row.created_at)` 会得到
    // `Sun Dec 13 2026 02:40:53 GMT+0000 (Coordinated Universal Time)`——无毫秒、非 ISO，
    // 于是「写响应」与「写后再 GET」对同一行给出两种形状（契约 §1 要求毫秒 ISO 8601）。
    // 兜底（RETURNING 无行）也走同一个出口的「现在」，保证有行/无行两种情形同格式，
    // 不再出现一边 `toString()` 一边 `toISOString()` 的分叉；两个字段共用同一个 now，
    // 免得兜底时 createdAt 与 updatedAt 差几毫秒。
    const now = new Date();
    return {
      resourceType: input.resourceType,
      scope: input.scope,
      scopeId,
      key,
      orgId,
      value: input.value,
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
      createdAt: toIso(row?.created_at ?? now, 'pg_provider.created_at'),
      updatedAt: toIso(row?.updated_at ?? now, 'pg_provider.updated_at'),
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
    const result = await this.pool.query(
      `SELECT * FROM fourlib_resources
       WHERE COALESCE(org_id, '') = COALESCE($1, '')
         AND resource_type = $2 AND scope = $3 AND COALESCE(scope_id, '') = COALESCE($4, '')
       ORDER BY key ASC`,
      [orgId, selector.resourceType, selector.scope, selector.scopeId],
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
    const result = await this.pool.query(
      `SELECT * FROM fourlib_resources
       WHERE COALESCE(org_id, '') = COALESCE($1, '')
         AND resource_type = $2 AND scope = $3 AND COALESCE(scope_id, '') = COALESCE($4, '') AND key = $5`,
      [orgId, identity.resourceType, identity.scope, identity.scopeId, identity.key],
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
    const result = await this.pool.query(
      `DELETE FROM fourlib_resources
       WHERE COALESCE(org_id, '') = COALESCE($1, '')
         AND resource_type = $2 AND scope = $3 AND COALESCE(scope_id, '') = COALESCE($4, '') AND key = $5
       RETURNING id`,
      [orgId, identity.resourceType, identity.scope, identity.scopeId, identity.key],
    );
    return result.rows.length > 0;
  }

  async listAll(orgId?: string | null): Promise<FourLibResource[]> {
    const scopedOrgId = resolveOrgId(this.boundOrgId, orgId);
    const result = await this.pool.query(
      `SELECT * FROM fourlib_resources
       WHERE COALESCE(org_id, '') = COALESCE($1, '')
       ORDER BY resource_type ASC, scope ASC, scope_id ASC, key ASC`,
      [scopedOrgId],
    );
    return result.rows.map(rowToResource);
  }
}
