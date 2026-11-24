/**
 * 会话绑定编排（移植自 platform-core/src/mcp/bind-service.ts，口径一致）。
 *
 * 校验链：会话存在性（404）→ 在途忙锁（409）→ 片段策略 / nonce 一次性消费（重放拒绝）→
 * 派生令牌校验 → scope 四元对齐 → 三级交集 → 越权工具拒绝 → 落记录（generation 递增）。
 * 任一条目校验不过，整条 bind 拒绝，不产出部分授权记录（fail-closed）。
 */
import { McpPolicyError, type McpFragmentService } from './fragment.js';
import type { DerivedTokenService } from './tokens.js';
import { intersectTools } from './intersection.js';
import { McpAuditLog } from './audit.js';
import {
  SessionBindStore,
  type BindRequestEntry,
  type BoundPlugin,
  type SessionBindRecord,
} from './bind.js';

export interface SessionBindPort {
  has(sessionId: string): boolean;
  isBusy(sessionId: string): boolean;
}

export class BindError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BindError';
  }
}

export interface BindServiceOptions {
  platformAllow: string[];
  now?: () => number;
}

export class BindService {
  constructor(
    private readonly store: SessionBindStore,
    private readonly fragment: McpFragmentService,
    private readonly derived: DerivedTokenService,
    private readonly audit: McpAuditLog,
    private readonly sessions: SessionBindPort,
    private readonly options: BindServiceOptions,
  ) {}

  bind(sessionId: string, principal: string, entries: BindRequestEntry[]): SessionBindRecord {
    // 存在性 / 忙锁先于请求体校验：在途会话一律 409，不进入条目策略校验。
    if (!this.sessions.has(sessionId)) {
      throw new BindError(404, 'SESSION_NOT_FOUND', `会话不存在: ${sessionId}`);
    }
    if (this.sessions.isBusy(sessionId)) {
      throw new BindError(409, 'SESSION_BUSY', `会话 ${sessionId} 有在途 turn，绑定将在下一轮生效`);
    }

    if (!sessionId || sessionId.trim() === '') {
      throw new BindError(400, 'INVALID_SESSION_ID', 'sessionId 不能为空');
    }
    if (!principal || principal.trim() === '') {
      throw new BindError(400, 'INVALID_PRINCIPAL', 'principal 不能为空');
    }
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new BindError(400, 'INVALID_BODY', 'entries 必须为非空数组');
    }

    const plugins = entries.map((entry) => this.bindEntry(sessionId, principal, entry));

    const prev = this.store.get(sessionId);
    const record: SessionBindRecord = {
      sessionId,
      principal,
      plugins,
      patchGeneration: (prev?.patchGeneration ?? 0) + 1,
      boundAt: new Date().toISOString(),
    };
    this.store.put(record);
    return record;
  }

  getRecord(sessionId: string): SessionBindRecord | undefined {
    return this.store.get(sessionId);
  }

  clear(sessionId: string): void {
    this.store.delete(sessionId);
  }

  private bindEntry(sessionId: string, principal: string, entry: BindRequestEntry): BoundPlugin {
    if (!entry.pluginId || entry.pluginId.trim() === '') {
      throw new BindError(400, 'INVALID_PLUGIN', 'pluginId 不能为空');
    }

    let fragment;
    try {
      fragment = this.fragment.validate(entry.fragment, principal);
    } catch (err) {
      if (err instanceof McpPolicyError) {
        throw new BindError(403, 'FORBIDDEN_POLICY', err.message);
      }
      throw err;
    }

    const record = this.derived.verify(entry.token);
    if (!record) {
      throw new BindError(403, 'TOKEN_INVALID', '派生令牌无效、过期或已吊销');
    }

    if (record.userId !== principal) {
      throw new BindError(403, 'TOKEN_SCOPE_MISMATCH', '令牌主体与会话主体不一致');
    }
    if (record.pluginId !== entry.pluginId) {
      throw new BindError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 pluginId 与片段 pluginId 不一致');
    }
    if (record.server !== fragment.endpoint) {
      throw new BindError(403, 'TOKEN_SCOPE_MISMATCH', '令牌 server 与片段 endpoint 不一致');
    }
    if (record.sessionId !== sessionId) {
      throw new BindError(403, 'TOKEN_SCOPE_MISMATCH', '令牌会话与当前会话不一致');
    }

    const platformAllow = this.options.platformAllow.includes('*')
      ? [...fragment.allowedTools, ...record.allowedTools]
      : this.options.platformAllow;
    const intersection = intersectTools(platformAllow, fragment.allowedTools, record.allowedTools);

    let allowed = intersection.allowed;
    if (entry.requestedTools !== undefined) {
      if (
        !Array.isArray(entry.requestedTools) ||
        entry.requestedTools.some((t) => typeof t !== 'string' || t.trim() === '')
      ) {
        throw new BindError(400, 'INVALID_TOOLS', 'requestedTools 存在非法项');
      }
      const missing = entry.requestedTools.filter((t) => !allowed.includes(t));
      if (missing.length > 0) {
        throw new BindError(403, 'FORBIDDEN_TOOL', `工具未进入三级交集，拒绝绑定: ${missing.join(', ')}`);
      }
      allowed = [...entry.requestedTools].sort();
    }
    if (allowed.length === 0) {
      throw new BindError(403, 'FORBIDDEN_TOOL', '三级交集为空，无可绑定工具');
    }

    this.audit.recordVerified(
      { userId: principal, pluginId: entry.pluginId, tokenId: record.tokenId },
      'mcp.bind',
      { server: fragment.endpoint, tools: allowed, result: 'success' },
    );

    return {
      pluginId: entry.pluginId,
      server: fragment.endpoint,
      tokenRef: fragment.tokenRef,
      tokenId: record.tokenId,
      allowedTools: allowed,
      lazy: fragment.lazy,
      timeout: fragment.timeout,
      boundAt: new Date().toISOString(),
    };
  }
}
