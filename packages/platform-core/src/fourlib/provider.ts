/**
 * 四库存储底座抽象。
 *
 * 当前阶段（M2.1）只提供内存实现供单测；PG provider 按同一接口接入，
 * 唯一性约束（org_id + resource_type + scope + scope_id + key）由 SQL 唯一索引与内存实现双侧对齐。
 * 本模块不接网关、不接 MCP 令牌。
 */
import type { FourLibResource, ResourceIdentity, ResourceInput, ResourceType, Scope } from './fourlib.types.js';
import { normalizeOrgId } from './fourlib.types.js';

export interface ResourceSelector {
  resourceType: ResourceType;
  scope: Scope;
  scopeId: string | null;
  /**
   * 租户维度（B35-I10）。缺省（undefined）= 用 provider 实例绑定的组织；
   * 显式 null = 只查未绑定组织（org_id IS NULL）的行。
   */
  orgId?: string | null;
}

/**
 * provider 装配选项：把一个 provider 实例绑定到某个组织。
 *
 * 存在的理由：`merge.ts` / `params.ts` 只把 `scope + scopeId` 拼进选择器（本批不在改动白名单内），
 * 因此「按组织取数」不能靠调用方逐个传参，而要在装配层把 provider 实例钉死在组织上 ——
 * 请求级 provider（`new PgFourLibProvider(pool, { orgId })`）让整条读链路自动带上租户谓词。
 */
export interface FourLibProviderOptions {
  /** 实例绑定组织；缺省 = 未绑定组织（NULL） */
  orgId?: string | null;
}

/**
 * 解析一次读写的实际 orgId：
 * - 显式传了（含显式 null）就用显式值；
 * - 完全没传才回退到实例绑定值。
 * 「显式 null 优先于绑定」是刻意的：管理端要能显式查询未绑定组织的存量行。
 */
export function resolveOrgId(
  boundOrgId: string | null,
  explicitOrgId: string | null | undefined,
): string | null {
  return explicitOrgId === undefined ? boundOrgId : normalizeOrgId(explicitOrgId);
}

export interface FourLibProvider {
  /** 同身份（orgId+resourceType+scope+scopeId+key）存在则覆盖更新，不存在则插入；返回落库记录 */
  upsert(input: ResourceInput): Promise<FourLibResource>;

  /** 按单层选择器列出资源；platform 以外的层必须带 scopeId */
  list(selector: ResourceSelector): Promise<FourLibResource[]>;

  get(identity: ResourceIdentity): Promise<FourLibResource | null>;

  delete(identity: ResourceIdentity): Promise<boolean>;

  /**
   * 管理端列举（只读台账）；按 resourceType/scope/scopeId/key 稳定排序。
   * 租户口径与其余读路径一致：缺省取实例绑定组织，显式传 null 取未绑定组织的存量行。
   * 可选实现：未提供时管理页按空列表处理，不影响既有写入/读取链路。
   */
  listAll?(orgId?: string | null): Promise<FourLibResource[]>;
}
