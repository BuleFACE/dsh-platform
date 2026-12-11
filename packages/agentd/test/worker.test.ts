/**
 * B33-I06 · worker 骨架集成单测（本地内存 nats-server，不连测试机、不建现场流）。
 *
 * 覆盖判据：
 * - inflight 上限：在飞数达 `AGENTD_MAX_INFLIGHT` 不再抢新消息；
 * - 同 sid 串行：同一 sessionId 严格串行，前一条终态后下一条才开始；
 * - 跨 sid 并行：不同 sessionId 区间可重叠；
 * - 非法信封：TERM 终止投递，不进处理器；
 * - 优雅停机：停止拉取 → drain 在途 → 退出；
 * - 可重试失败：NAK 重投后成功 ACK（max_deliver=3 口径）。
 *
 * 每个用例独立建一条测试流，避免持久消费者跨用例全量重放造成串扰。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  RetentionPolicy,
  StorageType,
  StringCodec,
  connect,
  nanos,
  type JetStreamClient,
  type JetStreamManager,
  type NatsConnection,
} from 'nats';
import { AgentdWorker } from '../src/worker.js';
import {
  DEFAULT_STATE_KV_NAME,
  IdempotencyService,
  STATE_KV_TTL_MS,
  type CommandStateStore,
} from '../src/idempotency.js';
import { OrgLimiter } from '../src/org-limiter.js';
import type { DlqProducer, DlqRecord } from '../src/dlq.js';
import { hasLocalNatsServer, startLocalNatsServer, type LocalNatsServer } from './nats-helper.js';
import type { CommandEnvelope, CommandHandler, CommandOutcome, CommandStateRecord } from '../src/types.js';

const ACK_WAIT_MS = 300;

const describeLocal = hasLocalNatsServer ? describe : describe.skip;

let server: LocalNatsServer;
let nc: NatsConnection;
let js: JetStreamClient;
let jsm: JetStreamManager;
let seq = 0;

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

/** 测试流句柄：流名 + 该用例独占的主题前缀（避免多条流主题重叠）。 */
interface TestStream {
  streamName: string;
  subjectPrefix: string;
}

