/**
 * 四库存储底座抽象。
 *
 * 当前阶段（M2.1）只提供内存实现供单测；后续 PG provider 按同一接口接入，
 * 唯一性约束（resource_type + scope + scope_id + key）由 SQL 唯一约束与内存实现双侧对齐。
 * 本模块不接网关、不接 MCP 令牌。
 */
import type { FourLibResource, ResourceIdentity, ResourceInput, ResourceType, Scope } from './fourlib.types.js';

export interface ResourceSelector {
  resourceType: ResourceType;
  scope: Scope;
  scopeId: string | null;
}

export interface FourLibProvider {
  /** 同身份（resourceType+scope+scopeId+key）存在则覆盖更新，不存在则插入；返回落库记录 */
  upsert(input: ResourceInput): Promise<FourLibResource>;

  /** 按单层选择器列出资源；platform 以外的层必须带 scopeId */
  list(selector: ResourceSelector): Promise<FourLibResource[]>;

  get(identity: ResourceIdentity): Promise<FourLibResource | null>;

  delete(identity: ResourceIdentity): Promise<boolean>;

  /**
   * 管理端全量列举（只读台账）；按 resourceType/scope/key 稳定排序。
   * 可选实现：未提供时管理页按空列表处理，不影响既有写入/读取链路。
   */
  listAll?(): Promise<FourLibResource[]>;
}
