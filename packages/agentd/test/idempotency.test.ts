/**
 * B33-I07 · 幂等 / 状态机纯单测（不连 NATS；内存假存储）。
 *
 * 覆盖判据：
 * - 判据 1：终态（succeeded / 永久 failed）回放不重跑；中间态可挂载在途；
 * - 判据 2：同 commandId 进程内单飞，后到者 attach；
 * - 判据 4：四态迁移、failed 带可读原因、可重试失败重投可续到终态、终态不被覆盖。
 */
import { describe, expect, it } from 'vitest';
import {
  IdempotencyService,
  dlqErrorCode,
  isTerminal,
  makeAcceptedRecord,
  toTerminalRecord,
  type CommandStateStore,
} from '../src/idempotency.js';
import type { CommandEnvelope, CommandOutcome, CommandStateRecord } from '../src/types.js';

function makeEnv(over: Partial<CommandEnvelope> = {}): CommandEnvelope {
  return {
    commandId: `cmd-i07-${Math.random().toString(36).slice(2, 10)}`,
    sessionId: 's-default',
    verb: 'turn',
    domain: 'business',
    type: 'command.turn',
    issuedAt: '2026-12-09T12:00:00.000Z',
    deadlineMs: 120_000,
    producer: 'platform-core',
    caller: { kind: 'rest', id: 'token:c7', scopes: ['session:write'] },
    traceId: 'trace-1',
    schemaVersion: '1.0',
    payload: { input: 'ping', presetId: 'dsh-default' },
    ...over,
  };
}

