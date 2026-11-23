import { describe, expect, it } from 'vitest';
import { applyEnvOverrides } from './loader.js';
import { makeConfig } from '../test-helpers.js';

describe('环境变量覆盖（snake_case 段名 → camelCase）', () => {
  it('DSH__K8S__EXTERNAL_HOST 映射到 k8s.externalHost', () => {
    const cfg = makeConfig({ k8s: { ...makeConfig().k8s, externalHost: '' } });
    const out = applyEnvOverrides(cfg, { DSH__K8S__EXTERNAL_HOST: '10.0.0.9' });
    expect(out.k8s.externalHost).toBe('10.0.0.9');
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
});
