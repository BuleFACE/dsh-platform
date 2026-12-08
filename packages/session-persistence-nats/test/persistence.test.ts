/**
 * B32-I08b-2a · `NatsSessionPersistence` 五方法装配测试（假传输，不连真 NATS）。
 *
 * 覆盖服务级五方法：`create` / `open`(read|write) / `flush` / `stat` / `list`，
 * 以及 dispose 排空顺序（写句柄 → 读句柄 → 传输连接）。
 */
import { describe, expect, it } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import {
  SESSION_FORMAT_VERSION,
  type Session,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
} from '@deepseek-ai/dsh-session';
import {
  NatsCasConflictError,
  type LeasedHeaderRecord,
  type StoredEvent,
} from '../src/read-store.js';
import type {
  PublishedMessage,
  StoredHeaderRecord,
} from '../src/write-store.js';
import { NatsSessionPersistence, type NatsSessionPersistenceConfig } from '../src/persistence.js';

const sid = 'sess-pe-001' as SessionId;
const OTHER = 'sess-pe-002' as SessionId;
const PREFIX = 'dsh.session';
const INSTANCE = 'test-instance';
const TTL = 60_000;

function headerOf(id: SessionId): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id,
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

function stored(seq: number, evt: SessionEvent): StoredEvent {
  return { seq, event: evt };
}

/** 组合读写端口的内存假传输。 */
class FakeTransport {
  readonly headers = new Map<string, LeasedHeaderRecord>();
  readonly events = new Map<string, StoredEvent[]>();
  readonly publishCalls: Array<{ subject: string; msgId: string; body: unknown }> = [];
  closeCalls = 0;

  async publish(subject: string, msgId: string, body: unknown): Promise<PublishedMessage> {
    this.publishCalls.push({ subject, msgId, body });
    const duplicate = this.publishCalls.some((item) => item.msgId === msgId);
    return { streamSeq: this.publishCalls.length, duplicate };
  }

  async readHeader(sessionId: SessionId): Promise<LeasedHeaderRecord | null> {
    return this.headers.get(String(sessionId)) ?? null;
  }

  async putHeader(sessionId: SessionId, record: StoredHeaderRecord): Promise<void> {
    // 记账覆盖写需带回写者租约（B32-I08b-2c）；未带则按无属主落。
    this.headers.set(String(sessionId), {
      ...record,
      owner: record.owner ?? null,
      leaseExpiresAt: record.leaseExpiresAt ?? null,
      revision: 1,
    });
  }

  async listHeaders(): Promise<readonly LeasedHeaderRecord[]> {
    return [...this.headers.values()];
  }

  async readEvents(sessionId: SessionId): Promise<readonly StoredEvent[]> {
    return this.events.get(String(sessionId)) ?? [];
  }

  async putHeaderCas(
    sessionId: SessionId,
    record: LeasedHeaderRecord,
    expectedRevision: number,
  ): Promise<number> {
    const current = this.headers.get(String(sessionId));
    if (current && current.revision !== expectedRevision) {
      throw new NatsCasConflictError(sessionId, expectedRevision);
    }
    const next: LeasedHeaderRecord = { ...record, revision: expectedRevision + 1 };
    this.headers.set(String(sessionId), next);
    return next.revision;
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
  }
}

function seedSession(
  transport: FakeTransport,
  id: SessionId,
  events: readonly SessionEvent[],
  lease?: { owner: string | null },
): void {
  const storedEvents = events.map((evt, index) => stored(index, evt));
  transport.events.set(String(id), storedEvents);
  transport.headers.set(String(id), {
    header: headerOf(id),
    inheritedEventCount: 0,
    eventCount: events.length,
    materialized: true,
    owner: lease?.owner ?? null,
    leaseExpiresAt: null,
    revision: 1,
  });
}

function newService(transport: FakeTransport): NatsSessionPersistence {
  const config: NatsSessionPersistenceConfig = {
    subjectPrefix: PREFIX,
    instanceId: INSTANCE,
    leaseTtlMs: TTL,
  };
  return new NatsSessionPersistence(new Context(), transport, config);
}

