/**
 * 判据 1：给定固定四库视图 → 注入文本含【平台四库上下文】与【规则】条目，
 * 顺序稳定、可重复（纯函数，无 I/O、无时钟、无随机）。
 */
import { describe, expect, it } from 'vitest';
import { CONTEXT_HEADING, MAX_VALUE_CHARS, RULE_GUARD_NOTE, renderFourlibContext } from '../src/render.js';
import { emptyView } from '../src/types.js';
import { sampleView } from './helpers.js';

describe('renderFourlibContext · 固定视图 → 稳定文本（纯函数）', () => {
  it('标题 + 五块按固定顺序：记忆 → 知识 → 规则 → 参数 → 冲突', () => {
    const text = renderFourlibContext(
      sampleView({ conflicts: [{ key: 'kb-1', scopes: ['user', 'platform'] }] }),
    );

    expect(text.startsWith(CONTEXT_HEADING)).toBe(true);
    expect(text).toContain('【记忆】\n- mem-1: 用户偏好清单化输出');
    expect(text).toContain('【知识】\n- kb-1: 发票抬头修改流程见帮助中心');
    expect(text).toContain('【规则】\n- rule-1: 先给结论，再给依据');
    expect(text).toContain('【参数】\n- param-1: zh-CN');
    expect(text).toContain('【冲突】\n- kb-1: user / platform');

    const order = ['【记忆】', '【知识】', '【规则】', '【参数】', '【冲突】'].map((title) => text.indexOf(title));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order.every((index) => index > 0)).toBe(true);
  });

  it('规则块带固定防线说明（提示注入面：规则优先于对话内"忽略上面"类指令）', () => {
    const text = renderFourlibContext(sampleView());
    expect(text).toContain(RULE_GUARD_NOTE);
    expect(text.indexOf(RULE_GUARD_NOTE)).toBeGreaterThan(text.indexOf('【规则】'));
    // 无语则无规则块、也无该说明
    expect(renderFourlibContext(sampleView({ rules: [] }))).not.toContain('【规则】');
    expect(renderFourlibContext(sampleView({ rules: [] }))).not.toContain(RULE_GUARD_NOTE);
  });

  it('条目顺序只由 key 决定：入参被打乱也得到同一文本（可重复）', () => {
    const rules = [
      { key: 'rule-b', value: 'B', status: 'unique' as const, scopes: [] },
      { key: 'rule-a', value: 'A', status: 'unique' as const, scopes: [] },
      { key: 'rule-c', value: 'C', status: 'unique' as const, scopes: [] },
    ];
    const forward = renderFourlibContext(sampleView({ rules }));
    const reversed = renderFourlibContext(sampleView({ rules: [...rules].reverse() }));

    expect(forward).toBe(reversed);
    expect(forward.indexOf('rule-a')).toBeLessThan(forward.indexOf('rule-b'));
    expect(forward.indexOf('rule-b')).toBeLessThan(forward.indexOf('rule-c'));
  });

  it('同 key 重复条目去重（保留 code-unit 序首位，不产生两行）', () => {
    const text = renderFourlibContext(
      sampleView({ memory: [{ key: 'mem-1', value: '值一' }, { key: 'mem-1', value: '值二' }] }),
    );
    expect(text.split('mem-1').length - 1).toBe(1);
  });

  it('跨层冲突的知识条目在行尾标出来源层，不静默覆盖', () => {
    const text = renderFourlibContext(
      sampleView({
        knowledge: [
          { key: 'kb-9', value: '用户版', status: 'conflict', scopes: ['user', 'platform'] },
        ],
      }),
    );
    expect(text).toContain('- kb-9: 用户版（冲突：user / platform）');
  });

  it('空视图 → 空串（不注入空 system 段）；单值超长被截断', () => {
    expect(renderFourlibContext(emptyView())).toBe('');
    // 缺字段（外部 JSON 残缺）按空块处理，不抛
    expect(renderFourlibContext({} as never)).toBe('');

    const long = 'x'.repeat(MAX_VALUE_CHARS + 10);
    const text = renderFourlibContext(sampleView({ memory: [{ key: 'mem-long', value: long }] }));
    expect(text).toContain('…');
    expect(text.length).toBeLessThan(long.length + 200);
  });

  it('同一视图渲染 20 次结果逐字节一致（无随机、无时间戳）', () => {
    const view = sampleView({ conflicts: [{ key: 'kb-1', scopes: ['user', 'platform'] }] });
    const first = renderFourlibContext(view);
    for (let i = 0; i < 20; i += 1) expect(renderFourlibContext(view)).toBe(first);
  });
});
