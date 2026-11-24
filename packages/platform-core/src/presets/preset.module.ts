/**
 * 预设 / 插件模块：注册表只读视图、管理侧覆盖层、会话内启停编排。
 *
 * - 复用既有 SessionModule（SessionService / BindService）与 McpModule（令牌服务）；
 * - 不另起数据库连接；管理侧增改为进程内覆盖层，重启回落 yaml（契约 §2.2 一期限制）。
 */
import { Module } from '@nestjs/common';
import { SessionModule } from '../session/session.module.js';
import { McpModule } from '../mcp/mcp.module.js';
import { PresetRegistryService } from './preset-registry.service.js';
import { PluginToggleService } from './plugin-toggle.service.js';
import { SessionPluginsController } from './session-plugins.controller.js';
import { AdminPresetController } from './admin-preset.controller.js';

@Module({
  imports: [SessionModule, McpModule],
  controllers: [SessionPluginsController, AdminPresetController],
  providers: [PresetRegistryService, PluginToggleService],
  exports: [PresetRegistryService, PluginToggleService],
})
export class PresetModule {}
