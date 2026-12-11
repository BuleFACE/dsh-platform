/**
 * B33-L04 · 死信生产者单测（本地内存 nats-server，不连测试机、不建现场流）。
 *
 * 覆盖判据：
 * - 主题映射：四段 / 三段旧主题 / 非命令前缀；
 * - 非法信封路径：TERM 之前原报文入死信，主题映射正确、payload 未被改写；
 * - 重投用尽路径：max_deliver=3 最后一次投递 NAK 之前原报文入死信；
 * - B33-F3（契约 C4）：两条路径死信均带 `Nats-Dlq-Origin-*` 原始编号三对头，四旧头不变；
 * - DLQ 本地流不声明 `allow_msg_ttl`；
 * - 生产者不设 `Nats-TTL` 逐消息 TTL 头。
 *
 * 每个用例独立命令流；死信流 `dsh.cmddlq.>` 在本文件内独占一条，按 commandId 匹配。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  RetentionPolicy,
  StorageType,
  StringCodec,
  connect,
  headers,
  nanos,
  type JetStreamClient,
  type JetStreamManager,
  type MsgHdrs,
  type NatsConnection,
} from 'nats';
import { AgentdWorker } from '../src/worker.js';
import {
  COMMAND_SUBJECT_PREFIX,
  DLQ_SUBJECT_PREFIX,
  mapCommandSubjectToDlq,
  dlqSubjectFor,
  NatsDlqProducer,
  type DlqReason,
} from '../src/dlq.js';
import { hasLocalNatsServer, startLocalNatsServer, type LocalNatsServer } from './nats-helper.js';
import type { CommandEnvelope, CommandHandler, CommandOutcome } from '../src/types.js';

const ACK_WAIT_MS = 300;

const describeLocal = hasLocalNatsServer ? describe : describe.skip;

let server: LocalNatsServer;
let nc: NatsConnection;
let js: JetStreamClient;
let jsm: JetStreamManager;
let seq = 0;

/** 收到的死信消息（主题 + 原报文字节 + 排障头）。 */
interface DlqMessage {
  subject: string;
  data: Uint8Array;
  headers: MsgHdrs | undefined;
}
const dlqMessages: DlqMessage[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(cond: () => boolean, timeoutMs = 3_000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await sleep(intervalMs);
  }
}

function makeEnvelope(over: Partial<CommandEnvelope> = {}): CommandEnvelope {
  seq += 1;
  return {
    commandId: `cmd-l04-${Date.now().toString(36)}-${seq}`,
    sessionId: 's-dlq',
    verb: 'turn',
    domain: 'business',
    type: 'command.turn',
    issuedAt: '2026-12-10T12:00:00.000Z',
    deadlineMs: 120_000,
    producer: 'platform-core',
    caller: { kind: 'rest', id: 'token:c7', scopes: ['session:write'] },
    traceId: `trace-${seq}`,
    schemaVersion: '1.0',
    payload: {
      input: 'ping',
      presetId: 'dsh-default',
      dsh: { seq: 0, time: '2026-12-10T12:00:00.120Z', data: { turnId: 't-1', text: 'ping' } },
    },
    ...over,
  };
}

/** 为单个用例建一条独立命令流（本地内存；主题前缀按用例隔离）。 */
async function ensureCommandStream(tag: string): Promise<{ streamName: string; subjectPrefix: string }> {
  const streamName = `DSH_TEST_${tag}`;
  await jsm.streams.add({
    name: streamName,
    subjects: [`dsh.cmd.${tag}.>`],
    retention: RetentionPolicy.Limits,
    storage: StorageType.Memory,
    max_msgs: 10_000,
    max_age: nanos(3_600_000),
    num_replicas: 1,
  });
  return { streamName, subjectPrefix: `dsh.cmd.${tag}` };
}

