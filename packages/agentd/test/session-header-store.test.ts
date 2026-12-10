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

async function openStore(kv: HeaderKvLike): Promise<NatsSessionHeaderStore> {
  return NatsSessionHeaderStore.open({ views: { kv: async () => kv } }, 'dsh_session_headers');
}

const encoder = new TextEncoder();

describe('NatsSessionHeaderStore.getLastSequence', () => {
  it('头部存在且序号合法 → 返回序号', async () => {
    const store = await openStore(
      makeKv({ value: encoder.encode(JSON.stringify({ sessionId: 'sid-1', lastSequence: 7 })) }),
    );
    expect(await store.getLastSequence('sid-1')).toBe(7);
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
