import { Controller, Get, Inject } from '@nestjs/common';
import type { EngineAdapter } from '@dsh/shared';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { ENGINE_ADAPTER } from '../engine/engine.module.js';

@Controller('healthz')
export class HealthController {
  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    @Inject(ENGINE_ADAPTER) private readonly adapter: EngineAdapter,
  ) {}

  @Get()
  async health() {
    const engine = this.adapter.healthCheck ? await this.adapter.healthCheck() : { ok: true, checkedAt: new Date().toISOString() };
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
