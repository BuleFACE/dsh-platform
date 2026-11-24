/**
 * 内存 provider：单测与本地形态的存储底座。
 *
 * 唯一性语义与迁移 SQL 的唯一约束 uq_fourlib_resource 对齐：
 * 同一 (resource_type, scope, scope_id, key) 只存一条，重复 upsert 为覆盖更新（保留 createdAt）。
 */
import type { FourLibResource, ResourceIdentity, ResourceInput } from './fourlib.types.js';
import { normalizeScopeId, validateIdentity } from './fourlib.types.js';
import type { FourLibProvider, ResourceSelector } from './provider.js';

const FIELD_SEPARATOR = '\u0000';

function storageKey(identity: ResourceIdentity): string {
  return [identity.resourceType, identity.scope, identity.scopeId ?? '', identity.key].join(FIELD_SEPARATOR);
}

function nowIso(): string {
  return new Date().toISOString();
}

export class MemoryFourLibProvider implements FourLibProvider {
  private readonly rows = new Map<string, FourLibResource>();

  async upsert(input: ResourceInput): Promise<FourLibResource> {
    // 先用原始 scopeId 校验（platform 携带 scopeId 直接拒绝），再做规范化
    validateIdentity({ scope: input.scope, resourceType: input.resourceType, scopeId: input.scopeId, key: input.key });
    const scopeId = normalizeScopeId(input.scope, input.scopeId);
    const identity: ResourceIdentity = {
      resourceType: input.resourceType,
      scope: input.scope,
      scopeId,
      key: input.key.trim(),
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
    const match: FourLibResource[] = [];
    for (const row of this.rows.values()) {
      if (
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
    return this.rows.get(storageKey(identity)) ?? null;
  }

  async delete(identity: ResourceIdentity): Promise<boolean> {
    validateIdentity({
      scope: identity.scope,
      resourceType: identity.resourceType,
      scopeId: identity.scopeId,
      key: identity.key,
    });
    return this.rows.delete(storageKey(identity));
  }

  async listAll(): Promise<FourLibResource[]> {
    const all = [...this.rows.values()].map((row) => ({ ...row, payload: row.payload ? { ...row.payload } : undefined }));
    all.sort((a, b) =>
      `${a.resourceType}:${a.scope}:${a.scopeId ?? ''}:${a.key}`.localeCompare(
        `${b.resourceType}:${b.scope}:${b.scopeId ?? ''}:${b.key}`,
      ),
    );
    return all;
  }
}
