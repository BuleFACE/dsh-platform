/**
 * B29-I-timefix · 时间归一出口的单测。
 *
 * 这个文件守的是"格式契约"本身：对外只有一种形态 `YYYY-MM-DDTHH:mm:ss.sssZ`，
 * 毫秒不许被吞、`Date.toString()` 那种带 `GMT` 的形态一个字都不许漏出去。
 */

import { describe, expect, it } from 'vitest';
import { toIso, toIsoOrNull } from './time.js';

describe('toIso：毫秒不丢', () => {
  it('Date（pg 对 TIMESTAMPTZ 的返回类型）：毫秒原样保留', () => {
    expect(toIso(new Date('2026-12-04T07:26:42.033Z'), 'f')).toBe('2026-12-04T07:26:42.033Z');
    expect(toIso(new Date('2026-12-04T07:26:42.369Z'), 'f')).toBe('2026-12-04T07:26:42.369Z');
    expect(toIso(new Date('2026-12-04T07:26:42.001Z'), 'f')).toBe('2026-12-04T07:26:42.001Z');
  });

  it('【守卫】不再出现 Date.toString() 形态（无 GMT、不是本地时间串）', () => {
    const out = toIso(new Date('2026-12-04T07:26:42.033Z'), 'f');
    expect(out).not.toContain('GMT');
    expect(out).not.toContain(' ');
    expect(out).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('字符串输入（ISO / 带偏移）也归一到同一形态', () => {
    expect(toIso('2026-12-04T07:26:42Z', 'f')).toBe('2026-12-04T07:26:42.000Z');
    expect(toIso('2026-12-04T15:26:42.033+08:00', 'f')).toBe('2026-12-04T07:26:42.033Z');
  });

  it('空值 / 非法值抛错，且错误里带字段名（不静默回落成当前时间）', () => {
    expect(() => toIso(null, 'task.due_at')).toThrow(/task\.due_at 为空/);
    expect(() => toIso(undefined, 'task.due_at')).toThrow(/task\.due_at 为空/);
    expect(() => toIso('', 'agent_identity.created_at')).toThrow(/agent_identity\.created_at 为空/);
    expect(() => toIso('   ', 'x.created_at')).toThrow(/x\.created_at 为空/);
    expect(() => toIso('nope', 'x.created_at')).toThrow(/不是合法时刻/);
    expect(() => toIso(new Date('nope'), 'x.created_at')).toThrow(/不是合法时刻/);
  });
});

describe('toIsoOrNull：可空列', () => {
  it('null / undefined → null（不是空串，不是 1970）', () => {
    expect(toIsoOrNull(null, 'task.due_at')).toBeNull();
    expect(toIsoOrNull(undefined, 'task.due_at')).toBeNull();
  });

  it('有值就走 toIso，毫秒照样保留', () => {
    expect(toIsoOrNull(new Date('2026-12-05T09:00:00.369Z'), 'task.due_at')).toBe('2026-12-05T09:00:00.369Z');
    expect(toIsoOrNull('2026-12-05T09:00:00Z', 'task.due_at')).toBe('2026-12-05T09:00:00.000Z');
  });

  it('可空列给了非法值也抛错（不把脏数据当 null 吞掉）', () => {
    expect(() => toIsoOrNull('nope', 'task.due_at')).toThrow(/不是合法时刻/);
  });
});
