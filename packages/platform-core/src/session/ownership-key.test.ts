import { describe, expect, it } from 'vitest';
import {
  OwnershipKeyError,
  bindingShardKey,
  normalizeTriple,
  parseShardKey,
  sameOwner,
  shardIndex,
  shardKey,
} from './ownership-key.js';
import { DEFAULT_EXECUTOR_ID } from './session-binding.js';

describe('I06 · shardKey 形状与归一', () => {
  it('三元组 → `<type>:<id>@<executor>`', () => {
    expect(shardKey('user', 'u-1234', 'local')).toBe('user:u-1234@local');
    expect(shardKey('agent', 'agt_01J9Z6Q0R7X2M4T8V1B3N5C9KD', 'pod:3f2a1c')).toBe(
      'agent:agt_01J9Z6Q0R7X2M4T8V1B3N5C9KD@pod:3f2a1c',
    );
    expect(shardKey('service', 'svc-portal', 'butler:org-a')).toBe('service:svc-portal@butler:org-a');
  });

  it('executorId 缺省/null/空串 一律归一成 local（同一个键）', () => {
    const base = shardKey('user', 'u-1', 'local');
    expect(shardKey('user', 'u-1')).toBe(base);
    expect(shardKey('user', 'u-1', null)).toBe(base);
    expect(shardKey('user', 'u-1', '')).toBe(base);
    expect(shardKey('user', 'u-1', undefined)).toBe(base);
    expect(DEFAULT_EXECUTOR_ID).toBe('local');
  });

  it('principalId 两端空白被 trim，中间空白/`@`/`/` 判非法（不清洗）', () => {
    expect(shardKey('user', '  u-1  ')).toBe('user:u-1@local');
    expect(() => shardKey('user', 'u 1')).toThrow(OwnershipKeyError);
    expect(() => shardKey('user', 'u@1')).toThrow(/principalId 含非法字符/);
    expect(() => shardKey('user', 'u/1')).toThrow(/principalId 含非法字符/);
    expect(() => shardKey('user', '')).toThrow(/principalId 不能为空/);
    expect(() => shardKey('user', '   ')).toThrow(/principalId 不能为空/);
  });

  it('principalType 必须是四值之一（与 DB check 同源）', () => {
    for (const type of ['user', 'agent', 'service', 'system'] as const) {
      expect(shardKey(type, 'x')).toBe(`${type}:x@local`);
    }
    expect(() => shardKey('person' as never, 'x')).toThrow(/principalType 非法/);
  });

  it('executorId 必须过 EXECUTOR_ID_RE（Local / 裸 pod uid / 空 scheme 都拒）', () => {
    expect(() => shardKey('user', 'u-1', 'Local')).toThrow(/executorId 非法/);
    expect(() => shardKey('user', 'u-1', 'pod:')).toThrow(/executorId 非法/);
    expect(() => shardKey('user', 'u-1', 'pc:')).toThrow(/executorId 非法/);
    expect(() => shardKey('user', 'u-1', 'k8s:pod')).toThrow(/executorId 非法/);
    expect(shardKey('user', 'u-1', 'pc:dev.01')).toBe('user:u-1@pc:dev.01');
  });

  it('纯函数：同入参永远同键，且不改入参对象', () => {
    const input = { principalType: 'user' as const, principalId: 'u-1', executorId: 'pod:abc' };
    const snapshot = { ...input };
    const first = bindingShardKey(input);
    const second = bindingShardKey(input);
    expect(first).toBe(second);
    expect(input).toEqual(snapshot);
  });

  it('类型不同 → 键不同（同名 id 不串）', () => {
    expect(shardKey('user', 'x-1')).not.toBe(shardKey('agent', 'x-1'));
    expect(shardKey('user', 'x-1', 'local')).not.toBe(shardKey('user', 'x-1', 'pod:p1'));
  });
});

describe('I06 · 反解与比较', () => {
  it('parseShardKey 能逐字往返', () => {
    for (const key of ['user:u-1@local', 'agent:agt_x@pod:abc', 'service:svc-portal@butler:org-a', 'system:platform@local']) {
      const triple = parseShardKey(key);
      expect(triple).not.toBeNull();
      expect(shardKey(triple?.principalType as never, String(triple?.principalId), String(triple?.executorId))).toBe(key);
    }
  });

  it('非本模块产出的形状一律 null（不做"尽量解析"）', () => {
    for (const bad of ['', 'user', 'user:u-1', '@local', 'user:@local', 'user:u-1@', 'nobody:u-1@local', 'user:u 1@local']) {
      expect(parseShardKey(bad)).toBeNull();
    }
    expect(parseShardKey(undefined as never)).toBeNull();
  });

  it('sameOwner 按归一后的键比，不按字段逐个比', () => {
    expect(sameOwner({ principalType: 'user', principalId: 'u-1' }, { principalType: 'user', principalId: 'u-1', executorId: 'local' })).toBe(true);
    expect(sameOwner({ principalType: 'user', principalId: 'u-1' }, { principalType: 'user', principalId: 'u-1', executorId: 'pod:p1' })).toBe(false);
    expect(sameOwner({ principalType: 'user', principalId: 'u-1' }, { principalType: 'agent', principalId: 'u-1' })).toBe(false);
  });

  it('normalizeTriple 与 shardKey 用的是同一套校验', () => {
    expect(normalizeTriple({ principalType: 'user', principalId: ' u-9 ' })).toEqual({
      principalType: 'user',
      principalId: 'u-9',
      executorId: 'local',
    });
    expect(() => normalizeTriple({ principalType: 'person' as never, principalId: 'u-9' })).toThrow(OwnershipKeyError);
  });
});

describe('I06 · shardIndex 分桶', () => {
  it('同键同桶，且落在 [0, buckets) 内', () => {
    const key = shardKey('agent', 'agt_x', 'pod:p1');
    const a = shardIndex(key, 16);
    expect(a).toBe(shardIndex(key, 16));
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(16);
  });

  it('跨进程稳定：写死的期望值（算法或字符串一改就会红）', () => {
    // FNV-1a 32：这三个值是把实现钉在测试里的锚点，改实现必须同时改这里并在回执里说明原因
    expect(shardIndex('user:u-1@local', 8)).toBe(6);
    expect(shardIndex('agent:agt_x@pod:p1', 8)).toBe(1);
    expect(shardIndex('service:svc-portal@butler:org-a', 4)).toBe(3);
  });

  it('buckets 非法抛错（0 / 负数 / 小数）', () => {
    expect(() => shardIndex('k', 0)).toThrow(/buckets/);
    expect(() => shardIndex('k', -1)).toThrow(/buckets/);
    expect(() => shardIndex('k', 1.5)).toThrow(/buckets/);
  });

  it('分布不退化：200 个主体至少落满一半桶', () => {
    const buckets = 16;
    const hit = new Set<number>();
    for (let i = 0; i < 200; i += 1) hit.add(shardIndex(shardKey('user', `u-${String(i)}`), buckets));
    expect(hit.size).toBeGreaterThanOrEqual(buckets / 2);
  });
});