/** 为单个用例建一条独立测试流（本地内存，非现场流；主题前缀按用例隔离）。 */
async function ensureStream(tag: string): Promise<TestStream> {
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

/** 三段旧主题发布：`dsh.cmd.<sid>.<verb>`（不带 orgId 段）。 */
async function publishLegacy(targetJs: JetStreamClient, env: CommandEnvelope): Promise<void> {
  const codec = StringCodec();
  await targetJs.publish(`dsh.cmd.${env.sessionId}.${env.verb}`, codec.encode(JSON.stringify(env)));
}

function makeEnvelope(over: Partial<CommandEnvelope> = {}): CommandEnvelope {
  seq += 1;
  return {
    commandId: `cmd-i06-${Date.now().toString(36)}-${seq}`,
    sessionId: 's-default',
    verb: 'turn',
    domain: 'business',
    type: 'command.turn',
    issuedAt: '2026-12-09T12:00:00.000Z',
    deadlineMs: 120_000,
    producer: 'platform-core',
    caller: { kind: 'rest', id: 'token:c7', scopes: ['session:write'] },
    traceId: `trace-${seq}`,
    schemaVersion: '1.0',
    payload: {
      input: 'ping',
      presetId: 'dsh-default',
      dsh: { seq: 0, time: '2026-12-09T12:00:00.120Z', data: { turnId: 't-1', text: 'ping' } },
    },
    ...over,
  };
}

/**
 * 构造一个最小可用的 JsMsg 替身，用于直接驱动 `dispatch()` 单测：
 * 只覆盖留流兜底分支读到的字段（主题 / 原文 / 投递次数 / 原消息编号头 / 三个终态动作）。
 */
function fakeUnitMsg(env: CommandEnvelope, deliveryCount: number, org = 'org-a') {
  const subject = `dsh.cmd.${org}.${env.sessionId}.${env.verb}`;
  return {
    subject,
    string: () => JSON.stringify(env),
    data: new TextEncoder().encode(JSON.stringify(env)),
    info: { deliveryCount, streamSequence: 9 },
    headers: { get: (key: string) => (key === 'Nats-Msg-Id' ? 'msg-id-unit' : '') },
    ack: vi.fn(),
    nak: vi.fn(),
    term: vi.fn(),
  };
}

/** 内存状态存储替身（worker 单测注入 `IdempotencyService` 用）。 */
class UnitFakeStore implements CommandStateStore {
  readonly records = new Map<string, CommandStateRecord>();

  async get(commandId: string): Promise<CommandStateRecord | null> {
    return this.records.get(commandId) ?? null;
  }

  async create(commandId: string, record: CommandStateRecord): Promise<{ record: CommandStateRecord; created: boolean }> {
    const existing = this.records.get(commandId);
    if (existing !== undefined) return { record: existing, created: false };
    this.records.set(commandId, record);
    return { record, created: true };
  }

  async put(commandId: string, record: CommandStateRecord): Promise<void> {
    this.records.set(commandId, record);
  }
}

async function publish(stream: TestStream, env: CommandEnvelope): Promise<void> {
  const codec = StringCodec();
  await js.publish(`${stream.subjectPrefix}.${env.sessionId}.${env.verb}`, codec.encode(JSON.stringify(env)), {
    expect: { streamName: stream.streamName },
  });
}

beforeAll(async () => {
  if (!hasLocalNatsServer) return;
  server = await startLocalNatsServer();
  nc = await connect({ servers: server.url, waitOnFirstConnect: true, maxReconnectAttempts: 3 });
  js = nc.jetstream();
  jsm = await nc.jetstreamManager();
});

afterAll(async () => {
  if (nc && !nc.isClosed()) await nc.close();
  if (server) await server.stop();
});

describeLocal('agentd worker 骨架（本地 nats-server）', () => {
  it('inflight 上限：在飞数达 maxInflight 不再抢新消息', async () => {
    const stream = await ensureStream('inflight');
    let calls = 0;
    let maxActive = 0;
    const handler: CommandHandler = async () => {
      calls += 1;
      await sleep(120);
      return { status: 'succeeded', retryable: false };
    };
    const worker = new AgentdWorker(
      { natsUrl: server.url, streamName: stream.streamName, durableName: 'd-inflight', maxInflight: 2, ackWaitBufferMs: ACK_WAIT_MS, handler },
    );
    await worker.start();
    // 不同 sid 才能并行，以此压测 inflight 上限；同 sid 串行口径见下一条用例。
    for (let i = 0; i < 6; i += 1) {
      await publish(stream, makeEnvelope({ sessionId: `s-inflight-${i}` }));
    }
    // 采样在飞峰值，直到 6 条全部进入终态。
    const sample = setInterval(() => {
      maxActive = Math.max(maxActive, worker.activeCount);
    }, 10);
    await waitFor(() => calls === 6, 3_000);
    clearInterval(sample);
    await worker.stop();
    expect(calls).toBe(6);
    expect(maxActive).toBeLessThanOrEqual(2);
  });

  it('同 sid 严格串行，跨 sid 可并行', async () => {
    const stream = await ensureStream('serial');
    const events: Array<{ sid: string; start: number; end: number }> = [];
    const handler: CommandHandler = async (env) => {
      const start = Date.now();
      await sleep(50);
      events.push({ sid: env.sessionId, start, end: Date.now() });
      return { status: 'succeeded', retryable: false };
    };
    const worker = new AgentdWorker(
      { natsUrl: server.url, streamName: stream.streamName, durableName: 'd-serial', maxInflight: 4, ackWaitBufferMs: ACK_WAIT_MS, handler },
    );
    await worker.start();
    for (let i = 0; i < 3; i += 1) {
      await publish(stream, makeEnvelope({ sessionId: 's-alpha' }));
    }
    for (let i = 0; i < 2; i += 1) {
      await publish(stream, makeEnvelope({ sessionId: 's-beta' }));
    }
    await waitFor(() => events.length === 5, 3_000);
    await worker.stop();

    const alpha = events.filter((e) => e.sid === 's-alpha').sort((a, b) => a.start - b.start);
    // 同 sid：前一条 end ≤ 后一条 start（留 1ms 时钟抖动余量）。
    for (let i = 1; i < alpha.length; i += 1) {
      expect(alpha[i - 1]!.end).toBeLessThanOrEqual(alpha[i]!.start + 1);
    }
    // 跨 sid：alpha 与 beta 区间至少有一次重叠。
    const beta = events.filter((e) => e.sid === 's-beta');
    const overlap = alpha.some((a) => beta.some((b) => a.start < b.end && b.start < a.end));
    expect(overlap).toBe(true);
  });

  it('非法信封 TERM 终止投递，不进处理器', async () => {
    const stream = await ensureStream('invalid');
    const spy = vi.fn<CommandHandler>(async () => ({ status: 'succeeded', retryable: false }));
    const worker = new AgentdWorker(
      { natsUrl: server.url, streamName: stream.streamName, durableName: 'd-invalid', maxInflight: 2, ackWaitBufferMs: ACK_WAIT_MS, handler: spy },
    );
    await worker.start();
    await publish(stream, makeEnvelope({ verb: 'bogus', type: 'command.bogus' }));
    await sleep(500);
    expect(spy).not.toHaveBeenCalled();
    await worker.stop();
  });

  it('优雅停机：停止拉取 → drain 在途 → 退出', async () => {
    const stream = await ensureStream('shutdown');
    let resolveOutcome!: (outcome: CommandOutcome) => void;
    const handler: CommandHandler = async () =>
      new Promise<CommandOutcome>((resolve) => {
        resolveOutcome = resolve;
      });
    const worker = new AgentdWorker(
      { natsUrl: server.url, streamName: stream.streamName, durableName: 'd-shutdown', maxInflight: 2, ackWaitBufferMs: ACK_WAIT_MS, handler },
    );
    await worker.start();
    await publish(stream, makeEnvelope({ sessionId: 's-shutdown' }));
    await waitFor(() => worker.activeCount === 1, 2_000);
    const stopPromise = worker.stop();
    resolveOutcome({ status: 'succeeded', retryable: false });
    await stopPromise;
    expect(worker.activeCount).toBe(0);
    expect(worker.pendingCount).toBe(0);
  });

  it('可重试失败 NAK 重投后成功 ACK', async () => {
    const stream = await ensureStream('retry');
    const calls = new Map<string, number>();
    const handler: CommandHandler = async (env) => {
      const n = (calls.get(env.commandId) ?? 0) + 1;
      calls.set(env.commandId, n);
      if (n === 1) {
        return { status: 'failed', retryable: true, error: { code: 'ENGINE_5XX', message: 'boom' } };
      }
      return { status: 'succeeded', retryable: false };
    };
    const worker = new AgentdWorker(
      { natsUrl: server.url, streamName: stream.streamName, durableName: 'd-retry', maxInflight: 2, ackWaitBufferMs: ACK_WAIT_MS, handler },
    );
    await worker.start();
    const env = makeEnvelope({ sessionId: 's-retry' });
    await publish(stream, env);
    await waitFor(() => calls.get(env.commandId) === 2, 5_000);
    await worker.stop();
    expect(calls.get(env.commandId)).toBe(2);
  });

  it('判据1：重复投递 succeeded 终态回放，处理器只调一次，KV 终态可读', async () => {
    const stream = await ensureStream('idem-replay');
    let calls = 0;
    const handler: CommandHandler = async () => {
      calls += 1;
      await sleep(20);
      return { status: 'succeeded', retryable: false };
    };
    const worker = new AgentdWorker({
      natsUrl: server.url,
      streamName: stream.streamName,
      durableName: 'd-idem-replay',
      maxInflight: 2,
      ackWaitBufferMs: ACK_WAIT_MS,
      stateStorage: StorageType.Memory,
      handler,
    });
    await worker.start();
    const env = makeEnvelope({ sessionId: 's-idem-replay' });
    await publish(stream, env);
    await publish(stream, env);
    await waitFor(() => calls === 1, 3_000);
    await sleep(300);
    await worker.stop();
    expect(calls).toBe(1);

    const kv = await js.views.kv(DEFAULT_STATE_KV_NAME);
    const entry = await kv.get(env.commandId);
    expect(entry).not.toBeNull();
    const record = JSON.parse(entry!.string()) as CommandStateRecord;
    expect(record.status).toBe('succeeded');
    expect(record.endedAt).not.toBeNull();
  });

  it('判据2：并发两条同 commandId 单飞，处理器只调一次，后到者等同一在途结果', async () => {
    const stream = await ensureStream('idem-flight');
    let resolveOutcome!: (outcome: CommandOutcome) => void;
    let calls = 0;
    const handler: CommandHandler = async () =>
      new Promise<CommandOutcome>((resolve) => {
        calls += 1;
        resolveOutcome = resolve;
      });
    const worker = new AgentdWorker({
      natsUrl: server.url,
      streamName: stream.streamName,
      durableName: 'd-idem-flight',
      maxInflight: 2,
      ackWaitBufferMs: ACK_WAIT_MS,
      stateStorage: StorageType.Memory,
      handler,
    });
    await worker.start();
    const env = makeEnvelope({ sessionId: 's-idem-flight' });
    await publish(stream, env);
    await publish(stream, env);
    await waitFor(() => calls === 1, 2_000);
    // 在途期间第二条已挂载：处理器仍只被调一次。
    await sleep(200);
    expect(calls).toBe(1);
    resolveOutcome({ status: 'succeeded', retryable: false });
    await waitFor(() => worker.activeCount === 0, 3_000);
    await worker.stop();
    expect(calls).toBe(1);
  });

  it('判据4：永久 failed 落盘带可读原因；重投回放不重跑', async () => {
    const stream = await ensureStream('idem-failed');
    const calls = new Map<string, number>();
    const handler: CommandHandler = async (env) => {
      const n = (calls.get(env.commandId) ?? 0) + 1;
      calls.set(env.commandId, n);
      return {
        status: 'failed',
        retryable: false,
        error: { code: 'SESSION_EVENTS_TRIMMED', message: 'events trimmed' },
      };
    };
    const worker = new AgentdWorker({
      natsUrl: server.url,
      streamName: stream.streamName,
      durableName: 'd-idem-failed',
      maxInflight: 2,
      ackWaitBufferMs: ACK_WAIT_MS,
      stateStorage: StorageType.Memory,
      handler,
    });
    await worker.start();
    const env = makeEnvelope({ sessionId: 's-idem-failed' });
    await publish(stream, env);
    await waitFor(() => calls.get(env.commandId) === 1, 3_000);
    // 同 commandId 二次投递：终态回放，不进处理器。
    await publish(stream, env);
    await sleep(300);
    await worker.stop();
    expect(calls.get(env.commandId)).toBe(1);

    const kv = await js.views.kv(DEFAULT_STATE_KV_NAME);
    const entry = await kv.get(env.commandId);
    const record = JSON.parse(entry!.string()) as CommandStateRecord;
    expect(record.status).toBe('failed');
    expect(record.retryable).toBe(false);
    expect(record.error?.code).toBe('SESSION_EVENTS_TRIMMED');
    expect(record.error?.message).toBe('events trimmed');
  });

  it('判据4：可重试失败重投后续到 succeeded，KV 终态可读、attempt 累加', async () => {
    const stream = await ensureStream('idem-resume');
    const calls = new Map<string, number>();
    const handler: CommandHandler = async (env) => {
      const n = (calls.get(env.commandId) ?? 0) + 1;
      calls.set(env.commandId, n);
      if (n === 1) {
        return { status: 'failed', retryable: true, error: { code: 'ENGINE_5XX', message: 'boom' } };
      }
      return { status: 'succeeded', retryable: false };
    };
    const worker = new AgentdWorker({
      natsUrl: server.url,
      streamName: stream.streamName,
      durableName: 'd-idem-resume',
      maxInflight: 2,
      ackWaitBufferMs: ACK_WAIT_MS,
      stateStorage: StorageType.Memory,
      handler,
    });
    await worker.start();
    const env = makeEnvelope({ sessionId: 's-idem-resume' });
    await publish(stream, env);
    await waitFor(() => calls.get(env.commandId) === 2, 5_000);
    await worker.stop();
    expect(calls.get(env.commandId)).toBe(2);

    const kv = await js.views.kv(DEFAULT_STATE_KV_NAME);
    const entry = await kv.get(env.commandId);
    const record = JSON.parse(entry!.string()) as CommandStateRecord;
    expect(record.status).toBe('succeeded');
    expect(record.attempt).toBe(2);
  });

  it('判据3：结果桶桶级 ttl=24h、history=1（无逐消息 TTL 开关）', async () => {
    const kv = await js.views.kv(DEFAULT_STATE_KV_NAME);
    const status = await kv.status();
    expect(status.ttl).toBe(STATE_KV_TTL_MS);
    expect(status.history).toBe(1);
  });

  it('三段旧主题兼容：orgId 取部署默认组织，记 upgraded，KV 落默认组织', async () => {
    // `dsh.cmd.>` 与既有的标签前缀流主题重叠；旧主题用独立本地 server，避免 JetStream 流主题冲突。
    const legacyServer = await startLocalNatsServer();
    const legacyNc = await connect({ servers: legacyServer.url, waitOnFirstConnect: true, maxReconnectAttempts: 3 });
    const legacyJs = legacyNc.jetstream();
    const legacyJsm = await legacyNc.jetstreamManager();
    const streamName = 'DSH_TEST_legacy';
    await legacyJsm.streams.add({
      name: streamName,
      subjects: ['dsh.cmd.>'],
      retention: RetentionPolicy.Limits,
      storage: StorageType.Memory,
      max_msgs: 10_000,
      max_age: nanos(3_600_000),
      num_replicas: 1,
    });

    const seen: CommandEnvelope[] = [];
    const handler: CommandHandler = async (env) => {
      seen.push(env);
      return { status: 'succeeded', retryable: false };
    };
    const worker = new AgentdWorker(
      {
        natsUrl: legacyServer.url,
        streamName,
        durableName: 'd-legacy',
        maxInflight: 2,
        ackWaitBufferMs: ACK_WAIT_MS,
        defaultOrgId: 'org-demo',
        handler,
      },
    );
    await worker.start();
    const env = makeEnvelope({ sessionId: 's-legacy' });
    await publishLegacy(legacyJs, env);
    await waitFor(() => seen.length === 1, 3_000);
    await worker.stop();

    expect(seen[0]?.upgraded).toBe(true);
    const kv = await legacyJs.views.kv(DEFAULT_STATE_KV_NAME);
    const entry = await kv.get(env.commandId);
    const record = JSON.parse(entry!.string()) as CommandStateRecord;
    expect(record.orgId).toBe('org-demo');

    await legacyNc.close();
    await legacyServer.stop();
  });

  it('orgId 交叉核对不符：TERM + 告警，不进处理器', async () => {
    const tag = 'orgmismatch';
    const stream = await ensureStream(tag);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const spy = vi.fn<CommandHandler>(async () => ({ status: 'succeeded', retryable: false }));
    const worker = new AgentdWorker(
      {
        natsUrl: server.url,
        streamName: stream.streamName,
        durableName: 'd-orgmismatch',
        maxInflight: 2,
        ackWaitBufferMs: ACK_WAIT_MS,
        defaultOrgId: 'org-demo',
        handler: spy,
      },
    );
    await worker.start();

    const env = makeEnvelope({ sessionId: `s-${tag}` });
    // 预置既有记录：orgId=org-a（同 commandId 首条落盘口径）。
    const kv = await js.views.kv(DEFAULT_STATE_KV_NAME);
    const seed: CommandStateRecord = {
      status: 'succeeded',
      attempt: 1,
      startedAt: null,
      endedAt: null,
      resultRef: { sessionId: env.sessionId, lastSequence: null },
      error: null,
      retryable: false,
      orgId: 'org-a',
    };
    await kv.put(env.commandId, new TextEncoder().encode(JSON.stringify(seed)));

    // 主题 orgId 段取流名标签（与既有记录 org-a 不符）。
    const codec = StringCodec();
    await js.publish(
      `dsh.cmd.${tag}.${env.sessionId}.${env.verb}`,
      codec.encode(JSON.stringify(env)),
      { expect: { streamName: stream.streamName } },
    );
    await sleep(500);
    expect(spy).not.toHaveBeenCalled();
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('orgId 交叉核对不符'))).toBe(true);
    warnSpy.mockRestore();
    await worker.stop();
  });

  it('cancel 旁路串行链：在途 turn 未收尾时 cancel 立即被处理，不排队等待', async () => {
    const stream = await ensureStream('cancelbypass');
    const events: Array<{ verb: string; start: number }> = [];
    let resolveTurn!: (outcome: CommandOutcome) => void;
    const turnOutcome = new Promise<CommandOutcome>((resolve) => {
      resolveTurn = resolve;
    });
    const handler: CommandHandler = async (env) => {
      events.push({ verb: env.verb, start: Date.now() });
      if (env.verb === 'cancel') return { status: 'cancelled', retryable: false };
      return turnOutcome;
    };
    const worker = new AgentdWorker(
      { natsUrl: server.url, streamName: stream.streamName, durableName: 'd-cancelbypass', maxInflight: 2, ackWaitBufferMs: ACK_WAIT_MS, handler },
    );
    await worker.start();

    await publish(stream, makeEnvelope({ sessionId: 's-cancel-bypass', verb: 'turn', type: 'command.turn' }));
    await waitFor(() => worker.activeCount === 1, 2_000);

    await publish(stream, makeEnvelope({ sessionId: 's-cancel-bypass', verb: 'cancel', type: 'command.cancel' }));
    // cancel 在在途 turn 仍 pending 时即进入处理器：若仍排串行链，第二条会被 turn 挡住。
    await waitFor(() => events.length === 2, 2_000);
    const [turnEvent, cancelEvent] = events;
    expect(turnEvent?.verb).toBe('turn');
    expect(cancelEvent?.verb).toBe('cancel');
    expect(cancelEvent!.start).toBeGreaterThanOrEqual(turnEvent!.start);
    expect(worker.activeCount).toBe(1);

    resolveTurn({ status: 'succeeded', retryable: false });
    await waitFor(() => worker.activeCount === 0, 3_000);
    await worker.stop();
  });

  it('重复 cancel 按 commandId 幂等：处理器只调一次，KV 落 cancelled 终态', async () => {
    const stream = await ensureStream('cancelidem');
    let calls = 0;
    const handler: CommandHandler = async (env) => {
      calls += 1;
      if (env.verb === 'cancel') return { status: 'cancelled', retryable: false };
      return { status: 'succeeded', retryable: false };
    };
    const worker = new AgentdWorker({
      natsUrl: server.url,
      streamName: stream.streamName,
      durableName: 'd-cancelidem',
      maxInflight: 2,
      ackWaitBufferMs: ACK_WAIT_MS,
      stateStorage: StorageType.Memory,
      handler,
    });
    await worker.start();
    const env = makeEnvelope({ sessionId: 's-cancelidem', verb: 'cancel', type: 'command.cancel' });
    await publish(stream, env);
    await publish(stream, env);
    await waitFor(() => calls === 1, 3_000);
    await sleep(300);
    await worker.stop();
    expect(calls).toBe(1);

    const kv = await js.views.kv(DEFAULT_STATE_KV_NAME);
    const entry = await kv.get(env.commandId);
    const record = JSON.parse(entry!.string()) as CommandStateRecord;
    expect(record.status).toBe('cancelled');
    expect(record.retryable).toBe(false);
  });

  it('消费者 filter_subject 保持 dsh.cmd.> 不变（四段仍在该前缀之下）', async () => {
    const stream = await ensureStream('filter');
    const worker = new AgentdWorker(
      {
        natsUrl: server.url,
        streamName: stream.streamName,
        durableName: 'd-filter',
        maxInflight: 2,
        ackWaitBufferMs: ACK_WAIT_MS,
        handler: async () => ({ status: 'succeeded', retryable: false }),
      },
    );
    await worker.start();
    const info = await jsm.consumers.info(stream.streamName, 'd-filter');
    expect(info.config.filter_subject).toBe('dsh.cmd.>');
    await worker.stop();
  });

  it('per-org 护栏：org-a 占满上限时 org-b 照常消费；org-a 新命令留流不进处理器', async () => {
    // 独立本地 server + `dsh.cmd.>` 流，便于同一流内放两个 org 段（与既有标签前缀流隔离）。
    const orgServer = await startLocalNatsServer();
    const orgNc = await connect({ servers: orgServer.url, waitOnFirstConnect: true, maxReconnectAttempts: 3 });
    const orgJs = orgNc.jetstream();
    const orgJsm = await orgNc.jetstreamManager();
    const streamName = 'DSH_TEST_PERORG';
    await orgJsm.streams.add({
      name: streamName,
      subjects: ['dsh.cmd.>'],
      retention: RetentionPolicy.Limits,
      storage: StorageType.Memory,
      max_msgs: 10_000,
      max_age: nanos(3_600_000),
      num_replicas: 1,
    });

    const events: Array<{ org: string; sid: string }> = [];
    let resolveBlocked!: () => void;
    const blocked = new Promise<void>((resolve) => {
      resolveBlocked = resolve;
    });
    const limiter = new OrgLimiter(2);
    const handler: CommandHandler = async (env) => {
      events.push({ org: env.orgId ?? '', sid: env.sessionId });
      if ((env.orgId ?? '') === 'org-a') await blocked;
      return { status: 'succeeded', retryable: false };
    };
    const worker = new AgentdWorker(
      {
        natsUrl: orgServer.url,
        streamName,
        durableName: 'd-perorg',
        maxInflight: 4,
        ackWaitBufferMs: ACK_WAIT_MS,
        handler,
      },
      { orgLimiter: limiter },
    );
    await worker.start();

    const codec = StringCodec();
    const publishOrg = async (org: string, env: CommandEnvelope): Promise<void> => {
      await orgJs.publish(
        `dsh.cmd.${org}.${env.sessionId}.${env.verb}`,
        codec.encode(JSON.stringify(env)),
        { expect: { streamName } },
      );
    };

    await publishOrg('org-a', makeEnvelope({ sessionId: 's-pa1' }));
    await publishOrg('org-a', makeEnvelope({ sessionId: 's-pa2' }));
    await waitFor(() => events.length === 2, 2_000);
    expect(limiter.count('org-a')).toBe(2);

    // 第三条 org-a：达上限留流，不进处理器（不 ACK / 不 NAK / 不 TERM，等重投）。
    await publishOrg('org-a', makeEnvelope({ sessionId: 's-pa3' }));
    await sleep(400);
    expect(events.length).toBe(2);
    expect(limiter.count('org-a')).toBe(2);

    // org-b 不受 org-a 占用影响，照常消费。
    await publishOrg('org-b', makeEnvelope({ sessionId: 's-pb1' }));
    await waitFor(() => events.length === 3, 2_000);
    expect(events[2]?.org).toBe('org-b');

    // 放行两条在途 org-a；第三条重投后补位进入处理器并收尾。
    resolveBlocked();
    await waitFor(() => events.length === 4, 3_000);
    expect(events[3]?.org).toBe('org-a');
    await waitFor(() => worker.activeCount === 0, 3_000);
    expect(limiter.count('org-a')).toBe(0);

    await worker.stop();
    await orgNc.close();
    await orgServer.stop();
  });

  it('I22 留流未到 max_deliver（deliveryCount 1/2 < D=3）：继续留流，不 ACK/NAK/TERM、不入死信', () => {
    const records: DlqRecord[] = [];
    const fakeDlq: DlqProducer = { publish: async (record) => { records.push(record); } };
    const fakeLimiter = { tryAcquire: () => false, release: () => undefined, maxPerOrg: 1 } as unknown as OrgLimiter;
    const worker = new AgentdWorker(
      {
        natsUrl: 'local',
        streamName: 'DSH_TEST_I22',
        durableName: 'd-i22-unit-flow',
        maxInflight: 4,
        ackWaitBufferMs: ACK_WAIT_MS,
        handler: async () => ({ status: 'succeeded', retryable: false }),
      },
      { orgLimiter: fakeLimiter, dlq: fakeDlq },
    );
    const dispatch = (msg: unknown): void => {
      (worker as unknown as { dispatch: (m: unknown) => void }).dispatch(msg);
    };

    for (const deliveryCount of [1, 2]) {
      const env = makeEnvelope({ sessionId: `s-i22-flow-${deliveryCount}` });
      const msg = fakeUnitMsg(env, deliveryCount);
      dispatch(msg);
      // 未用尽：维持留流 return，不碰终态动作，也不产生死信。
      expect(records).toHaveLength(0);
      expect(msg.ack).not.toHaveBeenCalled();
      expect(msg.nak).not.toHaveBeenCalled();
      expect(msg.term).not.toHaveBeenCalled();
    }
  });

  it('I22 留流至 max_deliver 用尽（deliveryCount=3 ≥ D=3）：入死信（reason=max-deliver-exceeded + 三对头）后 TERM', () => {
    const records: DlqRecord[] = [];
    const fakeDlq: DlqProducer = { publish: async (record) => { records.push(record); } };
    const fakeLimiter = { tryAcquire: () => false, release: () => undefined, maxPerOrg: 1 } as unknown as OrgLimiter;
    const worker = new AgentdWorker(
      {
        natsUrl: 'local',
        streamName: 'DSH_TEST_I22',
        durableName: 'd-i22-unit-dlq',
        maxInflight: 4,
        ackWaitBufferMs: ACK_WAIT_MS,
        handler: async () => ({ status: 'succeeded', retryable: false }),
      },
      { orgLimiter: fakeLimiter, dlq: fakeDlq },
    );
    const dispatch = (msg: unknown): void => {
      (worker as unknown as { dispatch: (m: unknown) => void }).dispatch(msg);
    };

    const env = makeEnvelope({ sessionId: 's-i22-dlq' });
    const subject = `dsh.cmd.org-a.${env.sessionId}.${env.verb}`;
    const msg = fakeUnitMsg(env, 3);
    dispatch(msg);

    expect(records).toHaveLength(1);
    const record = records[0]!;
    // 与既有 catch / retryable 路径同一 reason、同一 sendToDlq、同一 TERM 语义。
    expect(record.reason).toBe('max-deliver-exceeded');
    expect(record.deliveryCount).toBe(3);
    expect(record.originSequence).toBe(9);
    expect(record.originSubject).toBe(subject);
    expect(record.originMsgId).toBe('msg-id-unit');
    expect(msg.term).toHaveBeenCalledTimes(1);
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.nak).not.toHaveBeenCalled();
  });

  it('I22-r3 留流至 max_deliver 入死信：KV 同时落 failed/retryable=false 终态（DLQ_MAX_DELIVER_EXCEEDED）', async () => {
    const records: DlqRecord[] = [];
    const fakeDlq: DlqProducer = { publish: async (record) => { records.push(record); } };
    const fakeLimiter = { tryAcquire: () => false, release: () => undefined, maxPerOrg: 1 } as unknown as OrgLimiter;
    const store = new UnitFakeStore();
    const svc = new IdempotencyService(store);
    const worker = new AgentdWorker(
      {
        natsUrl: 'local',
        streamName: 'DSH_TEST_I22R3',
        durableName: 'd-i22r3-limit',
        maxInflight: 4,
        ackWaitBufferMs: ACK_WAIT_MS,
        handler: async () => ({ status: 'succeeded', retryable: false }),
      },
      { orgLimiter: fakeLimiter, dlq: fakeDlq, idempotency: svc },
    );
    const dispatch = (msg: unknown): void => {
      (worker as unknown as { dispatch: (m: unknown) => void }).dispatch(msg);
    };

    const env = makeEnvelope({ sessionId: 's-i22r3-limit' });
    const msg = fakeUnitMsg(env, 3);
    dispatch(msg);

    await waitFor(() => store.records.has(env.commandId), 1_000);
    const state = store.records.get(env.commandId)!;
    expect(state.status).toBe('failed');
    expect(state.retryable).toBe(false);
    expect(state.error?.code).toBe('DLQ_MAX_DELIVER_EXCEEDED');
    expect(state.error?.message).toBe('max-deliver-exceeded');
    // 死信发布与 TERM 语义不变。
    expect(records).toHaveLength(1);
    expect(records[0]!.reason).toBe('max-deliver-exceeded');
    expect(msg.term).toHaveBeenCalledTimes(1);
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.nak).not.toHaveBeenCalled();
  });

  it('I22-r3 org-mismatch 入死信：KV 落 DLQ_ORG_MISMATCH 终态', async () => {
    const records: DlqRecord[] = [];
    const fakeDlq: DlqProducer = { publish: async (record) => { records.push(record); } };
    const fakeLimiter = { tryAcquire: () => true, release: () => undefined, maxPerOrg: 1 } as unknown as OrgLimiter;
    const store = new UnitFakeStore();
    const svc = new IdempotencyService(store);
    const env = makeEnvelope({ sessionId: 's-i22r3-org' });
    // 既有记录 orgId=org-a；本报文主题带 org-b，交叉核对不符。
    await svc.preProcess(env, 'org-a');

    const worker = new AgentdWorker(
      {
        natsUrl: 'local',
        streamName: 'DSH_TEST_I22R3',
        durableName: 'd-i22r3-org',
        maxInflight: 4,
        ackWaitBufferMs: ACK_WAIT_MS,
        handler: async () => ({ status: 'succeeded', retryable: false }),
      },
      { orgLimiter: fakeLimiter, dlq: fakeDlq, idempotency: svc },
    );
    const dispatch = (msg: unknown): void => {
      (worker as unknown as { dispatch: (m: unknown) => void }).dispatch(msg);
    };

    const msg = fakeUnitMsg(env, 3, 'org-b');
    dispatch(msg);

    await waitFor(() => {
      const r = store.records.get(env.commandId);
      return r !== undefined && r.status === 'failed';
    }, 1_000);
    const state = store.records.get(env.commandId)!;
    expect(state.retryable).toBe(false);
    expect(state.error?.code).toBe('DLQ_ORG_MISMATCH');
    expect(state.error?.message).toBe('org-mismatch');
    expect(records).toHaveLength(1);
    expect(records[0]!.reason).toBe('org-mismatch');
    expect(msg.term).toHaveBeenCalledTimes(1);
  });

  it('I22-r3 可重试失败且 max_deliver 用尽：死信把非终态升级为永久 failed/retryable=false', async () => {
    const records: DlqRecord[] = [];
    const fakeDlq: DlqProducer = { publish: async (record) => { records.push(record); } };
    const fakeLimiter = { tryAcquire: () => true, release: () => undefined, maxPerOrg: 1 } as unknown as OrgLimiter;
    const store = new UnitFakeStore();
    const svc = new IdempotencyService(store);
    const handler: CommandHandler = async () => ({
      status: 'failed',
      retryable: true,
      error: { code: 'ENGINE_5XX', message: 'boom' },
    });
    const worker = new AgentdWorker(
      {
        natsUrl: 'local',
        streamName: 'DSH_TEST_I22R3',
        durableName: 'd-i22r3-retry',
        maxInflight: 4,
        ackWaitBufferMs: ACK_WAIT_MS,
        handler,
      },
      { orgLimiter: fakeLimiter, dlq: fakeDlq, idempotency: svc },
    );
    const dispatch = (msg: unknown): void => {
      (worker as unknown as { dispatch: (m: unknown) => void }).dispatch(msg);
    };

    const env = makeEnvelope({ sessionId: 's-i22r3-retry' });
    const msg = fakeUnitMsg(env, 3);
    dispatch(msg);

    await waitFor(() => {
      const r = store.records.get(env.commandId);
      return r !== undefined && r.status === 'failed' && r.retryable === false;
    }, 1_000);
    const state = store.records.get(env.commandId)!;
    expect(state.error?.code).toBe('DLQ_MAX_DELIVER_EXCEEDED');
    expect(state.error?.message).toBe('max-deliver-exceeded');
    expect(records).toHaveLength(1);
    expect(records[0]!.reason).toBe('max-deliver-exceeded');
    // 其余投递照常 NAK；本帧用尽走死信后仍 NAK（既有语义不变）。
    expect(msg.nak).toHaveBeenCalled();
    expect(msg.term).not.toHaveBeenCalled();
  });

  it('I22 回归：org-a 释放后 org-b 照常消费、org-a 新命令补位进入', async () => {
    const tServer = await startLocalNatsServer();
    const tNc = await connect({ servers: tServer.url, waitOnFirstConnect: true, maxReconnectAttempts: 3 });
    const tJs = tNc.jetstream();
    const tJsm = await tNc.jetstreamManager();
    const cmdStream = 'DSH_TEST_I22_REG';
    await tJsm.streams.add({
      name: cmdStream,
      subjects: ['dsh.cmd.>'],
      retention: RetentionPolicy.Limits,
      storage: StorageType.Memory,
      max_msgs: 10_000,
      max_age: nanos(3_600_000),
      num_replicas: 1,
    });

    const events: Array<{ org: string; sid: string }> = [];
    let resolveBlocked!: () => void;
    const blocked = new Promise<void>((resolve) => {
      resolveBlocked = resolve;
    });
    const limiter = new OrgLimiter(1);
    const handler: CommandHandler = async (env) => {
      events.push({ org: env.orgId ?? '', sid: env.sessionId });
      if (env.sessionId === 's-i22-r1') await blocked;
      return { status: 'succeeded', retryable: false };
    };
    const worker = new AgentdWorker(
      { natsUrl: tServer.url, streamName: cmdStream, durableName: 'd-i22-reg', maxInflight: 4, ackWaitBufferMs: ACK_WAIT_MS, handler },
      { orgLimiter: limiter },
    );
    await worker.start();

    const codec = StringCodec();
    const publishOrg = async (org: string, env: CommandEnvelope): Promise<void> => {
      await tJs.publish(`dsh.cmd.${org}.${env.sessionId}.${env.verb}`, codec.encode(JSON.stringify(env)), {
        expect: { streamName: cmdStream },
      });
    };

    await publishOrg('org-a', makeEnvelope({ sessionId: 's-i22-r1' }));
    await waitFor(() => events.length === 1, 2_000);

    // org-b 不受 org-a 占用影响，照常消费。
    await publishOrg('org-b', makeEnvelope({ sessionId: 's-i22-r2' }));
    await waitFor(() => events.length === 2, 2_000);
    expect(events[1]?.org).toBe('org-b');

    // 放行在途 org-a；名额释放后新的 org-a 命令补位进入。
    resolveBlocked();
    await waitFor(() => worker.activeCount === 0, 3_000);
    await publishOrg('org-a', makeEnvelope({ sessionId: 's-i22-r3' }));
    await waitFor(() => events.length === 3, 3_000);
    expect(events[2]?.org).toBe('org-a');
    await waitFor(() => worker.activeCount === 0, 3_000);
    expect(limiter.count('org-a')).toBe(0);

    await worker.stop();
    await tNc.close();
    await tServer.stop();
  });
});
