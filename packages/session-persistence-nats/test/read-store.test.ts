/**
 * B32-I06 · 读路径与恢复测试。
 *
 * 判据（台账 §5）：open/read/stat/list 通过；租约过期后另一实例可接管
 * （KV CAS 成功，旧写者被拒）；序号缺口进损坏分支，返回固定错误码
 * `SESSION_EVENTS_GAP`，不静默跳过。传输用内存假实现，不连 JetStream。
 */
import { describe, expect, it } from 'vitest';
import {
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionHandleClosedError,
  SessionOwnershipLostError,
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
  SessionReadOnlyError,
} from '@deepseek-ai/dsh-session-persistence';
import { SESSION_FORMAT_VERSION, type SessionEvent, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session';
import {
  NatsCasConflictError,
  NatsReadStore,
  SESSION_EVENTS_GAP,
  type LeasedHeaderRecord,
  type NatsReadTransport,
  type StoredEvent,
} from '../src/read-store.js';

const sid = 'sess-i06-001' as SessionId;
const TTL = 60_000;
const NOW = 1_000_000;

function headerOf(id: SessionId): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: 1_800_000_000_000,
    isSeeded: false,
  };
}

function stored(seq: number, type: 'turn/start' | 'step/start' | 'step/end' | 'unknown/type'): StoredEvent {
  const event: SessionEvent = {
    type,
    seq,
    time: 1_800_000_000_000 + seq,
    data: type === 'turn/start' ? { turn: 1 } : { turn: 1, step: 1 },
  } as SessionEvent;
  return { seq, event };
}

class FakeReadTransport implements NatsReadTransport {
  readonly headers = new Map<string, LeasedHeaderRecord>();
  readonly events = new Map<string, StoredEvent[]>();

