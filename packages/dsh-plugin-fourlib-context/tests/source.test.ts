/**
 * 视图解析 / 配置归一（纯函数层）。
 *
 * 端点契约见 `README.md`：平台侧返回**已合并**的四库视图，插件只做宽松解析——
 * 认识的行走视图，不认识的行走垃圾桶；一个已知块都没有则判 `shape_invalid`
 * （多半是打到了别的端点，不能静默当空视图混过去）。
 */
import { describe, expect, it } from 'vitest';
import { applyBudget, countsOf, DEFAULT_BUDGET, DEFAULT_ORDER, DEFAULT_TIMEOUT_MS, resolveConfig, VIEW_PATH } from '../src/index.js';
import { parseView } from '../src/source.js';
import { sampleView } from './helpers.js';

describe('parseView · 宽松解析', () => {
  it('接受扁平形状（key/value）与平台原形（active.value + layers）', () => {
    const result = parseView({
      memory: [{ key: 'm-1', value: '记忆一' }],
      knowledge: [
        { key: 'kb-1', active: { value: '知识一' }, status: 'conflict', layers: [{ scope: 'user' }, { scope: 'platform' }] },
      ],
      rules: [{ key: 'r-1', value: '规则一' }],
      params: [{ key: 'p-1', value: '参数一' }],
      conflicts: [{ key: 'kb-1', layers: [{ scope: 'user' }] }],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.memory).toEqual([{ key: 'm-1', value: '记忆一' }]);
    expect(result.view.knowledge).toEqual([
      { key: 'kb-1', value: '知识一', status: 'conflict', scopes: ['user', 'platform'] },
    ]);
    expect(result.view.rules[0]?.status).toBe('unique');
    expect(result.view.params).toEqual([{ key: 'p-1', value: '参数一' }]);
    expect(result.view.conflicts).toEqual([{ key: 'kb-1', scopes: ['user'] }]);
  });

  it('空对象是合法的"无上下文"；没有已知块 ⇒ shape_invalid；非对象 ⇒ shape_invalid', () => {
    const empty = parseView({});
    expect(empty.ok).toBe(true);
    if (empty.ok) expect(countsOf(empty.view)).toEqual({ memory: 0, knowledge: 0, rules: 0, params: 0, conflicts: 0 });

    expect(parseView({ items: [], total: 0 })).toEqual({ ok: false, reason: 'shape_invalid', detail: 'no_known_block' });
    expect(parseView(null)).toEqual({ ok: false, reason: 'shape_invalid', detail: 'not_object' });
    expect(parseView([1, 2, 3])).toEqual({ ok: false, reason: 'shape_invalid', detail: 'not_object' });
  });

  it('坏行被丢弃而不是整包报废（键缺失 / 非对象 / 值非字符串）', () => {
    const result = parseView({
      rules: [{ key: '', value: '无键' }, 'not-an-object', { key: 'r-ok', value: '好的' }, { key: 'r-novalue' }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.rules.map((entry) => entry.key)).toEqual(['r-ok', 'r-novalue']);
    expect(result.view.rules[1]?.value).toBe('');
  });
});

describe('resolveConfig · 配置归一（缺省已落位）', () => {
  it('缺省：启用、order 200、无端点、超时 800、令牌取环境变量名', () => {
    expect(resolveConfig()).toEqual({
      enabled: true,
      order: DEFAULT_ORDER,
      viewUrl: null,
      tokenEnv: 'DSH__FOURLIB_CONTEXT_TOKEN',
      token: null,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
  });

  it('baseUrl → viewUrl（去尾斜杠）；viewUrl 优先；非法值回落缺省而不报错', () => {
    expect(resolveConfig({ baseUrl: 'http://platform.test/' }).viewUrl).toBe(`http://platform.test${VIEW_PATH}`);
    expect(resolveConfig({ baseUrl: 'http://a/', viewUrl: 'http://b/x' }).viewUrl).toBe('http://b/x');
    const fallback = resolveConfig({
      order: Number.NaN,
      timeoutMs: -1,
      enabled: false,
      baseUrl: '   ',
      tokenEnv: '  ',
    });
    expect(fallback.order).toBe(DEFAULT_ORDER);
    expect(fallback.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    expect(fallback.viewUrl).toBeNull();
    expect(fallback.tokenEnv).toBe('DSH__FOURLIB_CONTEXT_TOKEN');
    expect(fallback.enabled).toBe(false);
  });
});

describe('预算：防御性截断与计数', () => {
  it('每块按上限截断，不改内容顺序', () => {
    const rules = ['a', 'b', 'c'].map((key) => ({ key, value: key, status: 'unique' as const, scopes: [] }));
    const trimmed = applyBudget(sampleView({ rules }), { maxEntriesPerBlock: 2 });
    expect(trimmed.rules.map((entry) => entry.key)).toEqual(['a', 'b']);
    expect(countsOf(trimmed).rules).toBe(2);
  });

  it('缺省预算足够宽松（不误伤正常量级）', () => {
    const rules = Array.from({ length: 30 }, (_v, i) => ({ key: `r-${i}`, value: '', status: 'unique' as const, scopes: [] }));
    expect(applyBudget(sampleView({ rules }), DEFAULT_BUDGET).rules).toHaveLength(30);
  });
});
