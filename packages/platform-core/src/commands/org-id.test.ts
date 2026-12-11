/**
 * B33-F1 单测：门面 orgId 形态校验纯函数。
 *
 * 判据：字符集与消费侧二道防线（agentd `parseCommandSubject`）同形 `^[a-z0-9-]{2,32}$`；
 * 合法形态放行，大写 / 点 / 下划线 / 空格 / 非 ASCII / 长度 1 或 >32 / 空串一律判非法。
 */

import { describe, expect, it } from 'vitest';

import { isValidOrgId, ORG_ID_PATTERN } from './org-id.js';

describe('ORG_ID_PATTERN 字符集（与消费侧同形）', () => {
  it('正则锚定首尾、长度 2–32、仅小写字母/数字/连字符', () => {
    expect(ORG_ID_PATTERN.source).toBe('^[a-z0-9-]{2,32}$');
  });

  it.each([
    ['org-a'],
    ['ab'],
    ['a1'],
    ['12-34'],
    ['org-0123456789'],
    ['x'.repeat(32)],
  ])('合法形态 %s → true', (value) => {
    expect(isValidOrgId(value)).toBe(true);
  });

  it.each([
    ['', '空串'],
    ['a', '长度 1'],
    ['A'.repeat(33), '长度 33'],
    ['Org-A', '大写字母'],
    ['org.a', '点号'],
    ['org_a', '下划线'],
    ['org a', '空格'],
    ['org-测试', '非 ASCII'],
    ['org/a', '斜杠'],
    ['org:a', '冒号'],
  ])('非法形态 %s（%s）→ false', (value) => {
    expect(isValidOrgId(value)).toBe(false);
  });
});
