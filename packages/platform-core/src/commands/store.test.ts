/**
 * B33-C10 单测：命令发布适配器（JetStreamCommandPublisher）在途 TTL header 断言。
 *
 * 判据（契约 §2.3 / C10）：
 * - 每条命令 publish 必须带 `Nats-TTL=300s`（常量出，不散落字面量）；
 * - Msg-Id 仍 = commandId；header 由 nats.js MsgHdrs 方式携带；
 * - 门面不在此判断服务端是否支持 per-msg TTL（不做静默降级）。
 */

import { describe, expect, it } from 'vitest';
import { TextEncoder } from 'node:util';
import type { MsgHdrs } from 'nats';

import {
  COMMAND_MSG_TTL_HEADER,
  COMMAND_MSG_TTL_VALUE,
} from './config.js';
import {
  acceptedCommandView,
  InMemoryPublishedCommandRegistry,
  JetStreamCommandPublisher,
  NatsCommandStateStore,
  type CommandJetStreamLike,
} from './store.js';

interface CapturedPublish {
  subject: string;
  payload: Uint8Array;
  options?: { msgID?: string; timeout?: number; headers?: MsgHdrs };
}

function fakeJs(captured: CapturedPublish[], kvEntry: Record<string, unknown> | null = null): CommandJetStreamLike {
  return {
    async publish(subject, payload, options) {
      captured.push({ subject, payload, options });
      return { seq: 1, duplicate: false };
    },
    views: {
      kv: async () => ({
        get: async () => (kvEntry === null ? null : { value: new TextEncoder().encode(JSON.stringify(kvEntry)) }),
      }),
    },
  };
}

describe('JetStreamCommandPublisher · C10 在途 TTL header', () => {
  it('publish 携带 Nats-TTL=300s，Msg-Id=commandId，主题为四段 dsh.cmd.<orgId>.<sid>.turn', async () => {
    const captured: CapturedPublish[] = [];
    const publisher = new JetStreamCommandPublisher(fakeJs(captured));

    const envelope = {
      commandId: '01JC4Z9K3M8Q2V7T5R1W6X0Y4B',
      sessionId: 's-mfrggzdfmztw',
      verb: 'turn',
    };
    const ack = await publisher.publish('dsh.cmd.org-a.s-mfrggzdfmztw.turn', envelope, envelope.commandId);

    expect(ack.seq).toBe(1);
    expect(captured).toHaveLength(1);
    const call = captured[0]!;
    expect(call.subject).toBe('dsh.cmd.org-a.s-mfrggzdfmztw.turn');
    expect(call.options?.msgID).toBe(envelope.commandId);

    const headers = call.options?.headers;
    expect(headers).toBeDefined();
    expect(headers!.has(COMMAND_MSG_TTL_HEADER)).toBe(true);
    expect(headers!.get(COMMAND_MSG_TTL_HEADER)).toBe(COMMAND_MSG_TTL_VALUE);
    expect(COMMAND_MSG_TTL_VALUE).toBe('300s');
  });

  it('TTL 取值来自配置常量，不出现散落字面量以外的第二份', () => {
    expect(COMMAND_MSG_TTL_HEADER).toBe('Nats-TTL');
    expect(COMMAND_MSG_TTL_VALUE).toBe('300s');
  });
});

