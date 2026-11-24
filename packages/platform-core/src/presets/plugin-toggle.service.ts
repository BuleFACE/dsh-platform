/**
 * 会话内插件启停编排（契约 §2.1 POST /v1/sessions/:sid/plugins）。
 *
 * - 内部一律走 `BindService.bind`（存在性 / 忙锁 / 片段验签 / 令牌校验 / 三级交集 / 审计）；
 * - 平台侧按 `mcp/tokens` 现有实现铸造主令牌 + 派生令牌，按 `mcp/fragment` 现有实现
 *   HMAC 签名片段；明文令牌不落地、不进 patch、不进审计；
 * - `enabled:false` → 从绑定记录移除；`enabled:true` → 新增 / 续绑；未在请求中的既有绑定保留；
 * - 清空全部绑定时允许空条目集合（BindService.replace），patchGeneration 仍递增。
 */
import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig, PluginConfig } from '../config/config.loader.js';
import { AuditService } from '../audit/audit.service.js';
import { BindService } from '../mcp/bind-service.js';
import type { BindRequestEntry, BoundPlugin, SessionBindRecord } from '../mcp/bind.js';
import { HmacFragmentVerifier, type McpFragment } from '../mcp/fragment.js';
import { MCP_TOKEN_SERVICES } from '../mcp/mcp.module.js';
import type { McpTokenServices } from '../mcp/mcp-factory.js';
import { PresetError, PresetRegistryService } from './preset-registry.service.js';
import type { PluginToggleRequest } from './preset.types.js';

/** 启停编排结果：绑定记录 + 本轮下推桥的条目（明文令牌仅本轮内存，不落记录/审计）。 */
export interface ToggleResult {
  record: SessionBindRecord;
  entries: BindRequestEntry[];
}

@Injectable()
export class PluginToggleService {
  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    private readonly registry: PresetRegistryService,
    private readonly bindService: BindService,
    @Inject(MCP_TOKEN_SERVICES) private readonly tokens: McpTokenServices,
    private readonly audit: AuditService,
  ) {}

  /**
   * 按请求集合重写会话绑定；返回最新绑定记录（含 patchGeneration）与下推条目。
   * 校验失败抛 PresetError / BindError，由控制器归一为 HTTP 响应。
   */
  toggle(sessionId: string, principal: string, requests: PluginToggleRequest[]): ToggleResult {
    if (!principal || principal.trim() === '') {
      throw new PresetError(400, 'INVALID_PRINCIPAL', 'principal 不能为空');
    }
    if (!Array.isArray(requests) || requests.length === 0) {
      throw new PresetError(400, 'INVALID_BODY', 'plugins 必须为非空数组');
    }

    const existing = this.bindService.getRecord(sessionId);
    const kept = new Map<string, BoundPlugin>(existing?.plugins.map((p) => [p.pluginId, p]) ?? []);
    const entries: BindRequestEntry[] = [];
    const changes: Array<{ pluginId: string; enabled: boolean }> = [];

    for (const req of requests) {
      const pluginId = String(req.pluginId ?? '').trim();
      if (!pluginId) throw new PresetError(400, 'INVALID_PLUGIN', 'pluginId 不能为空');
      const plugin = this.registry.getPlugin(pluginId);
      if (!plugin) throw new PresetError(400, 'INVALID_PLUGIN', `注册表未知插件：${pluginId}`);
      if (!plugin.sessionToggle) {
        throw new PresetError(403, 'FORBIDDEN_POLICY', `插件不允许会话内启停：${pluginId}`);
      }
      changes.push({ pluginId, enabled: Boolean(req.enabled) });

      if (!req.enabled) {
        kept.delete(pluginId);
        continue;
      }

      const view = this.registry.listPublicPlugins().find((p) => p.pluginId === pluginId);
      if (view && !view.globallyEnabled) {
        throw new PresetError(403, 'FORBIDDEN_POLICY', `插件已被全局停用：${pluginId}`);
      }
      kept.delete(pluginId);
      entries.push(this.mintEntry(principal, sessionId, plugin, req.tools));
    }

    // 既有保留绑定：明文令牌不落库，按既有 allowedTools 重新铸造后随本轮一并写入。
    for (const [pluginId, bound] of kept) {
      const plugin = this.registry.getPlugin(pluginId);
      if (!plugin) continue; // 注册表已摘除：不再保留
      entries.push(this.mintEntry(principal, sessionId, plugin, bound.allowedTools));
    }

    const record = this.bindService.replace(sessionId, principal, entries);

    void this.audit.record({
      actor: principal,
      scope: 'user',
      action: 'session.plugin-toggle',
      resourceType: 'session',
      resourceId: sessionId,
      sessionId,
      status: 'success',
      payload: { changes, patchGeneration: record.patchGeneration, plugins: record.plugins.map((p) => p.pluginId) },
    });

    return { record, entries };
  }

  /** 铸造主令牌 + 派生令牌 + HMAC 签名片段（平台侧自签，验签链在 BindService 内复核）。 */
  private mintEntry(
    principal: string,
    sessionId: string,
    plugin: PluginConfig,
    requestedTools?: string[],
  ): BindRequestEntry {
    const declared = plugin.tools;
    const requested = Array.isArray(requestedTools) && requestedTools.length > 0 ? requestedTools : undefined;
    if (declared.length > 0 && requested) {
      const missing = requested.filter((t) => !declared.includes(t));
      if (missing.length > 0) {
        throw new PresetError(403, 'FORBIDDEN_TOOL', `工具未在插件白名单：${missing.join(', ')}`);
      }
    }
    const allowedTools = requested ?? (declared.length > 0 ? declared : ['*']);

    const main = this.tokens.main.issue(principal);
    const derived = this.tokens.derived.issue({
      mainTokenId: main.tokenId,
      userId: principal,
      pluginId: plugin.pluginId,
      sessionId,
      server: plugin.pluginId,
      allowedTools,
      ttlMs: this.tokens.ttlMs,
    });

    const now = Date.now();
    const fragment: McpFragment = {
      endpoint: plugin.pluginId,
      tokenRef: `mcp:hub:${plugin.pluginId}`,
      allowedTools,
      lazy: true,
      timeout: 5000,
      nonce: randomBytes(12).toString('hex'),
      expiresAt: now + this.tokens.ttlMs,
      principal,
    };
    const signature = new HmacFragmentVerifier(this.config.mcp.fragment.hmacSecret).sign(plugin.pluginId, fragment);

    return {
      pluginId: plugin.pluginId,
      fragment: { pluginId: plugin.pluginId, fragment, signature },
      token: derived.plaintext,
      ...(requested ? { requestedTools: requested } : {}),
    };
  }
}
