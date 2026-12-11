/**
 * B33-I11-r2 · 会话头部 KV 只读适配器单测：读到 / 读不到 / 脏数据 / KV 报错均归一为 null，不估序号。
 */
import { describe, expect, it, vi } from 'vitest';
import { NatsSessionHeaderStore, type HeaderKvLike } from '../src/bridge/session-header-store.js';

function makeKv(entry: { value: Uint8Array } | null, throwOnGet = false): HeaderKvLike {
  return {
    get: vi.fn(async () => {
      if (throwOnGet) throw new Error('KV 不可用');
      return entry;
    }),
  };
}

/** 取假桶 `get` 已收到的键列表，供断言实际读取的 KV 键口径。 */
function kvGetCalls(kv: HeaderKvLike): string[] {
  const fn = kv.get as unknown as { mock: { calls: [string][] } };
  return fn.mock.calls.map(([key]) => key);
}

async function openStore(kv: HeaderKvLike): Promise<NatsSessionHeaderStore> {
  return NatsSessionHeaderStore.open({ views: { kv: async () => kv } }, 'dsh_session_headers');
}

const encoder = new TextEncoder();

describe('NatsSessionHeaderStore.getLastSequence', () => {
  it('header.<sid> 命中且序号合法 → 返回序号，KV 读取键带 header. 前缀', async () => {
    const kv = makeKv({ value: encoder.encode(JSON.stringify({ sessionId: 'sid-1', lastSequence: 7 })) });
    const store = await openStore(kv);
    expect(await store.getLastSequence('sid-1')).toBe(7);
    expect(kvGetCalls(kv)).toEqual(['header.sid-1']);
  });

  it('裸 sessionId 键存在（无 header. 前缀）→ 不误命中，返回 null', async () => {
    // 防回退：旧口径曾直接以 `<sessionId>` 为键；该键即便有值也不得被当作头部记录。
    const bareRecord = encoder.encode(JSON.stringify({ sessionId: 'sid-1', lastSequence: 99 }));
    const kv: HeaderKvLike = {
      get: vi.fn(async (key: string) => (key === 'sid-1' ? { value: bareRecord } : null)),
    };
    const store = await openStore(kv);
    expect(await store.getLastSequence('sid-1')).toBeNull();
    expect(kvGetCalls(kv)).toEqual(['header.sid-1']);
  });

  it('空会话序号 -1 视为合法', async () => {
    const store = await openStore(
      makeKv({ value: encoder.encode(JSON.stringify({ sessionId: 'sid-1', lastSequence: -1 })) }),
    );
    expect(await store.getLastSequence('sid-1')).toBe(-1);
  });

  it('键不存在 → null', async () => {
    const store = await openStore(makeKv(null));
    expect(await store.getLastSequence('sid-1')).toBeNull();
  });

  it('值不合法（非对象 / 序号非安全整数 / sessionId 不符）→ null', async () => {
    const cases = [
      JSON.stringify({ sessionId: 'sid-1', lastSequence: '7' }),
      JSON.stringify({ sessionId: 'sid-1', lastSequence: 1.5 }),
      JSON.stringify({ sessionId: 'other', lastSequence: 7 }),
      'not-json',
    ];
    for (const raw of cases) {
      const store = await openStore(makeKv({ value: encoder.encode(raw) }));
      expect(await store.getLastSequence('sid-1')).toBeNull();
    }
  });

  it('KV 读取报错 → null（不抛到处理器层）', async () => {
    const store = await openStore(makeKv(null, true));
    expect(await store.getLastSequence('sid-1')).toBeNull();
  });
});