  async readHeader(sessionId: SessionId): Promise<LeasedHeaderRecord | null> {
    return this.headers.get(String(sessionId)) ?? null;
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
}

function seed(
  transport: FakeReadTransport,
  id: SessionId,
  events: StoredEvent[],
  lease?: { owner: string | null; leaseExpiresAt: number | null; revision: number },
): void {
  transport.headers.set(String(id), {
    header: headerOf(id),
    inheritedEventCount: 0,
    eventCount: events.length,
    materialized: true,
    owner: lease?.owner ?? null,
    leaseExpiresAt: lease?.leaseExpiresAt ?? null,
    revision: lease?.revision ?? 1,
  });
  transport.events.set(String(id), events);
}

function newStore(transport: FakeReadTransport, instanceId: string): NatsReadStore {
  return new NatsReadStore(transport, { instanceId, leaseTtlMs: TTL });
}

describe('B32-I06 读路径与恢复', () => {
  it('openRead 读回全部连续事件；read 按 offset/length 切片', async () => {
    const transport = new FakeReadTransport();
    seed(transport, sid, [stored(0, 'turn/start'), stored(1, 'step/start'), stored(2, 'step/end')]);
    const store = newStore(transport, 'A');

    const handle = await store.openRead(sid);
    expect(handle.access).toBe('read');
    expect(handle.id).toBe(sid);
    expect(Number(handle.inheritedEventCount)).toBe(0);

    const all = await handle.read();
    expect(all.events.map((e) => e.seq)).toEqual([0, 1, 2]);

    const slice = await handle.read(1, 1);
    expect(slice.events.map((e) => e.seq)).toEqual([1]);
    await store.close();
  });

  it('openRead 不存在的会话抛 SessionPersistenceNotFoundError', async () => {
    const store = newStore(new FakeReadTransport(), 'A');
    await expect(store.openRead('nope' as SessionId)).rejects.toBeInstanceOf(
      SessionPersistenceNotFoundError,
    );
  });

  it('stat：存在返回快照（header/revision/eventCount），不存在返回 undefined', async () => {
    const transport = new FakeReadTransport();
    seed(transport, sid, [stored(0, 'turn/start')]);
    const store = newStore(transport, 'A');

    const snapshot = await store.stat(sid);
    expect(snapshot?.header.id).toBe(sid);
    expect(snapshot?.eventCount).toBe(1);
    expect(String(snapshot?.revision)).toContain(String(sid));
    expect(await store.stat('missing' as SessionId)).toBeUndefined();
    await store.close();
  });

  it('list：列出全部已存会话快照', async () => {
    const transport = new FakeReadTransport();
    seed(transport, sid, [stored(0, 'turn/start')]);
    seed(transport, 'sess-i06-002' as SessionId, [stored(0, 'step/start'), stored(1, 'step/end')]);
    const store = newStore(transport, 'A');

    const snapshots = await store.list();
    expect(snapshots).toHaveLength(2);
    expect(snapshots.map((s) => s.header.id).sort()).toEqual([String(sid), 'sess-i06-002']);
    await store.close();
  });

  it('读句柄 append/flush 抛 SessionReadOnlyError；关闭后操作抛 SessionHandleClosedError', async () => {
    const transport = new FakeReadTransport();
    seed(transport, sid, [stored(0, 'turn/start')]);
    const store = newStore(transport, 'A');
    const handle = await store.openRead(sid);

    await expect(handle.append([stored(1, 'step/start').event])).rejects.toBeInstanceOf(
      SessionReadOnlyError,
    );
    await expect(handle.flush()).rejects.toBeInstanceOf(SessionReadOnlyError);

    await handle.close();
    await expect(handle.read()).rejects.toBeInstanceOf(SessionHandleClosedError);
    await store.close();
  });

  it('租约接管：active owner 未过期时第二实例被拒；过期后 CAS 成功接管，旧凭据失权', async () => {
    const transport = new FakeReadTransport();
    seed(transport, sid, [stored(0, 'turn/start')]);
    const storeA = newStore(transport, 'A');
    const storeB = newStore(transport, 'B');

    const ownershipA = await storeA.claimLease(sid, NOW);
    expect(ownershipA.owner).toBe('A');
    expect(ownershipA.leaseExpiresAt).toBe(NOW + TTL);

    // 未过期：第二实例认领被拒（KV 归属已被 A 持有）。
    await expect(storeB.claimLease(sid, NOW)).rejects.toBeInstanceOf(SessionAlreadyOwnedError);

    // 租约过期后：B CAS 成功接管。
    const ownershipB = await storeB.claimLease(sid, NOW + TTL + 1);
    expect(ownershipB.owner).toBe('B');
    expect(ownershipB.revision).toBe(3);

    // 旧实例凭据已失权。
    expect(() => storeA.assertActiveOwner(ownershipA, NOW + TTL + 1)).toThrow(
      SessionOwnershipLostError,
    );
    storeB.assertActiveOwner(ownershipB, NOW + TTL + 1);
    await storeA.close();
    await storeB.close();
  });

  it('序号缺口进损坏分支：抛 SessionPersistenceCorruptionError，错误码 SESSION_EVENTS_GAP，不静默跳过', async () => {
    const transport = new FakeReadTransport();
    seed(transport, sid, [stored(0, 'turn/start'), stored(2, 'step/end')]);
    const store = newStore(transport, 'A');

    await expect(store.openRead(sid)).rejects.toBeInstanceOf(SessionPersistenceCorruptionError);
    try {
      await store.openRead(sid);
    } catch (error) {
      expect(error).toBeInstanceOf(SessionPersistenceCorruptionError);
      expect((error as Error).message).toContain(SESSION_EVENTS_GAP);
    }
    await store.close();
  });

  it('未知必需事件类型被 validateStoredEvents 拒绝（SessionFormatUnsupportedError）', async () => {
    const transport = new FakeReadTransport();
    seed(transport, sid, [stored(0, 'unknown/type')]);
    const store = newStore(transport, 'A');

    await expect(store.openRead(sid)).rejects.toBeInstanceOf(SessionFormatUnsupportedError);
    await store.close();
  });
});
