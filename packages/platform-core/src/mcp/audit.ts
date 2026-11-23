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

/** verify() 返回的令牌记录字段；审计 principal 只允许从该记录派生，不接受调用方直传 */
export interface VerifiedTokenIdentity {
  userId: string;
  pluginId?: string | null;
  tokenId?: string | null;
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

  /**
   * 唯一受支持的落库入口：principal 从 verify() 返回的令牌记录派生。
   * userId 缺失/非法时直接抛错，不允许以空或伪造身份落审计。
   */
  recordVerified(
    identity: VerifiedTokenIdentity,
    action: string,
    extra: Partial<Pick<McpAuditEntry, 'server' | 'tools' | 'result'>> = {},
  ): void {
    if (!identity || typeof identity.userId !== 'string' || identity.userId.trim() === '') {
      throw new Error('MCP 审计：verify() 令牌记录缺少 userId，拒绝落库');
    }
    const principal: McpPrincipal = {
      user_id: identity.userId,
      plugin_id: identity.pluginId ?? null,
      token_id: identity.tokenId ?? null,
    };
    this.push(this.normalizePrincipal(principal), action, extra);
  }

  private normalizePrincipal(principal: McpPrincipal): McpPrincipal {
    return {
      user_id: String(principal.user_id),
      plugin_id: principal.plugin_id == null ? null : String(principal.plugin_id),
      token_id: principal.token_id == null ? null : String(principal.token_id),
    };
  }

  private push(
    principal: McpPrincipal,
    action: string,
    extra: Partial<Pick<McpAuditEntry, 'server' | 'tools' | 'result'>>,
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
