/**
 * B33-L06 · 组织子上限护栏单测（纯计数，不连 NATS）。
 *
 * 覆盖：占用到上限 / 释放回收 / 释放不回退为负 / 上限非法值拒构造 / 组织间隔离 / 快照口径。
 */
import { describe, expect, it } from 'vitest';
import { OrgLimiter, DEFAULT_MAX_PER_ORG } from '../src/org-limiter.js';

describe('OrgLimiter 组织子上限护栏', () => {
  it('默认上限为 4，未满时 tryAcquire 成功并计数', () => {
    const limiter = new OrgLimiter();
    expect(limiter.maxPerOrg).toBe(DEFAULT_MAX_PER_ORG);
    expect(limiter.count('org-a')).toBe(0);
    for (let i = 0; i < DEFAULT_MAX_PER_ORG; i += 1) {
      expect(limiter.tryAcquire('org-a')).toBe(true);
    }
    expect(limiter.count('org-a')).toBe(DEFAULT_MAX_PER_ORG);
  });

  it('达上限后再占用返回 false，不改动计数', () => {
    const limiter = new OrgLimiter(2);
    expect(limiter.tryAcquire('org-a')).toBe(true);
    expect(limiter.tryAcquire('org-a')).toBe(true);
    expect(limiter.tryAcquire('org-a')).toBe(false);
    expect(limiter.count('org-a')).toBe(2);
  });

  it('释放回收名额：释放后可再次占用；计数归零清理桶键', () => {
    const limiter = new OrgLimiter(2);
    expect(limiter.tryAcquire('org-a')).toBe(true);
    expect(limiter.tryAcquire('org-a')).toBe(true);
    limiter.release('org-a');
    expect(limiter.count('org-a')).toBe(1);
    expect(limiter.tryAcquire('org-a')).toBe(true);
    limiter.release('org-a');
    limiter.release('org-a');
    expect(limiter.count('org-a')).toBe(0);
    expect(limiter.snapshot().has('org-a')).toBe(false);
  });

  it('释放不回退为负：占用不足时静默不再扣减', () => {
    const limiter = new OrgLimiter(2);
    limiter.release('org-a');
    limiter.release('org-a');
    expect(limiter.count('org-a')).toBe(0);
    expect(limiter.tryAcquire('org-a')).toBe(true);
  });

  it('组织间隔离：org-a 占满不阻塞 org-b', () => {
    const limiter = new OrgLimiter(2);
    expect(limiter.tryAcquire('org-a')).toBe(true);
    expect(limiter.tryAcquire('org-a')).toBe(true);
    expect(limiter.tryAcquire('org-b')).toBe(true);
    expect(limiter.tryAcquire('org-b')).toBe(true);
    expect(limiter.snapshot()).toEqual(
      new Map([
        ['org-a', 2],
        ['org-b', 2],
      ]),
    );
  });

  it('上限非法值（0 / 负数 / 非整数 / NaN）拒构造', () => {
    for (const bad of [0, -1, -3, 1.5, NaN]) {
      expect(() => new OrgLimiter(bad)).toThrow(/per-org 上限/);
    }
  });
});
