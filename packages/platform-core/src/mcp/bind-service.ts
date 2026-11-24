/**
 * 会话绑定编排服务（契约 §7.2 合成输入表 / §9.4 三级交集 / §9.5 审计）。
 *
 * 职责：
 * - 会话存在性（404）与在途忙锁（409）判定，由注入的 `SessionBindPort` 提供；
 * - 逐条校验片段（验签 / 时效 / 主体 / 白名单 / nonce 一次性消费 → 重放拒绝）；
 * - 派生令牌校验（过期 / 吊销 / secret 错 → 拒绝）与 scope 一致性；
 * - 三级工具交集（平台允许 ∩ 插件声明 ∩ 令牌授权）；越权工具拒绝绑定；
 * - 写绑定记录（patchGeneration 递增），审计只记主体标识 / 插件 / 令牌 id / 工具集，不落明文。
 *
 * 失败语义沿用 §7.2 fail-closed：任一条目校验不过，整条 bind 拒绝，不产出「部分授权」记录。
 */
import { McpPolicyError, type McpFragmentService } from './fragment.js';
import type { DerivedTokenService } from './tokens.js';
import { intersectTools } from './tool-intersection.js';
import { McpAuditLog } from './audit.js';
import {
  SessionBindStore,
  type BindRequestEntry,
  type BoundPlugin,
  type SessionBindRecord,
} from './bind.js';

/** 绑定层到会话服务的端口（存在性 / 忙锁），由装配方适配 SessionService。 */
export interface SessionBindPort {
  has(sessionId: string): boolean;
  isBusy(sessionId: string): boolean;
}

/** 绑定失败错误：携带 HTTP 状态码与机器可读 code，由控制器归一为响应体。 */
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
  /** 平台级工具白名单；含 `*` 表示平台层不收紧。 */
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

  /**
   * 写入会话绑定；返回新记录。绑定变更下一轮 turn 合成时才进入 patch（§7.3）。
   */
  bind(sessionId: string, principal: string, entries: BindRequestEntry[]): SessionBindRecord {
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new BindError(400, 'INVALID_BODY', 'entries 必须为非空数组');
    }
    return this.writeBind(sessionId, principal, entries);
  }

  /**
   * 会话内启停编排专用：允许空条目集合（清空全部绑定），其余校验链与 `bind` 一致；
   * 空集合时记录 plugins=[]，patchGeneration 仍递增，证明「下一轮生效」已落地。
   */
  replace(sessionId: string, principal: string, entries: BindRequestEntry[]): SessionBindRecord {
    return this.writeBind(sessionId, principal, entries ?? []);
  }

  private writeBind(sessionId: string, principal: string, entries: BindRequestEntry[]): SessionBindRecord {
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

    // 1) 片段校验链：验签 → 时效 → 主体绑定 → endpoint/tokenRef 白名单 → nonce 一次性消费。
    //    nonce 已消费（重放）在此被 McpPolicyError 拒绝。
    let fragment;
    try {
      fragment = this.fragment.validate(entry.fragment, principal);
    } catch (err) {
      if (err instanceof McpPolicyError) {
        throw new BindError(403, 'FORBIDDEN_POLICY', err.message);
      }
      throw err;
    }

    // 2) 派生令牌校验：secret 错 / 过期 / 吊销 / 主令牌联动失效 → null。
    const record = this.derived.verify(entry.token);
    if (!record) {
      throw new BindError(403, 'TOKEN_INVALID', '派生令牌无效、过期或已吊销');
    }

    // 3) scope 一致性：主体 / 插件 / server / 会话四元对齐，跨会话跨主体复用令牌即拒。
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

    // 4) 三级交集；平台层 `*` 表示不收紧（插件声明 ∩ 令牌授权）。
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
