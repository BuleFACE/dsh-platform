import 'reflect-metadata';
import { Logger, RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { PLATFORM_CONFIG } from './config/config.module.js';
import type { PlatformConfig } from './config/config.loader.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bufferLogs: false });
  const config = app.get<PlatformConfig>(PLATFORM_CONFIG);

  app.setGlobalPrefix(config.facade.basePath, {
    exclude: [
      'healthz',
      { path: 'internal/(.*)', method: RequestMethod.ALL },
      { path: 'admin/(.*)', method: RequestMethod.ALL },
      { path: 'v1/sessions/(.*)', method: RequestMethod.ALL },
    ],
  });
  app.enableShutdownHooks();

  await app.listen(config.server.port, config.server.host);

  const logger = new Logger('Bootstrap');
  logger.log(
    `env=${config.app.env} adapter=${config.engine.adapter} listen=${config.server.host}:${config.server.port}`,
  );
  logger.log(`OpenAI facade  => http://127.0.0.1:${config.server.port}${config.facade.basePath}`);
  logger.log(`healthz        => http://127.0.0.1:${config.server.port}/healthz`);
  logger.log(`models         = ${config.facade.models.map((m) => m.id).join(', ')}`);
  for (const warning of config.audit.warnings) {
    logger.warn(`[审计鉴权] ${warning}`);
  }
  for (const warning of config.facade.warnings) {
    logger.warn(`[门面鉴权] ${warning}`);
  }
  for (const warning of config.mcp.warnings) {
    logger.warn(`[MCP 令牌/片段] ${warning}`);
  }
  for (const warning of config.archive.warnings) {
    logger.warn(`[工作区存档] ${warning}`);
  }
  for (const warning of config.gateway.warnings) {
    logger.warn(`[记忆网关] ${warning}`);
  }
  for (const warning of config.c7.warnings) {
    logger.warn(`[C7] ${warning}`);
  }
}

void bootstrap();