class FakeStore implements CommandStateStore {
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

const succeeded: CommandOutcome = { status: 'succeeded', retryable: false };
const permanentFailed: CommandOutcome = {
  status: 'failed',
  retryable: false,
  error: { code: 'SESSION_EVENTS_TRIMMED', message: 'events trimmed' },
};
const retryableFailed: CommandOutcome = {
  status: 'failed',
  retryable: true,
  error: { code: 'ENGINE_5XX', message: 'boom' },
};

describe('幂等判定（内存假存储）', () => {
  it('新命令登记 accepted，preProcess 返回 run', async () => {
    const store = new FakeStore();
    const svc = new IdempotencyService(store);
    const env = makeEnv();
    const decision = await svc.preProcess(env);
    expect(decision.kind).toBe('run');
    const record = store.records.get(env.commandId);
    expect(record?.status).toBe('accepted');
    expect(record?.attempt).toBe(1);
  });

  it('在途同 commandId 第二次到达 → attach，不另起执行', async () => {
    const store = new FakeStore();
    const svc = new IdempotencyService(store);
    const env = makeEnv();
    const first = await svc.preProcess(env);
    expect(first.kind).toBe('run');
    const second = await svc.preProcess(env);
    expect(second.kind).toBe('attach');
    if (second.kind === 'attach') expect(second.record.status).toBe('accepted');
  });

  it('既有 succeeded 终态 → replay，处理器不被再次调用', async () => {
    const store = new FakeStore();
    const svc = new IdempotencyService(store);
    const env = makeEnv();
    await svc.preProcess(env);
    await svc.markRunning(env, store.records.get(env.commandId)!);
    await svc.settle(env, succeeded, store.records.get(env.commandId)!);

    const replay = await svc.preProcess(env);
    expect(replay.kind).toBe('replay');
    if (replay.kind === 'replay') expect(replay.record.status).toBe('succeeded');
  });

  it('永久 failed 终态 → replay；可重试 failed 不是终态，可续跑', async () => {
    const store = new FakeStore();
    const svc = new IdempotencyService(store);
    const env = makeEnv();
    await svc.preProcess(env);
    await svc.markRunning(env, store.records.get(env.commandId)!);
    await svc.settle(env, permanentFailed, store.records.get(env.commandId)!);

    const permanent = await svc.preProcess(env);
    expect(permanent.kind).toBe('replay');

    // 可重试失败：落盘 failed + retryable=true，重投判定为 run（续到终态）。
    const store2 = new FakeStore();
    const svc2 = new IdempotencyService(store2);
    const env2 = makeEnv();
    await svc2.preProcess(env2);
    await svc2.markRunning(env2, store2.records.get(env2.commandId)!);
    await svc2.settle(env2, retryableFailed, store2.records.get(env2.commandId)!);
    const soft = store2.records.get(env2.commandId)!;
    expect(soft.status).toBe('failed');
    expect(soft.retryable).toBe(true);
    expect(isTerminal(soft)).toBe(false);
    // 真实流程在 settle 后 release 在途登记；释放后重投判定为接管续跑。
    svc2.release(env2.commandId);
    const resume = await svc2.preProcess(env2);
    expect(resume.kind).toBe('run');
  });

  it('状态迁移 accepted → running → succeeded；既有终态不被回写覆盖', async () => {
    const store = new FakeStore();
    const svc = new IdempotencyService(store);
    const env = makeEnv();
    await svc.preProcess(env);
    await svc.markRunning(env, store.records.get(env.commandId)!);
    expect(store.records.get(env.commandId)?.status).toBe('running');

    await svc.settle(env, succeeded, store.records.get(env.commandId)!);
    const done = store.records.get(env.commandId)!;
    expect(done.status).toBe('succeeded');
    expect(done.endedAt).not.toBeNull();

    // 再来一次永久失败：终态保护，仍保留 succeeded。
    await svc.settle(env, permanentFailed, done);
    expect(store.records.get(env.commandId)?.status).toBe('succeeded');
  });

  it('failed 记录带可读原因（code/message），resultRef 回填', async () => {
    const env = makeEnv();
    const accepted = makeAcceptedRecord(env);
    const terminal = toTerminalRecord(env, permanentFailed, accepted);
    expect(terminal.error?.code).toBe('SESSION_EVENTS_TRIMMED');
    expect(terminal.error?.message).toBe('events trimmed');
    expect(terminal.resultRef?.sessionId).toBe(env.sessionId);

    const withRef: CommandOutcome = {
      status: 'succeeded',
      retryable: false,
      resultRef: { sessionId: env.sessionId, lastSequence: 42 },
    };
    const ok = toTerminalRecord(env, withRef, accepted);
    expect(ok.resultRef?.lastSequence).toBe(42);
  });

  it('并发两条同 commandId：一条 run，另一条 attach（进程内单飞）', async () => {
    const store = new FakeStore();
    const svc = new IdempotencyService(store);
    const env = makeEnv();
    const [a, b] = await Promise.all([svc.preProcess(env), svc.preProcess(env)]);
    const kinds = [a.kind, b.kind].sort().join(',');
    expect(kinds).toBe('attach,run');
  });
});

describe('死信落定终态回写（B33-I22-r3）', () => {
  it('记录不存在时兜底落一条 failed/retryable=false，error 带死信原因', async () => {
    const store = new FakeStore();
    const svc = new IdempotencyService(store);
    const env = makeEnv();
    await svc.settleDlqTerminal(env, 'max-deliver-exceeded');
    const record = store.records.get(env.commandId)!;
    expect(record.status).toBe('failed');
    expect(record.retryable).toBe(false);
    expect(isTerminal(record)).toBe(true);
    expect(record.error?.code).toBe('DLQ_MAX_DELIVER_EXCEEDED');
    expect(record.error?.message).toBe('max-deliver-exceeded');
    expect(record.endedAt).not.toBeNull();
  });

  it('既有终态不被死信回写覆盖（终态保护）', async () => {
    const store = new FakeStore();
    const svc = new IdempotencyService(store);
    const env = makeEnv();
    await svc.preProcess(env);
    await svc.markRunning(env, store.records.get(env.commandId)!);
    await svc.settle(env, succeeded, store.records.get(env.commandId)!);

    await svc.settleDlqTerminal(env, 'org-mismatch');
    const record = store.records.get(env.commandId)!;
    expect(record.status).toBe('succeeded');
    expect(record.error).toBeNull();
  });

  it('可重试失败（非终态）被死信升级为永久 failed/retryable=false', async () => {
    const store = new FakeStore();
    const svc = new IdempotencyService(store);
    const env = makeEnv();
    await svc.preProcess(env);
    await svc.markRunning(env, store.records.get(env.commandId)!);
    await svc.settle(env, retryableFailed, store.records.get(env.commandId)!);
    const soft = store.records.get(env.commandId)!;
    expect(soft.status).toBe('failed');
    expect(soft.retryable).toBe(true);

    await svc.settleDlqTerminal(env, 'max-deliver-exceeded');
    const hard = store.records.get(env.commandId)!;
    expect(hard.status).toBe('failed');
    expect(hard.retryable).toBe(false);
    expect(isTerminal(hard)).toBe(true);
    expect(hard.error?.code).toBe('DLQ_MAX_DELIVER_EXCEEDED');
    expect(hard.error?.message).toBe('max-deliver-exceeded');
  });

  it('四条死信原因映射到约定错误码，message 保留 reason 原文', () => {
    expect(dlqErrorCode('invalid-subject')).toBe('DLQ_INVALID_SUBJECT');
    expect(dlqErrorCode('invalid-envelope')).toBe('DLQ_INVALID_ENVELOPE');
    expect(dlqErrorCode('org-mismatch')).toBe('DLQ_ORG_MISMATCH');
    expect(dlqErrorCode('max-deliver-exceeded')).toBe('DLQ_MAX_DELIVER_EXCEEDED');
  });
});
