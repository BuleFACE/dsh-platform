/**
 * 判据 2：**每轮求值语义成立**。
 *
 * `text` 是同步闭包读快照，`agent/pre-step` 每轮覆盖快照 —— 这里给出"两轮之间快照必然更新"的用例：
 * 两轮喂不同视图（同一会话、不同 turn），第二次组装必须拿到第二轮的数据，而不是启动时那份。
 */
import { describe, expect, it } from 'vitest';
import { apply, CONTEXT_NAME, DEFAULT_ORDER, type FourlibApplyDeps } from '../src/index.js';
import { FALLBACK_KEY, SnapshotStore } from '../src/snapshot.js';
import { makeHost, makeNext, sampleView, scriptedSource, capturingLogger } from './helpers.js';

const AGENT = { id: 'agent-1' };

function setup(deps: FourlibApplyDeps = {}) {
  const { host, entries, handlers } = makeHost();
  const store = new SnapshotStore({ now: () => 0 });
  const logger = capturingLogger();
  apply(host, { viewUrl: 'http://platform.test/v1/fourlib/context', token: 't' }, { store, logger, ...deps });
  const handler = handlers['agent/pre-step']?.[0];
  if (handler === undefined) throw new Error('pre-step 未注册');
  return { entries, store, logger, handler };
}

