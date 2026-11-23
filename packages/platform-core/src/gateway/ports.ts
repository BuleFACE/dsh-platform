/**
 * M2.2 四库网关端口契约。
 *
 * 上层只传 ScopeContext（user / assistant / project actor），端口实现内部完成
 * Scope → fourlib 作用域 / mnemon 后端的映射；网关之外禁止拼装 provider 字段。
 * 端口不感知 PG、不感知 MCP 令牌、不直接连 LibreChat Mongo。
 */
import type { MergedEntry, ResolvedParam, ScopeContext } from '../fourlib/fourlib.types.js';

/** 记忆写入条目；scope 由上下文带入，不在此结构里出现 provider 字段 */
export interface MemoryWrite {
  key: string;
  value: string;
  label?: string;
  payload?: Record<string, unknown>;
}

export interface MemoryRecallHit {
  key: string;
  value: string;
  /**
   * 命中来源作用域。注意：后端（mnemon / mem0）自报的 scope / scopeId 是不可信输入，
   * 端口层必须按调用 ctx 白名单复核（见 memory/mnemon-memory-port.ts `isHitInScope`），
   * 越界条目丢弃并审计，不得原样带入上下文。
   */
  scope: import('../fourlib/fourlib.types.js').Scope;
  scopeId: string | null;
  score?: number;
  /** 召回通道：当前固定 mnemon */
  source: 'mnemon';
}

export interface MemoryPort {
  /** 写入记忆（必经 mnemon memory.add） */
  add(ctx: ScopeContext, entry: MemoryWrite): Promise<void>;
  /** 召回记忆（必经 mnemon 召回接口） */
  recall(ctx: ScopeContext, query: string, limit?: number): Promise<MemoryRecallHit[]>;
}

export interface KnowledgePort {
  list(ctx: ScopeContext): Promise<MergedEntry[]>;
}

export interface RulePort {
  list(ctx: ScopeContext): Promise<MergedEntry[]>;
}

export interface ParamPort {
  resolve(ctx: ScopeContext): Promise<Map<string, ResolvedParam>>;
}

/** 网关聚合口：上层只持有这一组端口 */
export interface FourLibGateway {
  memory: MemoryPort;
  knowledge: KnowledgePort;
  rule: RulePort;
  param: ParamPort;
}
