/**
 * B30-I37a · 内部读 agent 口（仅供引擎桥使用，不对外）。
 *
 * 起因：真机 07 失败根因——SDK 按契约把 agentId 放进 `metadata.agentPreset`
 * （`dsh-sdk-python` 仓 `dsh-sdk/dsh_sdk/agents.py`「选 agent 预设的唯一通道」），桥把它当
 * presetId 去 mount；平台侧此前只有 `GET /internal/presets/:presetId`（I21），没有
 * agentId → presetId 的内部解析出口，I24 的 agent→preset 解析只存在于 facade。
 * 本口是同一份 `agent_identity` 数据（`preset_id` 列）的**第二个出口**，不另写绑定逻辑、
 * 不另写查询。
 *
 * 鉴权与 I21 `internal-preset.controller.ts` **完全同口径**：`PLATFORM_CONFIG.archive.internalToken`，
 * 常量时间比较，空配置 / 缺头 / 空串 / 多段空白一律 fail-closed 401；绝不复用 `facade.apiKey`（两套凭据分离）。
 *
 * 仓储复用 mount 运行时那份 identity 仓储（`createMountRuntime()` 装配的唯一 PG 真相源，
 * 与 I24 facade 端口同一份 `agentRepository.getAgent()`），不自建池；PG 未配置（休眠）时回 503。
 */

import { timingSafeEqual } from 'node:crypto';
import {
  Controller,
  Get,
  Headers,
  Inject,
  NotFoundException,
  Param,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import type { AgentStatus } from '../identity/identity.repository.js';
import { MOUNT_RUNTIME, type MountRuntime } from './mount.runtime.js';

/**
 * 常量时间比较；配置内部令牌为空时 fail-closed 返回 false。
 * 与 I21 `internal-preset.controller.ts` / `session/session.controller.ts` 的守卫逐字同源
 * （派单纪律：照抄既有守卫，不自创鉴权）。
 */
function safeTokenEqual(provided: string | undefined, expected: string): boolean {
  if (!expected || provided === undefined || provided === '') return false;
  if (/\s/.test(provided)) return false; // 多段/空白一律拒绝
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * `GET /internal/agents/:agentId`：按 agentId 回读其绑定的 presetId（连同 orgId / status）。
 * 出参 `presetId` 未绑定时显式 `null`（不省略字段、不回空串）。
 */
@Controller('internal/agents')
export class InternalAgentController {
  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    @Inject(MOUNT_RUNTIME) private readonly runtime: MountRuntime,
  ) {}

  @Get(':agentId')
  async read(
    @Headers('x-internal-token') token: string | undefined,
    @Param('agentId') agentId: string,
  ): Promise<{ agentId: string; orgId: string; presetId: string | null; status: AgentStatus }> {
    this.assertInternalToken(token);

    const repository = this.runtime.agentRepository;
    if (repository === undefined) {
      throw new ServiceUnavailableException({
        error: { code: 'UPSTREAM_UNAVAILABLE', message: 'agent 仓储不可用（PG 未配置）' },
      });
    }

    const agent = await repository.getAgent(agentId);
    if (agent === null) {
      // 错误码沿用既有 agent 端点 `AGENT_NOT_FOUND`，信封走 §1.3 既有风格。
      throw new NotFoundException({
        error: { code: 'AGENT_NOT_FOUND', message: `agent 不存在（${agentId}）` },
      });
    }

    return {
      agentId: agent.agentId,
      orgId: agent.orgId,
      presetId: agent.presetId,
      status: agent.status,
    };
  }

  private assertInternalToken(provided: string | undefined): void {
    if (!safeTokenEqual(provided, this.config.archive.internalToken)) {
      throw new UnauthorizedException({ error: { code: 'UNAUTHORIZED', message: '无效的内部令牌' } });
    }
  }
}
