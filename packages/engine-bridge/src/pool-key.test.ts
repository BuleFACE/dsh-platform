import { describe, expect, it } from 'vitest';
import type { PoolKey } from './sdk-host.js';
import { describePoolGroup, normalizePoolPreset, poolGroupKey, samePoolGroup } from './pool-key.js';

const BASE: Omit<PoolKey, 'preset'> = { profile: 'sdk-app', modelRoute: 'default' };

function key(preset?: string): PoolKey {
  return { ...BASE, ...(preset === undefined ? {} : { preset }) };
}

describe('pool-key · 进程组派生（B30-I24）', () => {
  it('两个 agent 绑不同预设（ps_A / ps_B）→ 两组进程：键不同、描述不同、非同组', () => {
    const groupA = key('ps_A');
    const groupB = key('ps_B');

    expect(poolGroupKey(groupA)).not.toBe(poolGroupKey(groupB));
    expect(describePoolGroup(groupA)).not.toBe(describePoolGroup(groupB));
    expect(samePoolGroup(groupA, groupB)).toBe(false);

    // 描述串里能直接看出预设段不同（观测 / 日志取证口径）。
    expect(describePoolGroup(groupA)).toBe('sdk-app+ps_A@default');
    expect(describePoolGroup(groupB)).toBe('sdk-app+ps_B@default');
  });

  it('同一预设 + 同一 profile/路由 → 同组，复用同一常驻进程', () => {
    const first = key('ps_A');
    const second = key('ps_A');

    expect(poolGroupKey(first)).toBe(poolGroupKey(second));
    expect(samePoolGroup(first, second)).toBe(true);
  });

  it('预设段空白归一：前后空白的预设与裸预设同组', () => {
    const trimmed = key('ps_A');
    const padded = key('  ps_A  ');

    expect(normalizePoolPreset('  ps_A  ')).toBe('ps_A');
    expect(samePoolGroup(trimmed, padded)).toBe(true);
  });

  it('未绑定预设：缺省与空串同组；与带预设不同组', () => {
    const missing = key(undefined);
    const empty = key('');

    expect(samePoolGroup(missing, empty)).toBe(true);
    expect(samePoolGroup(missing, key('ps_A'))).toBe(false);
    expect(describePoolGroup(missing)).toBe('sdk-app@default');
  });

  it('模型路由不同 → 不同组，即便预设相同', () => {
    const routeA: PoolKey = { profile: 'sdk-app', modelRoute: 'route-a', preset: 'ps_A' };
    const routeB: PoolKey = { profile: 'sdk-app', modelRoute: 'route-b', preset: 'ps_A' };

    expect(samePoolGroup(routeA, routeB)).toBe(false);
  });
});
