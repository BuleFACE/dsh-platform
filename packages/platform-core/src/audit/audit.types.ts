/** 审计事件契约：platform/assistant/user/project 四库统一作用域 */

export type AuditScope = 'platform' | 'assistant' | 'user' | 'project';
export type AuditStatus = 'success' | 'failure' | 'unknown';

export interface AuditEventInput {
  actor: string;
  scope: AuditScope;
  action: string;
  resourceType?: string;
  resourceId?: string;
  requestId?: string;
  sessionId?: string;
  status: AuditStatus;
  latencyMs?: number;
  payload?: Record<string, unknown>;
  /** ISO8601；缺省由服务端填充 */
  ts?: string;
}

export interface AuditEventRecord extends Required<Pick<AuditEventInput, 'actor' | 'scope' | 'action' | 'status'>> {
  id: string;
  ts: string;
  resourceType?: string;
  resourceId?: string;
  requestId?: string;
  sessionId?: string;
  latencyMs?: number;
  payload?: Record<string, unknown>;
}

export interface AuditQuery {
  from?: string;
  to?: string;
  actor?: string;
  action?: string;
  sessionId?: string;
  resourceType?: string;
  page?: number;
  pageSize?: number;
}

export interface AuditPage {
  items: AuditEventRecord[];
  total: number;
  page: number;
  pageSize: number;
}