describe('每轮求值：pre-step 覆盖快照，text 同步读当前轮', () => {
  it('注册期只注册一次；text 是函数，轮内多次调用返回同一字符串', () => {
    const { entries } = setup();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.name).toBe(CONTEXT_NAME);
    expect(entries[0]?.order).toBe(DEFAULT_ORDER);
    expect(typeof entries[0]?.text).toBe('function');
  });

  it('第 1 轮视图 → 注入第 1 轮内容；第 2 轮视图变化 → 同一闭包注入第 2 轮内容', async () => {
    const first = sampleView({
      rules: [{ key: 'rule-1', value: '第一轮的规则', status: 'unique', scopes: ['platform'] }],
    });
    const second = sampleView({
      memory: [{ key: 'mem-2', value: '第二轮才出现的记忆' }],
      rules: [{ key: 'rule-2', value: '第二轮的规则', status: 'unique', scopes: ['platform'] }],
    });
    const source = scriptedSource([
      { ok: true, view: first },
      { ok: true, view: second },
    ]);
    const { entries, store, handler } = setup({ source });

    const textOf = (): string => (entries[0] as { text: (ctx?: unknown) => string }).text(AGENT);
    // 首轮之前：从未取数 ⇒ 注入空串（不是 Promise，也不抛）
    expect(textOf()).toBe('');

    // 第 1 轮
    await handler({ agent: AGENT, messages: [], turn: 1, step: 1 }, makeNext());
    expect(source.calls).toBe(1);
    expect(store.writes).toBe(1);
    const round1 = textOf();
    expect(round1).toContain('第一轮的规则');
    expect(round1).not.toContain('第二轮才出现的记忆');

    // 第 2 轮（同会话、数据变了）
    await handler({ agent: AGENT, messages: [], turn: 2, step: 1 }, makeNext());
    expect(source.calls).toBe(2);
    expect(store.writes).toBe(2);
    const round2 = textOf();
    expect(round2).toContain('第二轮才出现的记忆');
    expect(round2).toContain('第二轮的规则');
    // 第一轮独有的规则已被整体替换掉（不是增量拼接）
    expect(round2).not.toContain('第一轮的规则');
    expect(round2).not.toBe(round1);
  });

  it('同一轮内重复组装读到同一份快照（快照写入是整份替换，非逐次抖动）', async () => {
    const source = scriptedSource([{ ok: true, view: sampleView() }]);
    const { entries, handler } = setup({ source });
    await handler({ agent: AGENT, messages: [], turn: 1, step: 1 }, makeNext());

    const text = entries[0] as { text: (ctx?: unknown) => string };
    const snapshot = text.text(AGENT);
    expect(text.text(AGENT)).toBe(snapshot);
    expect(text.text(AGENT)).toBe(snapshot);
  });

  it('本轮成功但视图为空 ⇒ 覆盖成空串（上一轮内容不粘到本轮）', async () => {
    const source = scriptedSource([
      { ok: true, view: sampleView() },
      { ok: true, view: { memory: [], knowledge: [], rules: [], params: [], conflicts: [] } },
    ]);
    const { entries, store, handler } = setup({ source });
    const text = entries[0] as { text: (ctx?: unknown) => string };

    await handler({ agent: AGENT, messages: [], turn: 1, step: 1 }, makeNext());
    expect(text.text(AGENT)).toContain('【平台四库上下文】');

    await handler({ agent: AGENT, messages: [], turn: 2, step: 1 }, makeNext());
    expect(text.text(AGENT)).toBe('');
    expect(store.writes).toBe(2);
  });

  it('多会话隔离：不同 agent.id 各自一份快照；推不出标识时回退最近一份', async () => {
    const source = scriptedSource([
      { ok: true, view: sampleView({ memory: [{ key: 'm-a', value: 'A 会话的记忆' }] }) },
      { ok: true, view: sampleView({ memory: [{ key: 'm-b', value: 'B 会话的记忆' }] }) },
    ]);
    const { entries, handler } = setup({ source });
    const text = entries[0] as { text: (ctx?: unknown) => string };

    await handler({ agent: { id: 'A' }, messages: [], turn: 1, step: 1 }, makeNext());
    await handler({ agent: { id: 'B' }, messages: [], turn: 1, step: 1 }, makeNext());

    expect(text.text({ agent: { id: 'A' } })).toContain('A 会话的记忆');
    expect(text.text({ agent: { id: 'A' } })).not.toContain('B 会话的记忆');
    expect(text.text({ agent: { id: 'B' } })).toContain('B 会话的记忆');
    // 组装上下文里拿不到标识（SDK 形态变体）⇒ 用最近一次写入的兜底份
    expect(text.text({})).toContain('B 会话的记忆');
    expect(text.text()).toContain('B 会话的记忆');
  });

  it('并发 turn 不串味：两个会话的 pre-step 交错落地，各自读回自己的内容', async () => {
    // 每次 load 让出一次微任务，制造"两个会话的取数交错完成"的顺序
    let call = 0;
    const source = {
      async load() {
        call += 1;
        const mine = call;
        await Promise.resolve();
        return {
          ok: true as const,
          view: sampleView({ memory: [{ key: `m-${mine}`, value: `会话${mine}的记忆` }] }),
        };
      },
    };
    const { entries, handler } = setup({ source });
    const text = entries[0] as { text: (ctx?: unknown) => string };

    const next = makeNext();
    await Promise.all([
      handler({ agent: { id: 'A' }, messages: [], turn: 1, step: 1 }, next),
      handler({ agent: { id: 'B' }, messages: [], turn: 1, step: 1 }, next),
    ]);

    // 两次 load 的返回顺序是确定的（A 先开始、B 后开始，微任务按序放行）
    expect(text.text({ agent: { id: 'A' } })).toContain('会话1的记忆');
    expect(text.text({ agent: { id: 'B' } })).toContain('会话2的记忆');
    expect(text.text({ agent: { id: 'A' } })).not.toContain('会话2的记忆');
  });

  it('无会话标识时写入兜底键，且仍能读到内容', async () => {
    const { entries, store, handler } = setup({
      source: scriptedSource([{ ok: true, view: sampleView() }]),
    });
    await handler({ messages: [], turn: 1, step: 1 }, makeNext());
    expect(store.entry(FALLBACK_KEY)?.text).toContain('【平台四库上下文】');
    expect((entries[0] as { text: (ctx?: unknown) => string }).text()).toContain('【平台四库上下文】');
  });
});
