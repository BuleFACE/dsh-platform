import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyEnvOverrides, evaluateTokenGuard, loadConfig, ConfigError } from './loader.js';
import { makeConfig } from '../test-helpers.js';

describe('环境变量覆盖（snake_case 段名 → camelCase）', () => {
  it('DSH__K8S__EXTERNAL_HOST 映射到 k8s.externalHost', () => {
    const cfg = makeConfig({ k8s: { ...makeConfig().k8s, externalHost: '' } });
    const out = applyEnvOverrides(cfg, { DSH__K8S__EXTERNAL_HOST: '10.0.0.9' });
    expect(out.k8s.externalHost).toBe('10.0.0.9');
  });

  it('DSH__SCHEDULER__K8S__ARCHIVEPLATFORMURL 映射到 k8s.archivePlatformUrl（SCHEDULER 前缀别名剥离）', () => {
    const cfg = makeConfig();
    const out = applyEnvOverrides(cfg, {
      DSH__SCHEDULER__K8S__ARCHIVEPLATFORMURL: 'http://platform-core.dsh-platform:3100',
    });
    expect(out.k8s.archivePlatformUrl).toBe('http://platform-core.dsh-platform:3100');
  });

  it('DSH__K8S__ARCHIVE_PLATFORM_URL 别名同样映射到 k8s.archivePlatformUrl', () => {
    const cfg = makeConfig();
    const out = applyEnvOverrides(cfg, {
      DSH__K8S__ARCHIVE_PLATFORM_URL: 'http://platform-core.dsh-platform:3100',
    });
    expect(out.k8s.archivePlatformUrl).toBe('http://platform-core.dsh-platform:3100');
  });

  it('DSH__SESSION_POD__IDLE_TTL_SECONDS 映射到 sessionPod.idleTtlSeconds', () => {
    const cfg = makeConfig();
    const out = applyEnvOverrides(cfg, { DSH__SESSION_POD__IDLE_TTL_SECONDS: '45' });
    expect(out.sessionPod.idleTtlSeconds).toBe(45);
  });

  it('DSH__WARM_POOL__SIZE 映射到 warmPool.size', () => {
    const cfg = makeConfig();
    const out = applyEnvOverrides(cfg, { DSH__WARM_POOL__SIZE: '6' });
    expect(out.warmPool.size).toBe(6);
  });

  it('DSH__SESSION_POD__MAX_SESSIONS_PER_USER 映射到 sessionPod.maxSessionsPerUser', () => {
    const cfg = makeConfig();
    const out = applyEnvOverrides(cfg, { DSH__SESSION_POD__MAX_SESSIONS_PER_USER: '2' });
    expect(out.sessionPod.maxSessionsPerUser).toBe(2);
  });

  it('新增阈值键 env 映射：reapIntervalSeconds / probeConcurrency / maxBodyBytes', () => {
    const cfg = makeConfig();
    const out = applyEnvOverrides(cfg, {
      DSH__SESSION_POD__REAP_INTERVAL_SECONDS: '10',
      DSH__K8S__PROBE_CONCURRENCY: '2',
      DSH__HTTP__MAX_BODY_BYTES: '512000',
    });
    expect(out.sessionPod.reapIntervalSeconds).toBe(10);
    expect(out.k8s.probeConcurrency).toBe(2);
    expect(out.http.maxBodyBytes).toBe(512000);
  });

  it('autoscaler 段 env 映射：DSH__AUTOSCALER__* 下沉到 autoscaler.*', () => {
    const cfg = makeConfig();
    const out = applyEnvOverrides(cfg, {
      DSH__AUTOSCALER__ENABLED: 'false',
      DSH__AUTOSCALER__SCALE_UP_WATERMARK: '0.6',
      DSH__AUTOSCALER__SCALE_DOWN_COOLDOWN_SECONDS: '90',
      DSH__AUTOSCALER__SCALE_DOWN_STREAK: '4',
    });
    expect(out.autoscaler.enabled).toBe(false);
    expect(out.autoscaler.scaleUpWatermark).toBe(0.6);
    expect(out.autoscaler.scaleDownCooldownSeconds).toBe(90);
    expect(out.autoscaler.scaleDownStreak).toBe(4);
  });
});

describe('鉴权启动守卫（token）', () => {
  function tmpConfigDir(): string {
    return mkdtempSync(path.join(os.tmpdir(), 'dsh-sched-cfg-'));
  }

  it('非 local 环境空 token：evaluateTokenGuard 判定 fail-nonlocal-empty', () => {
    const cfg = makeConfig({ app: { name: 'dsh-scheduler', env: 'prod' }, token: '' });
    expect(evaluateTokenGuard(cfg)).toBe('fail-nonlocal-empty');
  });

  it('非 local 环境空 token：loadConfig fail-fast 抛 ConfigError', () => {
    expect(() =>
      loadConfig({
        configDir: tmpConfigDir(),
        env: 'test',
        envVars: { DSH__K8S__EXTERNAL_HOST: '10.0.0.9' },
      }),
    ).toThrow(ConfigError);
  });

  it('local 环境空 token：启动放行，守卫返回 warn-local-empty', () => {
    const cfg = loadConfig({ configDir: tmpConfigDir(), env: 'local' });
    expect(cfg.token).toBe('');
    expect(evaluateTokenGuard(cfg)).toBe('warn-local-empty');
  });

  it('token 已配置：守卫返回 ok', () => {
    expect(evaluateTokenGuard(makeConfig())).toBe('ok');
  });
});

describe('M2.5 阈值外置默认值落盘', () => {
  it('loadConfig 默认层提供新增阈值键默认值（默认行为不变）', () => {
    const cfg = loadConfig({ configDir: mkdtempSync(path.join(os.tmpdir(), 'dsh-sched-cfg-')), env: 'local' });
    expect(cfg.sessionPod.reapIntervalSeconds).toBe(30);
    expect(cfg.k8s.probeConcurrency).toBe(1);
    expect(cfg.k8s.apiTimeoutMs).toBe(5000);
    expect(cfg.k8s.kubectlTimeoutMs).toBe(180_000);
    expect(cfg.k8s.archivePlatformUrl).toBe('');
    expect(cfg.http.maxBodyBytes).toBe(1 << 20);
    expect(cfg.autoscaler.enabled).toBe(true);
    expect(cfg.autoscaler.scaleUpStep).toBe(2);
    expect(cfg.autoscaler.scaleDownStep).toBe(1);
    expect(cfg.autoscaler.scaleUpStreak).toBe(1);
    expect(cfg.autoscaler.scaleDownStreak).toBe(3);
  });

  it('autoscaler 水位非法（down≥up / 越界）fail-fast 抛 ConfigError', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-sched-cfg-'));
    writeFileSync(path.join(dir, 'local.yaml'), '', 'utf8');
    expect(() =>
      loadConfig({
        configDir: dir,
        env: 'local',
        envVars: { DSH__AUTOSCALER__SCALE_DOWN_WATERMARK: '0.8', DSH__AUTOSCALER__SCALE_UP_WATERMARK: '0.5' },
      }),
    ).toThrow(ConfigError);
  });
});
