import { describe, expect, it, vi } from 'vitest';
import type { PlatformConfig } from '../config/config.loader.js';
import type { AuditService } from './audit.service.js';
import { AuditPruneScheduler } from './audit-prune.scheduler.js';

function makeConfig(overrides: { enabled: boolean; retentionDays: number; pruneIntervalHours: number }): PlatformConfig {
  return {
    audit: {
      pg: {
        enabled: overrides.enabled,
        url: overrides.enabled ? 'postgres://127.0.0.1:5432/dsh' : '',
        poolMax: 5,
        retentionDays: overrides.retentionDays,
        pruneIntervalHours: overrides.pruneIntervalHours,
        partitionByMonth: true,
        redactKeys: ['token'],
      },
      memory: { enabled: true, capacity: 1000 },
      ingestToken: '',
      adminToken: '',
      allowNoAuth: false,
      allowMemoryWithoutPg: false,
      warnings: [],
    },
  } as unknown as PlatformConfig;
}

function makeScheduler(cfg: PlatformConfig, prune: (days?: number) => Promise<number>): AuditPruneScheduler {
  return new AuditPruneScheduler({ prune } as unknown as AuditService, cfg);
}

describe('AuditPruneScheduler（CR-017 保留清理定时入口）', () => {
  it('retentionDays=0：不启动定时，runOnce 不调 prune，返回 0', async () => {
    const prune = vi.fn(async () => 5);
    const scheduler = makeScheduler(makeConfig({ enabled: true, retentionDays: 0, pruneIntervalHours: 24 }), prune);
    scheduler.onModuleInit();
    await expect(scheduler.runOnce()).resolves.toBe(0);
    expect(prune).not.toHaveBeenCalled();
    scheduler.onModuleDestroy();
  });

  it('pruneIntervalHours=0：不启动进程内定时器；手动 runOnce 仍可触发清理', async () => {
    const prune = vi.fn(async () => 5);
    const scheduler = makeScheduler(makeConfig({ enabled: true, retentionDays: 30, pruneIntervalHours: 0 }), prune);
    scheduler.onModuleInit();
    await expect(scheduler.runOnce()).resolves.toBe(5);
    expect(prune).toHaveBeenCalledTimes(1);
    scheduler.onModuleDestroy();
  });

  it('未启 PG：不启动定时，runOnce 不调 prune', async () => {
    const prune = vi.fn(async () => 5);
    const scheduler = makeScheduler(makeConfig({ enabled: false, retentionDays: 30, pruneIntervalHours: 24 }), prune);
    scheduler.onModuleInit();
    await expect(scheduler.runOnce()).resolves.toBe(0);
    expect(prune).not.toHaveBeenCalled();
    scheduler.onModuleDestroy();
  });

  it('启用配置：runOnce 委托 AuditService.prune 并返回清理行数；destroy 清理定时器', async () => {
    const prune = vi.fn(async () => 3);
    const scheduler = makeScheduler(makeConfig({ enabled: true, retentionDays: 30, pruneIntervalHours: 24 }), prune);
    scheduler.onModuleInit();
    await expect(scheduler.runOnce()).resolves.toBe(3);
    expect(prune).toHaveBeenCalledTimes(1);
    scheduler.onModuleDestroy();
  });

  it('prune 抛错：runOnce 吞错返回 0，不向上抛出', async () => {
    const prune = vi.fn(async () => {
      throw new Error('pg down');
    });
    const scheduler = makeScheduler(makeConfig({ enabled: true, retentionDays: 30, pruneIntervalHours: 24 }), prune);
    scheduler.onModuleInit();
    await expect(scheduler.runOnce()).resolves.toBe(0);
    scheduler.onModuleDestroy();
  });
});