beforeAll(async () => {
  if (!hasLocalNatsServer) return;
  server = await startLocalNatsServer();
  nc = await connect({ servers: server.url, waitOnFirstConnect: true, maxReconnectAttempts: 3 });
  js = nc.jetstream();
  jsm = await nc.jetstreamManager();
  // 死信流（本地内存，非现场流）：捕获 `dsh.cmddlq.>`；不声明 allow_msg_ttl。
  await jsm.streams.add({
    name: 'DSH_TEST_DLQ',
    subjects: ['dsh.cmddlq.>'],
    retention: RetentionPolicy.Limits,
    storage: StorageType.Memory,
    max_age: nanos(3_600_000),
    num_replicas: 1,
  });
  const dlqInfo = await jsm.streams.info('DSH_TEST_DLQ');
  // 硬判据：DLQ 期望/实际流配置里都不携带 per-msg TTL 开关。
  expect('allow_msg_ttl' in dlqInfo.config).toBe(false);

  await nc.subscribe('dsh.cmddlq.>', {
    callback: (err, msg) => {
      if (err) return;
      dlqMessages.push({ subject: msg.subject, data: msg.data, headers: msg.headers });
    },
  });
});

afterAll(async () => {
  if (nc && !nc.isClosed()) await nc.close();
  if (server) await server.stop();
});

