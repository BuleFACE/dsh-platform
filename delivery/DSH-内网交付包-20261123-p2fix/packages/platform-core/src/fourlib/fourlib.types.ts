/**
 * M2.1 四库统一作用域：稳定类型、ID 约束与校验。
 *
 * 作用域（Scope）：platform / assistant / user / project，优先级 user > assistant > project > platform。
 * 资源类型（ResourceType）：memory / knowledge / rule / param。
 *
 * 本文件不依赖 PG / 网关 / MCP 令牌，纯类型与校验，供内存 provider、SQL schema、合并/解析/渲染共用。
 */

export const SCOPES = ['platform', 'assistant', 'user', 'project'] as const;
export type Scope = (typeof SCOPES)[number];

export const RESOURCE_TYPES = ['memory', 'knowledge', 'rule', 'param'] as const;
export type ResourceType = (typeof RESOURCE_TYPES)[number];

/** 合并与参数解析的优先级顺序：高 → 低 */
export const SCOPE_PRIORITY: readonly Scope[] = ['user', 'assistant', 'project', 'platform'];

/** 请求上下文：一次检索能看到哪些作用域的 actor */
export interface ScopeContext {
  userId?: string;
  assistantId?: string;
  projectId?: string;
}

/** 资源定位三元组 + 业务 key */
export interface ResourceIdentity {
  resourceType: ResourceType;
  scope: Scope;
  /** platform 作用域必须为 null；其余作用域必须为非空字符串 */
  scopeId: string | null;
  key: string;
}

export interface FourLibResource extends ResourceIdentity {
  value: string;
  label?: string;
  payload?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface ResourceInput {
  resourceType: ResourceType;
  scope: Scope;
  scopeId?: string | null;
  key: string;
  value: string;
  label?: string;
  payload?: Record<string, unknown>;
}

export type ConflictStatus = 'unique' | 'conflict';

export interface MergedLayerEntry {
  scope: Scope;
  resource: FourLibResource;
}

/** 同一 key 跨层合并结果；跨层 value 不一致时双方保留并标 conflict，不静默覆盖 */
export interface MergedEntry {
  key: string;
  status: ConflictStatus;
  /** 按 user → assistant → project → platform 排列 */
  layers: MergedLayerEntry[];
  /** 当前生效取值：最高优先级层的资源 */
  active: FourLibResource;
}

export interface MergedResult {
  resourceType: ResourceType;
  context: ScopeContext;
  entries: MergedEntry[];
  conflicts: MergedEntry[];
}

export interface ResolvedParam {
  key: string;
  value: string;
  scope: Scope;
  scopeId: string | null;
}

export class FourLibValidationError extends Error {
  constructor(
    public readonly reason: string,
    public readonly field?: string,
  ) {
    super(`fourlib validation: ${field ? `${field} — ` : ''}${reason}`);
    this.name = 'FourLibValidationError';
  }
}

function isScope(value: unknown): value is Scope {
  return typeof value === 'string' && (SCOPES as readonly string[]).includes(value);
}

function isResourceType(value: unknown): value is ResourceType {
  return typeof value === 'string' && (RESOURCE_TYPES as readonly string[]).includes(value);
}

/**
 * 校验一条资源的身份与字段。内存 provider 与未来 PG provider 共用同一套约束：
 * - scope / resourceType 必须在枚举内（空串、null、未知值一律拒绝）；
 * - key 必须是非空字符串；
 * - platform 作用域 scopeId 必须为 null（或缺省）；其余作用域 scopeId 必须为非空字符串。
 */
export function validateIdentity(input: {
  scope: unknown;
  resourceType: unknown;
  scopeId?: unknown;
  key: unknown;
}): asserts input is ResourceIdentity {
  if (!isScope(input.scope)) {
    throw new FourLibValidationError(`非法作用域: ${String(input.scope)}`, 'scope');
  }
  if (!isResourceType(input.resourceType)) {
    throw new FourLibValidationError(`非法资源类型: ${String(input.resourceType)}`, 'resourceType');
  }
  if (typeof input.key !== 'string' || input.key.trim() === '') {
    throw new FourLibValidationError('key 必须是非空字符串', 'key');
  }
  const scopeId = input.scopeId === undefined ? null : input.scopeId;
  if (input.scope === 'platform') {
    if (scopeId !== null) {
      throw new FourLibValidationError('platform 作用域不允许携带 scopeId', 'scopeId');
    }
  } else if (typeof scopeId !== 'string' || scopeId.trim() === '') {
    throw new FourLibValidationError(`${input.scope} 作用域必须携带非空 scopeId`, 'scopeId');
  }
}

/** 规范化 scopeId：缺省 → null；其余去空白 */
export function normalizeScopeId(scope: Scope, scopeId: string | null | undefined): string | null {
  if (scope === 'platform') return null;
  if (scopeId === null || scopeId === undefined) return null;
  return scopeId.trim();
}
