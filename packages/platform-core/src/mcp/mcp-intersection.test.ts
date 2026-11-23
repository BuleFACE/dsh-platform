import { describe, expect, it } from 'vitest';
import { intersectTools } from './tool-intersection.js';

describe('M2.3 三级工具交集', () => {
  it('平台允许 ∩ 插件声明 ∩ 令牌授权：仅 a 进入交集，其余列入 excluded', () => {
    const result = intersectTools(
      ['search', 'read', 'delete'], // 平台允许集
      ['search', 'read', 'upload'], // 插件声明集
      ['search', 'run'], // 令牌授权集
    );
    expect(result.allowed).toEqual(['search']);
    expect(result.excluded).toEqual(['delete', 'read', 'run', 'upload']);
  });

  it('三集完全一致 → 全部 allowed，excluded 为空；空集 → allowed 为空', () => {
    const same = intersectTools(['a', 'b'], ['b', 'a'], ['a', 'b']);
    expect(same.allowed).toEqual(['a', 'b']);
    expect(same.excluded).toEqual([]);

    const empty = intersectTools([], ['a'], ['a']);
    expect(empty.allowed).toEqual([]);
  });
});
