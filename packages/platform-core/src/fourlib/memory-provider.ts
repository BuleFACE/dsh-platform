/**
 * 内存 provider：单测与本地形态的存储底座。
 *
 * 唯一性语义与迁移 SQL 的唯一索引 uq_fourlib_resource_org 逐字对齐（B35-I10）：
 * 同一 (org_id, resource_type, scope, scope_id, key) 只存一条，重复 upsert 为覆盖更新（保留 createdAt）。
 *
 * 租户口径与 pg-provider 完全一致，双实现任一偏离都算 bug：
 * - orgId 显式传入优先，否则回退实例绑定，都没绑 = null（未绑定组织）；
 * - 存储键以 orgId 打头，null 与 '' 折叠成同一个槽位（对应 SQL 的 COALESCE(org_id, '')）；
 * - list / get / delete / listAll 一律带租户过滤，跨组织读到的是空集，不是别人的行。
 */
import type { FourLibResource, ResourceIdentity, ResourceInput } from './fourlib.types.js';
import { normalizeOrgId, normalizeScopeId, validateIdentity } from './fourlib.types.js';
import type { FourLibProvider, FourLibProviderOptions, ResourceSelector } from './provider.js';
import { resolveOrgId } from './provider.js';

const FIELD_SEPARATOR = '\u0000';

/** 存储键：orgId 打头，null 归一成 ''，与 SQL 唯一索引的 COALESCE(org_id, '') 同构 */
function storageKey(identity: ResourceIdentity): string {
  return [
    normalizeOrgId(identity.orgId) ?? '',
    identity.resourceType,
    identity.scope,
    identity.scopeId ?? '',
    identity.key,
  ].join(FIELD_SEPARATOR);
}

function nowIso(): string {
  return new Date().toISOString();
}

export class MemoryFourLibProvider implements FourLibProvider {
  private readonly rows = new Map<string, FourLibResource>();

  private readonly boundOrgId: string | null;

  constructor(options: FourLibProviderOptions = {}) {
    this.boundOrgId = normalizeOrgId(options.orgId);
  }

  async upsert(input: ResourceInput): Promise<FourLibResource> {
    // 先用原始 scopeId 校验（platform 携带 scopeId 直接拒绝），再做规范化
    validateIdentity({ scope: input.scope, resourceType: input.resourceType, scopeId: input.scopeId, key: input.key });
    const scopeId = normalizeScopeId(input.scope, input.scopeId);
    const orgId = resolveOrgId(this.boundOrgId, input.orgId);
    const identity: ResourceIdentity = {
      resourceType: input.resourceType,
      scope: input.scope,
      scopeId,
      key: input.key.trim(),
      orgId,
    };
    const key = storageKey(identity);
    const existing = this.rows.get(key);
    const timestamp = nowIso();
    const record: FourLibResource = {
      ...identity,
      value: input.value,
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.rows.set(key, record);
    return record;
  }

  async list(selector: ResourceSelector): Promise<FourLibResource[]> {
    validateIdentity({
      scope: selector.scope,
      resourceType: selector.resourceType,
      scopeId: selector.scopeId,
      key: 'list-scope-placeholder',
    });
    const orgId = resolveOrgId(this.boundOrgId, selector.orgId);
    const match: FourLibResource[] = [];
    for (const row of this.rows.values()) {
      if (
        normalizeOrgId(row.orgId) === orgId &&
        row.resourceType === selector.resourceType &&
        row.scope === selector.scope &&
        row.scopeId === selector.scopeId
      ) {
        match.push(row);
      }
    }
    match.sort((a, b) => a.key.localeCompare(b.key));
    return match;
  }

  async get(identity: ResourceIdentity): Promise<FourLibResource | null> {
    validateIdentity({
      scope: identity.scope,
      resourceType: identity.resourceType,
      scopeId: identity.scopeId,
      key: identity.key,
    });
    return this.rows.get(storageKey({ ...identity, orgId: resolveOrgId(this.boundOrgId, identity.orgId) })) ?? null;
  }

  async delete(identity: ResourceIdentity): Promise<boolean> {
    validateIdentity({
      scope: identity.scope,
      resourceType: identity.resourceType,
      scopeId: identity.scopeId,
      key: identity.key,
    });
    return this.rows.delete(storageKey({ ...identity, orgId: resolveOrgId(this.boundOrgId, identity.orgId) }));
  }

  async listAll(orgId?: string | null): Promise<FourLibResource[]> {
    const scopedOrgId = resolveOrgId(this.boundOrgId, orgId);
    const all = [...this.rows.values()]
      .filter((row) => normalizeOrgId(row.orgId) === scopedOrgId)
      .map((row) => ({ ...row, payload: row.payload ? { ...row.payload } : undefined }));
    all.sort((a, b) =>
      `${a.resourceType}:${a.scope}:${a.scopeId ?? ''}:${a.key}`.localeCompare(
        `${b.resourceType}:${b.scope}:${b.scopeId ?? ''}:${b.key}`,
      ),
    );
    return all;
  }
}
