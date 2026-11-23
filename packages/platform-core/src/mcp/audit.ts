/**
 * MCP 审计：principal = { user_id, plugin_id, token_id }。
 *
 * 硬约束：审计记录不落令牌明文；token_id 只是令牌标识（非 secret）。
 * 日志/导出字段由本类集中生成，避免上层把明文带进 payload。
 */

export interface McpPrincipal {
  user_id: string;
  plugin_id: string | null;
  token_id: string | null;
}

export interface McpAuditEntry {
  ts: string;
  principal: McpPrincipal;
  action: string;
  server?: string;
  tools?: string[];
  result?: string;
}

export class McpAuditLog {
  private entries: McpAuditEntry[] = [];

  record(
    principal: McpPrincipal,
    action: string,
    extra: Partial<Pick<McpAuditEntry, 'server' | 'tools' | 'result'>> = {},
  ): void {
    this.entries.push({
      ts: new Date().toISOString(),
      principal: { ...principal },
      action,
      ...(extra.server !== undefined ? { server: extra.server } : {}),
      ...(extra.tools !== undefined ? { tools: [...extra.tools] } : {}),
      ...(extra.result !== undefined ? { result: extra.result } : {}),
    });
  }

  export(): McpAuditEntry[] {
    return this.entries.map((e) => ({ ...e, principal: { ...e.principal } }));
  }

  /** 测试辅助：导出文本中是否泄漏给定令牌明文 */
  containsPlaintext(secret: string): boolean {
    if (!secret) return false;
    return JSON.stringify(this.entries).includes(secret);
  }
}