describe('B32-I08b-2a NatsSessionPersistence 五方法', () => {
  it('create：建档取写属主，append 后 flush 落水位并物化', async () => {
    const transport = new FakeTransport();
    const svc = newService(transport);

    const handle = await svc.create(headerOf(sid));
    expect(handle.access).toBe('write');
    expect(handle.id).toBe(sid);

    await handle.append([event(0, 'turn/start')]);
    await handle.flush();

    const stored = transport.headers.get(String(sid));
    expect(stored?.eventCount).toBe(1);
    expect(stored?.materialized).toBe(true);
    await svc.dispose();
  });

  it('open(read)：读句柄观察已存事件，不取写属主', async () => {
    const transport = new FakeTransport();
    seedSession(transport, sid, [event(0, 'turn/start'), event(1, 'step/start')]);
    const svc = newService(transport);

    const handle = await svc.open(sid, 'read');
    expect(handle.access).toBe('read');
    const read = await handle.read();
    expect(read.events.map((item) => item.seq)).toEqual([0, 1]);
    await handle.close();
    await svc.dispose();
  });

  it('open(write)：认领单写属主，以已校验事件为种子续接，append 从水位连续递增', async () => {
    const transport = new FakeTransport();
    seedSession(transport, sid, [event(0, 'turn/start'), event(1, 'step/start')]);
    const svc = newService(transport);

    const handle = await svc.open(sid, 'write');
    expect(handle.access).toBe('write');

    const seeded = await handle.read();
    expect(seeded.events.map((item) => item.seq)).toEqual([0, 1]);

    await handle.append([event(2, 'step/end')]);
    const after = await handle.read();
    expect(after.events.map((item) => item.seq)).toEqual([0, 1, 2]);

    const stored = transport.headers.get(String(sid));
    expect(stored?.owner).toBe(INSTANCE);
    await handle.close();
    await svc.dispose();
  });

  it('flush：服务级屏障一次性落全部活动写句柄', async () => {
    const transport = new FakeTransport();
    const svc = newService(transport);

    const first = await svc.create(headerOf(sid));
    const second = await svc.create(headerOf(OTHER));
    await first.append([event(0, 'turn/start')]);
    await second.append([event(0, 'turn/start')]);

    await svc.flush();

    expect(transport.headers.get(String(sid))?.materialized).toBe(true);
    expect(transport.headers.get(String(OTHER))?.materialized).toBe(true);
    await svc.dispose();
  });

  it('stat：存在返回快照（header/eventCount），不存在返回 undefined', async () => {
    const transport = new FakeTransport();
    seedSession(transport, sid, [event(0, 'turn/start'), event(1, 'step/start')]);
    const svc = newService(transport);

    const snapshot = await svc.stat(sid);
    expect(snapshot?.header.id).toBe(sid);
    expect(snapshot?.eventCount).toBe(2);
    expect(await svc.stat('sess-pe-missing' as SessionId)).toBeUndefined();
    await svc.dispose();
  });

  it('list：列出全部已存会话快照', async () => {
    const transport = new FakeTransport();
    seedSession(transport, sid, [event(0, 'turn/start')]);
    seedSession(transport, OTHER, [event(0, 'step/start'), event(1, 'step/end')]);
    const svc = newService(transport);

    const snapshots = await svc.list();
    expect(snapshots).toHaveLength(2);
    expect(snapshots.map((item) => item.header.id).sort()).toEqual([String(sid), String(OTHER)]);
    await svc.dispose();
  });

  it('dispose：排空写/读句柄后 drain 传输连接，幂等不重复关闭', async () => {
    const transport = new FakeTransport();
    const svc = newService(transport);
    const handle = await svc.create(headerOf(sid));
    await handle.append([event(0, 'turn/start')]);

    await svc.dispose();
    expect(transport.closeCalls).toBe(1);

    await svc.dispose();
    expect(transport.closeCalls).toBe(1);
  });

  it('live routing（B32-I08b-2c）：session/event 只记账、session/flush 落物化，全程不发布 canonical 事件', async () => {
    const transport = new FakeTransport();
    const ctx = new Context();
    const svc = new NatsSessionPersistence(ctx, transport, {
      subjectPrefix: PREFIX,
      instanceId: INSTANCE,
      leaseTtlMs: TTL,
    });
    await svc.create(headerOf(sid));

    const live = { id: sid } as unknown as Session;
    await ctx.emit('session/event', live, event(0, 'turn/start'));
    await ctx.emit('session/event', live, event(1, 'step/start'));
    // cordis 的 emit 是同步派发，不 await 监听器返回的 promise；这里用服务级 flush
    // 当屏障（内部先排空 chains 再落物化），保证断言看到的是终态。
    await svc.flush();

    // 写手仍归桥侧 I07：本后端一条流消息都不许发（BD34 回归锁）。
    expect(transport.publishCalls).toHaveLength(0);
    // 记账到位：水位 = 收到的事件数，flush 后物化。
    expect(transport.headers.get(String(sid))?.eventCount).toBe(2);
    expect(transport.headers.get(String(sid))?.materialized).toBe(true);
    await svc.dispose();
  });
});
