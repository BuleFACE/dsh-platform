/**
 * mnemon 后端 provider 接口。
 *
 * mem0 等外部记忆库只是挂在 mnemon 之下的后端 provider；
 * 网关端口只面对 mnemon 客户端，不直接持有/调用后端 provider。
 */
import type { ScopeContext } from '../../fourlib/fourlib.types.js';

export interface MnemonMemoryRecord {
  key: string;
  value: string;
  label?: string;
  payload?: Record<string, unknown>;
}

export interface BackendHit {
  key: string;
  value: string;
  scope: import('../../fourlib/fourlib.types.js').Scope;
  scopeId: string | null;
  score?: number;
}

export interface MnemonBackendProvider {
  /** 后端名（如 mem0），仅用于审计/排障，不暴露给网关上层 */
  readonly name: string;
  add(ctx: ScopeContext, record: MnemonMemoryRecord): Promise<void>;
  search(ctx: ScopeContext, query: string, limit: number): Promise<BackendHit[]>;
}
