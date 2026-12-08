/**
 * B32-I08b-2a · transport 适配层测试（假 connector，不连真 NATS）。
 *
 * 判据：
 * - 发布 Msg-Id 按 `<sid>:<eventId>` 透传，主题 `<prefix>.<sid>.event`；
 * - 读按主题过滤后以 stream seq 升序映射为 0 起连续偏移；
 * - 保留条数 / 首条业务 seq 与 KV header 不符 → `SESSION_EVENTS_TRIMMED`；
 * - `close()` 必须 drain 连接（关闭 connector）。
 */
import { describe, expect, it } from 'vitest';
import {
  SESSION_FORMAT_VERSION,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
} from '@deepseek-ai/dsh-session';
import {
  NatsCasConflictError,
  type LeasedHeaderRecord,
} from '../src/read-store.js';
import type {
  PublishedMessage,
  StoredHeaderRecord,
} from '../src/write-store.js';
import { composeMsgId, SESSION_EVENTS_TRIMMED } from '../src/types.js';
import {
  NatsEventsTrimmedError,
  NatsTransport,
  type NatsConnector,
  type RawStreamMessage,
} from '../src/transport.js';

const sid = 'sess-tr-001' as SessionId;
const PREFIX = 'dsh.session';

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

function envelope(sessionId: SessionId, evt: SessionEvent): Record<string, unknown> {
  return { sessionId: String(sessionId), seq: evt.seq, event: evt };
}

/** 内存假 connector：消息流 + header KV；记录发布与关闭次数。 */
class FakeConnector implements NatsConnector {
  readonly messages: RawStreamMessage[] = [];
  readonly headers = new Map<string, LeasedHeaderRecord>();
  readonly publishCalls: Array<{ subject: string; msgId: string; body: unknown }> = [];
  closeCalls = 0;
  closed = false;

  async publish(subject: string, msgId: string, body: unknown): Promise<PublishedMessage> {
    this.publishCalls.push({ subject, msgId, body });
    const duplicate = this.publishCalls.some((item) => item.msgId === msgId);
    this.messages.push({ subject, msgId, streamSeq: this.messages.length + 1, body });
    return { streamSeq: this.messages.length, duplicate };
  }

  async readStream(subject: string): Promise<readonly RawStreamMessage[]> {
    return this.messages.filter((item) => item.subject === subject);
  }

  async readHeader(sessionId: SessionId): Promise<LeasedHeaderRecord | null> {
    return this.headers.get(String(sessionId)) ?? null;
  }

  async putHeader(sessionId: SessionId, record: StoredHeaderRecord): Promise<void> {
    const leased: LeasedHeaderRecord = {
      ...record,
      owner: null,
      leaseExpiresAt: null,
      revision: 1,
    };
    this.headers.set(String(sessionId), leased);
  }

  async listHeaders(): Promise<readonly LeasedHeaderRecord[]> {
    return [...this.headers.values()];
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
    this.closed = true;
  }
}

function seedHeader(
  connector: FakeConnector,
  id: SessionId,
  eventCount: number,
  inheritedEventCount = 0,
): void {
  connector.headers.set(String(id), {
    header: headerOf(id),
    inheritedEventCount,
    eventCount,
    materialized: true,
    owner: null,
    leaseExpiresAt: null,
    revision: 1,
  });
}

function message(
  streamSeq: number,
  sessionId: SessionId,
  evt: SessionEvent,
  subjectPrefix: string = PREFIX,
): RawStreamMessage {
  return {
    subject: `${subjectPrefix}.${String(sessionId)}.event`,
    msgId: composeMsgId(sessionId, `seq:${evt.seq}`),
    streamSeq,
    body: envelope(sessionId, evt),
  };
}

