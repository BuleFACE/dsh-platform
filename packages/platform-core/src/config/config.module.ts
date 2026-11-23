import { Global, Module } from '@nestjs/common';
import path from 'node:path';
import { loadConfig, type PlatformConfig } from './config.loader.js';

export const PLATFORM_CONFIG = 'PLATFORM_CONFIG';

export function resolveConfigDir(): string {
  if (process.env.DSH_CONFIG_DIR) return process.env.DSH_CONFIG_DIR;
  // src/config 与 dist/config 到仓库根均为 4 级：config → {src|dist} → platform-core → packages → 仓库根
  return path.resolve(__dirname, '../../../../config');
}

export function resolveEnvName(): string {
  return process.env.DSH_ENV ?? 'local';
}

export function createConfig(): PlatformConfig {
  return loadConfig({
    configDir: resolveConfigDir(),
    env: resolveEnvName(),
    envVars: process.env,
  });
}

@Global()
@Module({
  providers: [{ provide: PLATFORM_CONFIG, useFactory: createConfig }],
  exports: [PLATFORM_CONFIG],
})
export class ConfigModule {}