describeLocal('L04 死信生产者（本地 nats-server）', () => {
  it('主题映射：四段 / 三段旧主题剥 `dsh.cmd.` 换 `dsh.cmddlq.`；非命令前缀返回 null', () => {
    expect(mapCommandSubjectToDlq('dsh.cmd.org-a.s-1.turn')).toBe('dsh.cmddlq.org-a.s-1.turn');
    expect(mapCommandSubjectToDlq('dsh.cmd.s-1.turn')).toBe('dsh.cmddlq.s-1.turn');
    expect(mapCommandSubjectToDlq('dsh.foo.bar')).toBeNull();
    // 兜底主题：不可映射时回退 `dsh.cmddlq.unroutable`。
    expect(dlqSubjectFor('dsh.foo.bar')).toBe('dsh.cmddlq.unroutable');
    expect(COMMAND_SUBJECT_PREFIX).toBe('dsh.cmd.');
    expect(DLQ_SUBJECT_PREFIX).toBe('dsh.cmddlq.');
  });

  it('非法信封：TERM 之前原报文入死信，主题映射正确、payload 未被改写', async () => {
    const tag = 'dlq-invalid';
    const stream = await ensureCommandStream(tag);
    const spy = vi.fn<CommandHandler>(async () => ({ status: 'succeeded', retryable: false }));
    const worker = new AgentdWorker(
      { natsUrl: server.url, streamName: stream.streamName, durableName: 'd-l04-invalid', maxInflight: 2, ackWaitBufferMs: ACK_WAIT_MS, handler: spy },
    );
    await worker.start();

    const env = makeEnvelope({ verb: 'bogus', type: 'command.bogus' });
    const codec = StringCodec();
    const raw = JSON.stringify(env);
    const originalSubject = `dsh.cmd.${tag}.${env.sessionId}.${env.verb}`;
    const msgId = `msg-id-invalid-${seq}`;
    const pubHdrs = headers();
    pubHdrs.set('Nats-Msg-Id', msgId);
    const ack = await js.publish(originalSubject, codec.encode(raw), {
      expect: { streamName: stream.streamName },
      headers: pubHdrs,
    });

    await waitFor(() => dlqMessages.some((m) => m.subject.includes(env.sessionId)), 3_000);
    const dlq = dlqMessages.find((m) => m.subject.includes(env.sessionId))!;

    // 主题映射：原命令主题剥 `dsh.cmd.` 换 `dsh.cmddlq.`。
    expect(dlq.subject).toBe(mapCommandSubjectToDlq(originalSubject));
    // payload 未被改写：原始字节逐字节相等，反序列化后字段一致。
    expect(Buffer.from(dlq.data).toString()).toBe(raw);
    const parsed = JSON.parse(Buffer.from(dlq.data).toString()) as CommandEnvelope;
    expect(parsed.commandId).toBe(env.commandId);
    expect(parsed.payload?.input).toBe('ping');
    // 排障头：原因 = invalid-envelope；不设 Nats-TTL。
    expect(dlq.headers?.get('Nats-Dlq-Reason')).toBe('invalid-envelope');
    expect(dlq.headers?.get('Nats-Dlq-Stream')).toBe(stream.streamName);
    expect(dlq.headers?.get('Nats-Dlq-Consumer')).toBe('d-l04-invalid');
    expect(dlq.headers?.get('Nats-Dlq-Delivery-Count')).toBe('1');
    // B33-F3：原始消息编号三对头（流序号 / 主题 / Msg-Id）随死信带上。
    expect(dlq.headers?.get('Nats-Dlq-Origin-Sequence')).toBe(String(ack.seq));
    expect(dlq.headers?.get('Nats-Dlq-Origin-Subject')).toBe(originalSubject);
    expect(dlq.headers?.get('Nats-Dlq-Origin-Msg-Id')).toBe(msgId);
    expect(dlq.headers?.has('Nats-TTL')).toBe(false);
    expect(spy).not.toHaveBeenCalled();

    await worker.stop();
  });

  it('重投用尽：max_deliver=3 最后一次投递 NAK 之前原报文入死信', async () => {
    const tag = 'dlq-exhausted';
    const stream = await ensureCommandStream(tag);
    const calls = new Map<string, number>();
    const handler: CommandHandler = async (env) => {
      const n = (calls.get(env.commandId) ?? 0) + 1;
      calls.set(env.commandId, n);
      return { status: 'failed', retryable: true, error: { code: 'ENGINE_5XX', message: 'boom' } };
    };
    const worker = new AgentdWorker(
      { natsUrl: server.url, streamName: stream.streamName, durableName: 'd-l04-exhausted', maxInflight: 2, ackWaitBufferMs: ACK_WAIT_MS, handler },
    );
    await worker.start();

    const env = makeEnvelope({ sessionId: 's-dlq-exhausted' });
    const codec = StringCodec();
    const originalSubject = `dsh.cmd.${tag}.${env.sessionId}.${env.verb}`;
    const msgId = `msg-id-exhausted-${seq}`;
    const pubHdrs = headers();
    pubHdrs.set('Nats-Msg-Id', msgId);
    const ack = await js.publish(originalSubject, codec.encode(JSON.stringify(env)), {
      expect: { streamName: stream.streamName },
      headers: pubHdrs,
    });

    // 消费者 max_deliver=3：投递 1/2/3，第三次 NAK 后服务端不再重投。
    await waitFor(() => calls.get(env.commandId) === 3, 5_000);
    await waitFor(() => dlqMessages.some((m) => m.subject.includes(env.sessionId)), 3_000);
    const dlq = dlqMessages.find((m) => m.subject.includes(env.sessionId))!;

    expect(dlq.subject).toBe(mapCommandSubjectToDlq(originalSubject));
    expect(Buffer.from(dlq.data).toString()).toBe(JSON.stringify(env));
    const parsed = JSON.parse(Buffer.from(dlq.data).toString()) as CommandEnvelope;
    expect(parsed.commandId).toBe(env.commandId);
    expect(dlq.headers?.get('Nats-Dlq-Reason')).toBe('max-deliver-exceeded');
    expect(dlq.headers?.get('Nats-Dlq-Stream')).toBe(stream.streamName);
    expect(dlq.headers?.get('Nats-Dlq-Consumer')).toBe('d-l04-exhausted');
    expect(dlq.headers?.get('Nats-Dlq-Delivery-Count')).toBe('3');
    // B33-F3：max_deliver 用尽路径同样带原始消息编号三对头（流序号不随重投变化）。
    expect(dlq.headers?.get('Nats-Dlq-Origin-Sequence')).toBe(String(ack.seq));
    expect(dlq.headers?.get('Nats-Dlq-Origin-Subject')).toBe(originalSubject);
    expect(dlq.headers?.get('Nats-Dlq-Origin-Msg-Id')).toBe(msgId);

    await worker.stop();
  });

  it('NatsDlqProducer：原样发原报文，带排障头，不设 Nats-TTL', async () => {
    const published: Array<{ subject: string; data: Uint8Array; headers: MsgHdrs | undefined }> = [];
    const fakeNc = {
      async publish(subject: string, data: Uint8Array, opts?: { headers: MsgHdrs }) {
        published.push({ subject, data, headers: opts?.headers });
      },
    };
    const producer = new NatsDlqProducer(fakeNc as unknown as NatsConnection);
    const data = new TextEncoder().encode('{"commandId":"c1"}');
    await producer.publish({
      subject: 'dsh.cmddlq.s1.turn',
      data,
      reason: 'invalid-envelope' satisfies DlqReason,
      stream: 'DSH_COMMANDS',
      consumer: 'agentd-worker',
      deliveryCount: 1,
    });

    expect(published).toHaveLength(1);
    expect(published[0].subject).toBe('dsh.cmddlq.s1.turn');
    expect(Buffer.from(published[0].data).toString()).toBe('{"commandId":"c1"}');
    const hdrs = published[0].headers as MsgHdrs;
    expect(hdrs.get('Nats-Dlq-Reason')).toBe('invalid-envelope');
    expect(hdrs.get('Nats-Dlq-Stream')).toBe('DSH_COMMANDS');
    expect(hdrs.get('Nats-Dlq-Consumer')).toBe('agentd-worker');
    expect(hdrs.get('Nats-Dlq-Delivery-Count')).toBe('1');
    // 向后兼容：record 不传原始编号三字段时，三新头写空串，不报错、不生成新 id。
    expect(hdrs.get('Nats-Dlq-Origin-Sequence')).toBe('');
    expect(hdrs.get('Nats-Dlq-Origin-Subject')).toBe('');
    expect(hdrs.get('Nats-Dlq-Origin-Msg-Id')).toBe('');
    expect(hdrs.has('Nats-TTL')).toBe(false);
  });

  it('NatsDlqProducer：原始消息编号三对头按取值透传', async () => {
    const published: Array<{ subject: string; data: Uint8Array; headers: MsgHdrs | undefined }> = [];
    const fakeNc = {
      async publish(subject: string, data: Uint8Array, opts?: { headers: MsgHdrs }) {
        published.push({ subject, data, headers: opts?.headers });
      },
    };
    const producer = new NatsDlqProducer(fakeNc as unknown as NatsConnection);
    const data = new TextEncoder().encode('{"commandId":"c2"}');
    await producer.publish({
      subject: 'dsh.cmddlq.s2.turn',
      data,
      reason: 'max-deliver-exceeded' satisfies DlqReason,
      stream: 'DSH_COMMANDS',
      consumer: 'agentd-worker',
      deliveryCount: 3,
      originSequence: 42,
      originSubject: 'dsh.cmd.org-a.s-2.turn',
      originMsgId: 'msg-id-c2',
    });

    expect(published).toHaveLength(1);
    // payload 逐字节原样。
    expect(Buffer.from(published[0].data).toString()).toBe('{"commandId":"c2"}');
    const hdrs = published[0].headers as MsgHdrs;
    expect(hdrs.get('Nats-Dlq-Origin-Sequence')).toBe('42');
    expect(hdrs.get('Nats-Dlq-Origin-Subject')).toBe('dsh.cmd.org-a.s-2.turn');
    expect(hdrs.get('Nats-Dlq-Origin-Msg-Id')).toBe('msg-id-c2');
    // 四旧头行为不变。
    expect(hdrs.get('Nats-Dlq-Reason')).toBe('max-deliver-exceeded');
    expect(hdrs.get('Nats-Dlq-Stream')).toBe('DSH_COMMANDS');
    expect(hdrs.get('Nats-Dlq-Consumer')).toBe('agentd-worker');
    expect(hdrs.get('Nats-Dlq-Delivery-Count')).toBe('3');
    expect(hdrs.has('Nats-TTL')).toBe(false);
  });
});