describe('B32-I08b-2a transport 适配层（假 connector）', () => {
  it('发布：Msg-Id 按 <sid>:<eventId> 透传，主题为 <prefix>.<sid>.event', async () => {
    const connector = new FakeConnector();
    const transport = new NatsTransport(connector, { subjectPrefix: PREFIX });

    const msgId = composeMsgId(sid, 'evt-9');
    await transport.publish(`${PREFIX}.${String(sid)}.event`, msgId, envelope(sid, event(0, 'turn/start')));

    expect(connector.publishCalls).toHaveLength(1);
    expect(connector.publishCalls[0]?.subject).toBe('dsh.session.sess-tr-001.event');
    expect(connector.publishCalls[0]?.msgId).toBe('sess-tr-001:evt-9');
  });

  it('读：按主题过滤，stream seq 升序后映射为 0 起连续偏移（乱序入参也按 seq 排序）', async () => {
    const connector = new FakeConnector();
    seedHeader(connector, sid, 3);
    // 故意以乱序插入原始消息，streamSeq 非连续；含一条其它会话噪声消息。
    connector.messages.push(
      message(105, sid, event(1, 'step/start')),
      message(108, sid, event(2, 'step/end')),
      message(100, sid, event(0, 'turn/start')),
      message(200, 'sess-tr-other' as SessionId, event(0, 'turn/start'), PREFIX),
    );
    const transport = new NatsTransport(connector, { subjectPrefix: PREFIX });

    const events = await transport.readEvents(sid);
    expect(events.map((item) => item.seq)).toEqual([0, 1, 2]);
    expect(events.map((item) => item.event.seq)).toEqual([0, 1, 2]);
  });

  it('TRIMMED：保留条数少于 header eventCount → 抛 NatsEventsTrimmedError，码 SESSION_EVENTS_TRIMMED', async () => {
    const connector = new FakeConnector();
    seedHeader(connector, sid, 3);
    connector.messages.push(
      message(100, sid, event(0, 'turn/start')),
      message(105, sid, event(1, 'step/start')),
    );
    const transport = new NatsTransport(connector, { subjectPrefix: PREFIX });

    await expect(transport.readEvents(sid)).rejects.toBeInstanceOf(NatsEventsTrimmedError);
    try {
      await transport.readEvents(sid);
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(NatsEventsTrimmedError);
      expect((error as NatsEventsTrimmedError).code).toBe(SESSION_EVENTS_TRIMMED);
    }
  });

  it('TRIMMED：首条业务 seq 与继承前缀不符（前缀被裁）→ 抛 SESSION_EVENTS_TRIMMED', async () => {
    const connector = new FakeConnector();
    // 登记继承前缀 1，但流内首条业务 seq 从 0 开始（前缀事件已被裁掉）。
    seedHeader(connector, sid, 2, 1);
    connector.messages.push(
      message(100, sid, event(0, 'turn/start')),
      message(105, sid, event(1, 'step/start')),
    );
    const transport = new NatsTransport(connector, { subjectPrefix: PREFIX });

    await expect(transport.readEvents(sid)).rejects.toMatchObject({
      code: SESSION_EVENTS_TRIMMED,
    });
  });

  it('listHeaders：同桶里桥 event store 的外来记录（无 header）被过滤，只吐本后端 header', async () => {
    const connector = new FakeConnector();
    seedHeader(connector, sid, 2);
    // 桥自研 event store 的 msgId 去重键与本后端共用 header 桶（BD32），形状不是 header 记录。
    connector.headers.set(
      `event.${String(sid)}.ZXZ0XzE`,
      { eventId: 'evt-1', sessionId: String(sid) } as unknown as LeasedHeaderRecord,
    );
    const transport = new NatsTransport(connector, { subjectPrefix: PREFIX });

    const records = await transport.listHeaders();

    expect(records).toHaveLength(1);
    expect(records[0]?.header.id).toBe(String(sid));
  });

  it('close：drain 连接，connector 关闭恰好一次', async () => {
    const connector = new FakeConnector();
    const transport = new NatsTransport(connector, { subjectPrefix: PREFIX });

    await transport.close();

    expect(connector.closeCalls).toBe(1);
    expect(connector.closed).toBe(true);
  });
});
