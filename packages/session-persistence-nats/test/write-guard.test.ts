/**
 * B32-I08b-2c · 写手守卫测试（BD33 ② / BD34 的回归锁）。
 *
 * 过渡态口径：canonical 事件写手仍归桥侧 I07 `NatsEventStore`，本后端写侧
 * **只记账不发布**。本文件锁死三件事，任何人手一抖把双写加回来都要在这里红：
 * 1. `create` + `append` + `flush` 全过程 `publish()` 调用次数恒为 0，且不存在
 *    任何 `<prefix>.<sid>.event` 主题消息；
 * 2. `pheader.<sid>` 记账幂等：重复 append 同一批不改记录、不增写；
 * 3. header 键命名空间是 `pheader.`（不是桥侧的 `header.`），同桶共存不撞键。
 */
import { describe, expect, it } from 'vitest';
import {
  SessionLogOffset,
  SESSION_FORMAT_VERSION,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
} from '@deepseek-ai/dsh-session';
import {
  NatsWriteStore,
  type NatsWriteTransport,
  type PublishedMessage,
  type StoredHeaderRecord,
} from '../src/write-store.js';
import { persistHeaderKey } from '../src/transport.js';

const sid = 's-guard-001' as SessionId;

function headerOf(id: SessionId): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id, createdAt: 1_800_000_000_000, isSeeded: false };
}

function turnEvent(seq: number): SessionEvent {
  return { type: seq % 2 === 0 ? 'turn/start' : 'step/end', seq, time: 1_800_000_000_000 + seq, data: { turn: 1 } } as SessionEvent;
}

class SpyTransport implements NatsWriteTransport {
  readonly headers = new Map<string, StoredHeaderRecord>();
  readonly published: Array<{ subject: string; msgId: string }> = [];
  putHeaderCount = 0;

  async publish(subject: string, msgId: string, _body: unknown): Promise<PublishedMessage> {
    this.published.push({ subject, msgId });
    return { streamSeq: this.published.length, duplicate: false };
  }

  async readHeader(sessionId: SessionId): Promise<StoredHeaderRecord | null> {
    return this.headers.get(String(sessionId)) ?? null;
  }

  async putHeader(sessionId: SessionId, record: StoredHeaderRecord): Promise<void> {
    this.putHeaderCount += 1;
    this.headers.set(String(sessionId), record);
  }
}

const PREFIX = 'dsh.session';

describe('B32-I08b-2c 写手守卫（只记账不发布）', () => {
  it('create+append+flush 全程 publish 恒为 0，且无任何 dsh.session.<sid>.event 消息', async () => {
    const transport = new SpyTransport();
    const store = new NatsWriteStore(transport, { subjectPrefix: PREFIX });

    const handle = await store.create(headerOf(sid));
    await handle.append([turnEvent(0), turnEvent(1), turnEvent(2)]);
    await handle.flush();
    await handle.close();

    expect(transport.published).toHaveLength(0);
    expect(transport.published.filter((item) => item.subject === `${PREFIX}.${sid}.event`)).toHaveLength(0);
    expect(transport.published.filter((item) => item.subject.startsWith(PREFIX))).toHaveLength(0);
    expect(handle.eventNamespace).toBe(`${PREFIX}.${sid}.event`);
    // 记账仍然发生：水位 3、物化标记随 flush 置真。
    expect(transport.headers.get(String(sid))?.eventCount).toBe(3);
    expect(transport.headers.get(String(sid))?.materialized).toBe(true);
  });

  it('openWrite 续接后 append 仍不发布，记账 = seed + 新批次', async () => {
    const transport = new SpyTransport();
    const store = new NatsWriteStore(transport, { subjectPrefix: PREFIX });
    const seed = [turnEvent(0), turnEvent(1)];

    const handle = await store.openWrite(headerOf(sid), SessionLogOffset(0), seed);
    await handle.append([turnEvent(2), turnEvent(3)]);
    await handle.flush();

    expect(transport.published).toHaveLength(0);
    expect(transport.headers.get(String(sid))?.eventCount).toBe(4);
  });

  it('pheader 记账幂等：重复 append 同一批不增写、记录逐字不变', async () => {
    const transport = new SpyTransport();
    const store = new NatsWriteStore(transport, { subjectPrefix: PREFIX });
    const handle = await store.create(headerOf(sid));
    const batch = [turnEvent(0), turnEvent(1)];

    await handle.append(batch);
    const writes = transport.putHeaderCount;
    const snapshot = JSON.stringify(transport.headers.get(String(sid)));
    await handle.append(batch);
    await handle.flush();

    expect(transport.putHeaderCount).toBeGreaterThanOrEqual(writes);
    expect(JSON.parse(snapshot)).toMatchObject({ eventCount: 2 });
    expect(transport.headers.get(String(sid))?.eventCount).toBe(2);
    // 幂等：第二次重复 append 不写 header（只有 flush 那一次额外写）。
    expect(transport.putHeaderCount).toBe(writes + 1);
    expect(transport.published).toHaveLength(0);
  });

  it('header 键命名空间为 pheader.<sid>，与桥侧 header.<sid> 不撞键', () => {
    expect(persistHeaderKey(sid)).toBe(`pheader.${sid}`);
    expect(persistHeaderKey(sid)).not.toBe(`header.${sid}`);
    expect(persistHeaderKey(sid).startsWith('pheader.')).toBe(true);
  });
});
