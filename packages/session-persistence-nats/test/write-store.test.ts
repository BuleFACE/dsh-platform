/**
 * B32-I05 · 写路径测试。
 *
 * 判据（台账 §5）：create 首事件序号 0；append 序号连续递增；flush 是唯一
 * 持久屏障且返回后立即可读到此前全部事件；同一事件标识重复 append 不产生
 * 重复序号（幂等）。传输用内存假实现驱动，不连 JetStream。
 */
import { describe, expect, it } from 'vitest';
import {
  SessionAlreadyExistsError,
  SessionHandleClosedError,
} from '@deepseek-ai/dsh-session-persistence';
import { SESSION_FORMAT_VERSION, type SessionEvent, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session';
import {
  NatsWriteStore,
  type NatsWriteTransport,
  type PublishedMessage,
  type StoredHeaderRecord,
} from '../src/write-store.js';

const sid = 's-i05-001' as SessionId;

function fixtureHeader(): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: sid,
    createdAt: 1_800_000_000_000,
    isSeeded: false,
  };
}

function event(seq: number, type: 'turn/start' | 'step/start' | 'step/end'): SessionEvent {
  return {
    type,
    seq,
    time: 1_800_000_000_000 + seq,
    data: type === 'turn/start' ? { turn: 1 } : { turn: 1, step: 1 },
  } as SessionEvent;
}

/** 内存假传输：事件列表 + header KV；记录发布次数与 Msg-Id 用于幂等断言。 */
class FakeTransport implements NatsWriteTransport {
  readonly headers = new Map<string, StoredHeaderRecord>();
  readonly messages: Array<{ subject: string; msgId: string; body: Record<string, unknown> }> = [];
  publishCount = 0;
  putHeaderCount = 0;

  async publish(subject: string, msgId: string, body: unknown): Promise<PublishedMessage> {
    this.publishCount += 1;
    const duplicate = this.messages.some((item) => item.msgId === msgId);
    this.messages.push({ subject, msgId, body: body as Record<string, unknown> });
    return { streamSeq: this.messages.length, duplicate };
  }

  async readHeader(sessionId: SessionId): Promise<StoredHeaderRecord | null> {
    return this.headers.get(String(sessionId)) ?? null;
  }

  async putHeader(sessionId: SessionId, record: StoredHeaderRecord): Promise<void> {
    this.putHeaderCount += 1;
    this.headers.set(String(sessionId), record);
  }
}

function newStore(): { store: NatsWriteStore; transport: FakeTransport } {
  const transport = new FakeTransport();
  const store = new NatsWriteStore(transport, { subjectPrefix: 'dsh.gate' });
  return { store, transport };
}

describe('B32-I05 写路径', () => {
  it('create 建档：写 header 水位 0、未物化；句柄属性命中 seam 四只读成员', async () => {
    const { store, transport } = newStore();
    const handle = await store.create(fixtureHeader());

    expect(handle.id).toBe(sid);
    expect(handle.access).toBe('write');
    expect(handle.header).toEqual(fixtureHeader());
    expect(Number(handle.inheritedEventCount)).toBe(0);

    const stored = transport.headers.get(String(sid));
    expect(stored).not.toBeUndefined();
    expect(stored?.eventCount).toBe(0);
    expect(stored?.materialized).toBe(false);
    await store.close();
  });

  it('append（过渡态）：只推进日志与 pheader 记账，一条 canonical 事件都不发布', async () => {
    const { store, transport } = newStore();
    const handle = await store.create(fixtureHeader());

    await handle.append([event(0, 'turn/start'), event(1, 'step/start'), event(2, 'step/end')]);
    const read = await handle.read();
    expect(read.events.map((item) => item.seq)).toEqual([0, 1, 2]);

    // BD34 修复点：事件写手仍归桥侧 I07，本后端 append 不得产生任何流消息。
    expect(transport.publishCount).toBe(0);
    expect(transport.messages).toHaveLength(0);
    expect(handle.eventNamespace).toBe('dsh.gate.s-i05-001.event');
    // 记账跟得上：pheader 水位 = 本实例日志长度。
    expect(transport.headers.get(String(sid))?.eventCount).toBe(3);
    await store.close();
  });

  it('flush 持久屏障：返回后 header 水位落全量且物化，立即读可见此前全部事件', async () => {
    const { store, transport } = newStore();
    const handle = await store.create(fixtureHeader());
    await handle.append([event(0, 'turn/start'), event(1, 'step/start'), event(2, 'step/end')]);

    await handle.flush();

    const stored = transport.headers.get(String(sid));
    expect(stored?.eventCount).toBe(3);
    expect(stored?.materialized).toBe(true);
    const read = await handle.read();
    expect(read.events.map((item) => item.seq)).toEqual([0, 1, 2]);
    await store.close();
  });

  it('幂等：同一事件标识重复 append 不产生重复序号、不重复记账也不重复发布', async () => {
    const { store, transport } = newStore();
    const handle = await store.create(fixtureHeader());
    const batch = [event(0, 'turn/start'), event(1, 'step/start'), event(2, 'step/end')];
    await handle.append(batch);
    const writesAfterFirst = transport.putHeaderCount;
    const recordAfterFirst = JSON.stringify(transport.headers.get(String(sid)));

    await handle.append(batch);

    expect(transport.publishCount).toBe(0);
    expect(transport.messages).toHaveLength(0);
    // 重复批次被整体过滤 → 不写 header，记录逐字不变。
    expect(transport.putHeaderCount).toBe(writesAfterFirst);
    expect(JSON.stringify(transport.headers.get(String(sid)))).toBe(recordAfterFirst);
    const read = await handle.read();
    expect(read.events.map((item) => item.seq)).toEqual([0, 1, 2]);
    await store.close();
  });

  it('重复建档抛 SessionAlreadyExistsError', async () => {
    const { store } = newStore();
    await store.create(fixtureHeader());
    await expect(store.create(fixtureHeader())).rejects.toBeInstanceOf(SessionAlreadyExistsError);
    await store.close();
  });

  it('序号缺口批次被 assertContiguous 拒绝，不静默续接', async () => {
    const { store } = newStore();
    const handle = await store.create(fixtureHeader());
    await handle.append([event(0, 'turn/start')]);
    await expect(handle.append([event(2, 'step/end')])).rejects.toThrow();
    await store.close();
  });

  it('句柄关闭后 append / read / flush 均抛 SessionHandleClosedError', async () => {
    const { store } = newStore();
    const handle = await store.create(fixtureHeader());
    await handle.close();

    await expect(handle.append([event(0, 'turn/start')])).rejects.toBeInstanceOf(SessionHandleClosedError);
    await expect(handle.read()).rejects.toBeInstanceOf(SessionHandleClosedError);
    await expect(handle.flush()).rejects.toBeInstanceOf(SessionHandleClosedError);
    await store.close();
  });

  it('服务级 flush：本实例全部活动写句柄一起落屏障', async () => {
    const { store, transport } = newStore();
    const first = await store.create({ ...fixtureHeader(), id: 's-i05-002' as SessionId });
    const second = await store.create({ ...fixtureHeader(), id: 's-i05-003' as SessionId });
    await first.append([event(0, 'turn/start')]);
    await second.append([event(0, 'turn/start')]);

    await store.flush();

    expect(transport.headers.get('s-i05-002')?.materialized).toBe(true);
    expect(transport.headers.get('s-i05-003')?.materialized).toBe(true);
    await store.close();
  });
});
