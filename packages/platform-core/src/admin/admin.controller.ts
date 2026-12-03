import {
  Body,
  Controller,
  Get,
  Headers,
  HttpException,
  Inject,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { FOURLIB_SERVICE } from '../gateway/gateway.module.js';
import type { FourLibService } from '../fourlib/fourlib.service.js';
import { MCP_BIND_STORE, MCP_TOKEN_SERVICES } from '../mcp/mcp.module.js';
import type { McpTokenServices } from '../mcp/mcp-factory.js';
import type { SessionBindStore } from '../mcp/bind.js';
import { RuntimeAdminService } from './runtime-admin.service.js';
import { ReleaseInfoService } from './release-info.service.js';
import { assertAdminToken } from './admin-auth.js';

/**
 * 平台管理端控制器（方案 A：门户二开内的只读台账 + 受控动作）。
 *
 * 鉴权：`X-Admin-Token` 比对 `config.audit.adminToken`；配置为空 fail-closed 401。
 * 除标注受控动作外全部只读；前端/门户代理不得直连数据库或调度器。
 *
 * 路由与既有 `/admin/audit/events` 同属 admin 前缀（main.ts 全局前缀已排除）。
 */
@Controller()
export class AdminController {
  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    private readonly runtime: RuntimeAdminService,
    @Inject(FOURLIB_SERVICE) private readonly fourlib: FourLibService,
    @Inject(MCP_TOKEN_SERVICES) private readonly tokens: McpTokenServices,
    @Inject(MCP_BIND_STORE) private readonly bindStore: SessionBindStore,
  ) {}

  // 版本信息为只读汇总，不注册为 Nest Provider：构造期直接装配，读取失败在服务内降级为 null。
  private readonly releaseInfo = new ReleaseInfoService();

  private guard(token: string | undefined): void {
    assertAdminToken(token, this.config.audit.adminToken);
  }

  /** 页面一：会话与暖池实时快照 */
  @Get('admin/runtime/status')
  async runtimeStatus(@Headers('x-admin-token') token: string | undefined) {
    this.guard(token);
    const [snapshot, release] = await Promise.all([
      this.runtime.snapshot(),
      this.releaseInfo.describe(),
    ]);
    return { ...snapshot, ...release };
  }

  /** 页面一：对单会话强制回收（受控）。三态：released 200；local-only 200+显式状态；failed 502。 */
  @Post('admin/runtime/sessions/:sessionId/release')
  async forceRelease(
    @Headers('x-admin-token') token: string | undefined,
    @Param('sessionId') sessionId: string,
    @Body() body: { reason?: string } | undefined,
  ) {
    this.guard(token);
    const reason = typeof body?.reason === 'string' ? body.reason : undefined;
    const result = await this.runtime.forceRelease(sessionId, reason);
    if (result.outcome === 'failed') {
      // 调度器明确拒绝（4xx）：非 2xx；body 仍带三态明细，前端按失败报错、不清列表。
      throw new HttpException(result, 502);
    }
    return result;
  }

  /** 页面三：四库作用域资源台账 + 归属关系（只读） */
  @Get('admin/fourlib/overview')
  async fourlibOverview(@Headers('x-admin-token') token: string | undefined) {
    this.guard(token);
    return this.fourlib.adminOverview();
  }

  /** 页面四：会话插件绑定台账（只读，复用既有 self-built bind 链） */
  @Get('admin/mcp/binds')
  async mcpBinds(@Headers('x-admin-token') token: string | undefined) {
    this.guard(token);
    return { binds: this.bindStore.listAll() };
  }

  /** 页面四：主令牌台账（只读，不含明文/hash/salt） */
  @Get('admin/mcp/tokens/main')
  async mainTokens(@Headers('x-admin-token') token: string | undefined) {
    this.guard(token);
    return { tokens: this.tokens.main.list() };
  }

  /** 页面四：派生令牌台账（只读，不含明文/hash/salt） */
  @Get('admin/mcp/tokens/derived')
  async derivedTokens(@Headers('x-admin-token') token: string | undefined) {
    this.guard(token);
    return { tokens: this.tokens.derived.auditExport() };
  }

  /** 页面四：吊销主令牌（受控） */
  @Post('admin/mcp/tokens/main/:tokenId/revoke')
  async revokeMain(@Headers('x-admin-token') token: string | undefined, @Param('tokenId') tokenId: string) {
    this.guard(token);
    const revoked = this.tokens.main.revoke(tokenId.trim());
    if (!revoked) throw new NotFoundException('主令牌不存在或已吊销');
    return { tokenId: tokenId.trim(), revoked: true, revokedAt: new Date().toISOString() };
  }

  /** 页面四：吊销派生令牌（受控） */
  @Post('admin/mcp/tokens/derived/:tokenId/revoke')
  async revokeDerived(@Headers('x-admin-token') token: string | undefined, @Param('tokenId') tokenId: string) {
    this.guard(token);
    const revoked = this.tokens.derived.revoke(tokenId.trim());
    if (!revoked) throw new NotFoundException('派生令牌不存在或已吊销');
    return { tokenId: tokenId.trim(), revoked: true, revokedAt: new Date().toISOString() };
  }
}