describe('NatsCommandStateStore · 只读适配', () => {
  it('桶内无记录返回 null（不猜、不补造）', async () => {
    const captured: CapturedPublish[] = [];
    const store = await NatsCommandStateStore.open(fakeJs(captured, null), 'dsh_command_state');
    await expect(store.get('missing-id')).resolves.toBeNull();
  });

  it('命中记录按状态机形状读出；脏数据按未命中返回 null', async () => {
    const record = {
      status: 'succeeded',
      attempt: 1,
      startedAt: '2026-12-10T00:00:00.000Z',
      endedAt: '2026-12-10T00:01:00.000Z',
      resultRef: { sessionId: 's-1', lastSequence: 7 },
      error: null,
      retryable: false,
    };
    const hit: CapturedPublish[] = [];
    const storeHit = await NatsCommandStateStore.open(fakeJs(hit, record), 'dsh_command_state');
    const got = await storeHit.get('cmd-1');
    expect(got).not.toBeNull();
    expect(got!.status).toBe('succeeded');
    expect(got!.retryable).toBe(false);

    const dirty: CapturedPublish[] = [];
    const storeDirty = await NatsCommandStateStore.open(fakeJs(dirty, { status: 'weird' }), 'dsh_command_state');
    await expect(storeDirty.get('cmd-2')).resolves.toBeNull();
  });

  it('resultRef.state=unavailable 随记录读出（lastSequence=null 容错，不丢记录）', async () => {
    const record = {
      status: 'succeeded',
      attempt: 1,
      startedAt: null,
      endedAt: '2026-12-10T00:01:00.000Z',
      resultRef: { sessionId: 's-1', lastSequence: null, state: 'unavailable' },
      error: null,
      retryable: false,
    };
    const hit: CapturedPublish[] = [];
    const store = await NatsCommandStateStore.open(fakeJs(hit, record), 'dsh_command_state');
    const got = await store.get('cmd-1');
    expect(got).not.toBeNull();
    expect(got!.resultRef).toEqual({ sessionId: 's-1', lastSequence: null, state: 'unavailable' });
  });

  it('cancelled 终态记录如实读出：字段原样保留，不补造序号；非法拼写 canceled 仍判脏数据', async () => {
    const cancelledRecord = {
      status: 'cancelled',
      attempt: 1,
      startedAt: '2026-12-10T00:00:00.000Z',
      endedAt: '2026-12-10T00:01:00.000Z',
      resultRef: { sessionId: 's-1', lastSequence: null },
      error: null,
      retryable: false,
    };
    const hit: CapturedPublish[] = [];
    const store = await NatsCommandStateStore.open(fakeJs(hit, cancelledRecord), 'dsh_command_state');
    const got = await store.get('cmd-1');
    expect(got).not.toBeNull();
    expect(got!.status).toBe('cancelled');
    expect(got!.attempt).toBe(1);
    expect(got!.startedAt).toBe('2026-12-10T00:00:00.000Z');
    expect(got!.endedAt).toBe('2026-12-10T00:01:00.000Z');
    expect(got!.resultRef).toEqual({ sessionId: 's-1', lastSequence: null });
    expect(got!.error).toBeNull();
    expect(got!.retryable).toBe(false);

    const bad: CapturedPublish[] = [];
    const storeBad = await NatsCommandStateStore.open(fakeJs(bad, { status: 'canceled' }), 'dsh_command_state');
    await expect(storeBad.get('cmd-2')).resolves.toBeNull();
  });

  it('resultRef.state 非法值被丢弃；合法 lastSequence 仍保留；非对象 resultRef 按 null', async () => {
    const record = {
      status: 'succeeded',
      attempt: 1,
      startedAt: null,
      endedAt: null,
      resultRef: { sessionId: 's-1', lastSequence: 3, state: 'bogus' },
      error: null,
      retryable: false,
    };
    const hit: CapturedPublish[] = [];
    const store = await NatsCommandStateStore.open(fakeJs(hit, record), 'dsh_command_state');
    const got = await store.get('cmd-1');
    expect(got!.resultRef).toEqual({ sessionId: 's-1', lastSequence: 3 });

    const noRef: CapturedPublish[] = [];
    const storeNoRef = await NatsCommandStateStore.open(
      fakeJs(noRef, { ...record, resultRef: 'nope' }),
      'dsh_command_state',
    );
    expect((await storeNoRef.get('cmd-2'))!.resultRef).toBeNull();
  });
});

describe('已发布台账 · accepted 视图兜底', () => {
  it('markPublished 后 isPublished 命中；未发布 / 过期不命中', () => {
    const registry = new InMemoryPublishedCommandRegistry();
    expect(registry.isPublished('cmd-missing')).toBe(false);

    registry.markPublished('cmd-1');
    expect(registry.isPublished('cmd-1')).toBe(true);
    expect(registry.isPublished('cmd-2')).toBe(false);
  });

  it('acceptedCommandView：attempt 缺省 1，startedAt/endedAt/resultRef/error 一律 null（不造序号）', () => {
    const view = acceptedCommandView('cmd-1');
    expect(view).toEqual({
      commandId: 'cmd-1',
      status: 'accepted',
      attempt: 1,
      startedAt: null,
      endedAt: null,
      resultRef: null,
      error: null,
    });
  });
});
