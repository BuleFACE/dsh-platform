import { Controller, Get, Inject, Optional } from '@nestjs/common';
import type { EngineAdapter, EngineHealth } from '@dsh/shared';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { ENGINE_ADAPTER } from '../engine/engine.module.js';
import { SessionService } from '../session/session.service.js';

/** 底层网络异常原文归一：不把 `TypeError: fetch failed` / ECONNREFUSED 等外露到响应体。 */
function classifyProbeError(error: unknown): 'unreachable' | 'timeout' {
  if (error instanceof Error) {
    if (error.name === 'AbortError') return 'timeout';
    if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|fetch failed/i.test(error.message)) {
      return 'unreachable';
    }
  }
  return 'unreachable';
}

/** 适配器回传明细若是底层异常原文（连接拒绝/DNS/超时/fetch failed），归一为分类口径。 */
function sanitizeEngineHealth(engine: EngineHealth): EngineHealth {
  const raw = engine.detail ?? '';
  if (/TypeError|fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT/i.test(raw)) {
    return { ok: false, detail: 'unreachable', checkedAt: engine.checkedAt };
  }
  return engine;
}

@Controller('healthz')
export class HealthController {
  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    @Inject(ENGINE_ADAPTER) private readonly adapter: EngineAdapter,
    @Optional() @Inject(SessionService) private readonly sessions?: SessionService,
  ) {}

  @Get()
  async health() {
    // CR-004：无活动会话时本无可探测实例，不回退静态 baseUrl 去探死地址；
    // 直接回 `no-active-session` 语义，不暴露底层异常原文。
    const activeCount = this.sessions?.listHandles().length ?? 0;
    let engine: EngineHealth;
    if (activeCount === 0) {
      engine = { ok: true, detail: 'no-active-session', checkedAt: new Date().toISOString() };
    } else {
      try {
        const probed = this.adapter.healthCheck
          ? await this.adapter.healthCheck()
          : { ok: true, checkedAt: new Date().toISOString() };
        engine = sanitizeEngineHealth(probed);
      } catch (error) {
        engine = { ok: false, detail: classifyProbeError(error), checkedAt: new Date().toISOString() };
      }
    }
    return {
      ok: true,
      service: this.config.app.name,
      env: this.config.app.env,
      adapter: this.adapter.kind,
      engine,
      timestamp: new Date().toISOString(),
    };
  }
}
