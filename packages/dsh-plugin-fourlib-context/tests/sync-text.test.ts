/**
 * 判据 4：**不许出现 `async` 的 `text`**。
 *
 * 两条独立证据：
 *  1. 运行期：注册的就是普通函数，同步返回 `string`，永不返回 Promise（`AsyncFunction` 的
 *     `Object.prototype.toString` 是 `[object AsyncFunction]`，普通函数是 `[object Function]`）；
 *  2. 代码级：扫本包 `src/**`，`text:` 后面不许跟 `async`。
 *
 * 为什么较真：`resolveContext()` 无 `await`，Promise 会被当字符串静默丢弃（B37-I03a 结论），
 * 于是"注入永远是空串、而且不报错"——这条断言就是防这个静默坑。
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply, CONTEXT_NAME } from '../src/index.js';
import { SnapshotStore } from '../src/snapshot.js';
import { makeHost, makeNext, sampleView, scriptedSource } from './helpers.js';

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

function srcFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...srcFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function registered() {
  const { host, entries } = makeHost();
  const store = new SnapshotStore({ now: () => 0 });
  apply(
    host,
    { viewUrl: 'http://platform.test/v1/fourlib/context', token: 't' },
    { store, source: scriptedSource([{ ok: true, view: sampleView() }]) },
  );
  const entry = entries[0];
  if (entry === undefined) throw new Error('context 条目未注册');
  return entry;
}

describe('text 同步性（运行期证据）', () => {
  it('注册的 text 是普通函数，不是 async 函数', () => {
    const entry = registered();
    expect(entry.name).toBe(CONTEXT_NAME);
    expect(typeof entry.text).toBe('function');
    expect(Object.prototype.toString.call(entry.text)).toBe('[object Function]');
    expect(entry.text.constructor.name).toBe('Function');
  });

  it('text() 同步返回 string：不是 Promise、不是对象、不需要 await', () => {
    const entry = registered();
    const value = entry.text({ agent: { id: 'a' } });

    expect(typeof value).toBe('string');
    expect((value as unknown) instanceof Promise).toBe(false);
    expect(Object.prototype.toString.call(value)).toBe('[object String]');
    // 直接当字符串用（宿主就是这么用的：`/**@type {string}*/ .length`）
    expect(value.length).toBe(0);
  });

  it('组装上下文千奇百怪也不抛，且恒返回 string（快照未写时为空串）', () => {
    const entry = registered();
    const nasty = {
      get agent(): never {
        throw new Error('getter exploded');
      },
    };

    for (const ctx of [undefined, null, '', 0, [], {}, nasty, { agent: { id: 42 } }]) {
      let value = '';
      expect(() => {
        value = entry.text(ctx);
      }).not.toThrow();
      expect(typeof value).toBe('string');
    }
  });

  it('取数 promise 未落地时，组装期照样同步拿到 string（不等待、不阻塞）', async () => {
    const { host, entries, handlers } = makeHost();
    let release: (() => void) | undefined;
    const slow = {
      async load() {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { ok: true as const, view: sampleView() };
      },
    };
    apply(host, { viewUrl: 'http://platform.test/v1/fourlib/context' }, { source: slow });

    const entry = entries[0];
    if (entry === undefined) throw new Error('context 条目未注册');
    const pendingTurn = handlers['agent/pre-step']?.[0]?.({ agent: { id: 'a' }, messages: [], turn: 1, step: 1 }, makeNext());
    // 取数还挂着，组装期已经在读快照了
    expect(entry.text({ agent: { id: 'a' } })).toBe('');
    release?.();
    await pendingTurn;
    expect(entry.text({ agent: { id: 'a' } })).toContain('【平台四库上下文】');
  });
});

describe('text 同步性（代码级证据）', () => {
  it('src/** 里没有任何 `text: async`', () => {
    const offenders: string[] = [];
    for (const file of srcFiles(SRC_DIR)) {
      const code = readFileSync(file, 'utf8');
      // `text:` 之后（允许空白/换行）紧跟 `async`
      if (/text:\s*async\b/.test(code)) offenders.push(file);
      // 另一种写法：先赋 async 函数再短写
      if (/text:\s*\(\s*\)\s*=>\s*new\s+Promise/.test(code)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it('注册处的 text 是读快照的箭头函数（源码形状）', () => {
    const index = readFileSync(join(SRC_DIR, 'index.ts'), 'utf8');
    expect(index).toContain('text: (assembleContext?: unknown) => store.text(sessionKeyOf(assembleContext))');
    expect(index).not.toContain('text: async');
  });
});
