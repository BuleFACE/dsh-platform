/**
 * 网关审计下沉接口（BLK-5）。
 *
 * 端口层复核召回命中作用域时，越界条目丢弃并经本 sink 留痕；
 * sink 由模块装配时接 AuditService，单测 / 本地形态可用 no-op 实现。
 * 网关不直接持有审计 PG 连接，避免与审计线耦合。
 */
import type { Scope } from '../fourlib/fourlib.types.js';

export interface GatewayAuditRecord {
  actor: string;
  scope: Scope;
  action: string;
  resourceType?: string;
  resourceId?: string;
  status: 'success' | 'failure' | 'unknown';
  payload?: Record<string, unknown>;
}

export interface GatewayAuditSink {
  record(input: GatewayAuditRecord): void | Promise<void>;
}

/** 未装配审计 sink 时的空实现：不抛错、不落库。 */
export const NOOP_GATEWAY_AUDIT_SINK: GatewayAuditSink = {
  async record(): Promise<void> {},
};
