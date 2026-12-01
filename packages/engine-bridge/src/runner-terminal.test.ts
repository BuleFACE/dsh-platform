import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { BridgeConfig, BridgeErrorEvent } from './types.js';
import type { CanonicalEventLike } from './events/store.js';
import { InMemoryEventStore } from './events/store.js';
import { EngineRunner, type TurnSink } from './runner.js';

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed: boolean;
  kill(signal?: NodeJS.Signals): boolean;
}

vi.mock('node:child_process', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  const { PassThrough: Stream } = await import('node:stream');
  return {
    spawn: () => {
      const child = Object.assign(new Emitter(), {
        stdout: new Stream(),
        stderr: new Stream(),
        stdin: new Stream(),
        exitCode: null,
        signalCode: null,
        killed: false,
      }) as unknown as FakeChild;
      child.kill = (signal?: NodeJS.Signals): boolean => {
        if (child.killed) return false;
        child.killed = true;
        child.signalCode = signal ?? 'SIGTERM';
        setImmediate(() => child.emit('close', null, child.signalCode));
        return true;
      };
      (globalThis as unknown as Record<string, unknown>).__dshFakeChild = child;
      return child;
    },
  };
});

function lastChild(): FakeChild {
  const child = (globalThis as unknown as Record<string, unknown>).__dshFakeChild;
  if (child === undefined) throw new Error('未捕获 fake child');
  return child as FakeChild;
}

interface RecordingSink {
  sink: TurnSink;
  errors: BridgeErrorEvent[];
  ended: Promise<void>;
}

function recordingSink(): RecordingSink {
  const errors: BridgeErrorEvent[] = [];
  let resolveEnded: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => {
    resolveEnded = resolve;
  });
  return {
    errors,
    ended,
    sink: {
      writeLine: () => undefined,
      end: () => resolveEnded(),
      endWithError: (event) => {
        errors.push(event);
        resolveEnded();
      },
    },
  };
}

interface Harness {
  runner: EngineRunner;
  store: InMemoryEventStore;
  sink: RecordingSink;
  child: FakeChild;
  runId: string;
}

function setup(failType?: string): Harness {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-runner-'));
  const config: BridgeConfig = {
    port: 0,
    allowInsecureLocal: true,
    patchPath: null,
    dshCommand: ['fake-dsh'],
    workspaceRoot,
    idleTimeoutMs: 30_000,
    maxBodyBytes: 1_048_576,
    exitWaitMs: 100,
    killWaitMs: 100,
    eventWaitMs: 2_000,
  };
  const store = new InMemoryEventStore();
  if (failType !== undefined) {
    const original = store.append.bind(store);
    vi.spyOn(store, 'append').mockImplementation((event) => {
      if (event.type === failType) {
        return Promise.reject(new Error(`injected ${event.type} failure`));
      }
      return original(event);
    });
  }
  const runner = new EngineRunner(config, undefined, undefined, store);
  runner.openSession({ sessionId: 's1' });
  const sink = recordingSink();
  const handle = runner.startTurn('s1', 'hello', sink.sink);
  return { runner, store, sink, child: lastChild(), runId: handle.runId };
}

function emit(child: FakeChild, value: unknown): void {
  child.stdout.write(`${JSON.stringify(value)}\n`);
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function exit(child: FakeChild, code: number): void {
  child.exitCode = code;
  child.signalCode = null;
  child.emit('close', code, null);
}

async function eventsOf(store: InMemoryEventStore): Promise<readonly CanonicalEventLike[]> {
  return store.replay('s1');
}

function ofType(events: readonly CanonicalEventLike[], type: string): CanonicalEventLike[] {
  return events.filter((event) => event.type === type);
}

describe('run 唯一终态与冲突语义', () => {
  it('error → final → exit 0：只保留 run.error，不补 run.finished', async () => {
    const { runner, store, sink, child, runId } = setup();
    emit(child, { type: 'error', code: 'E_BOOM', message: 'boom' });
    emit(child, { type: 'final', text: 'late final' });
    await flush();
    exit(child, 0);
    await sink.ended;

    const events = await eventsOf(store);
    expect(ofType(events, 'run.finished')).toHaveLength(0);
    const errors = ofType(events, 'run.error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.payload).toMatchObject({ code: 'E_BOOM', message: 'boom' });
    expect(runner.getRunState(runId)).toBe('failed');
  });

  it('final → error → exit 0：final 只是候选，最终仍只有 run.error', async () => {
    const { runner, store, sink, child, runId } = setup();
    emit(child, { type: 'final', text: 'looks done' });
    await flush();
    emit(child, { type: 'error', code: 'E_LATE', message: 'late error' });
    await flush();
    exit(child, 0);
    await sink.ended;

    const events = await eventsOf(store);
    expect(ofType(events, 'run.finished')).toHaveLength(0);
    expect(ofType(events, 'run.error')).toHaveLength(1);
    expect(runner.getRunState(runId)).toBe('failed');
  });

  it('error → exit code 0：异常终态不被退出码改写成 success', async () => {
    const { runner, store, sink, child, runId } = setup();
    emit(child, { type: 'status', phase: 'turn_end', reason: { kind: 'error', error: { code: 'E_STATUS', message: 'status error' } } });
    await flush();
    exit(child, 0);
    await sink.ended;

    const events = await eventsOf(store);
    expect(ofType(events, 'run.finished')).toHaveLength(0);
    expect(ofType(events, 'run.error')[0]?.payload).toMatchObject({ code: 'E_STATUS' });
    expect(runner.getRunState(runId)).toBe('failed');
  });

  it('final → cancel：只有 run.finished(cancelled)，不携带 success 文本', async () => {
    const { runner, store, sink, child, runId } = setup();
    emit(child, { type: 'final', text: 'not yet finished' });
    await flush();
    await runner.cancelSession('s1');
    await sink.ended;

    const events = await eventsOf(store);
    const types = events.map((event) => event.type);
    expect(types).toContain('run.cancel.requested');
    expect(types).not.toContain('run.cancel.accepted');
    const finished = ofType(events, 'run.finished');
    expect(finished).toHaveLength(1);
    expect(finished[0]?.payload).toMatchObject({ outcome: 'cancelled' });
    expect(finished[0]?.payload).not.toHaveProperty('text');
    expect(ofType(events, 'run.error')).toHaveLength(0);
    expect(types.filter((type) => type === 'run.finished' || type === 'run.error')).toHaveLength(1);
    expect(types.indexOf('run.cancel.requested')).toBeLessThan(types.indexOf('run.finished'));
    expect(runner.getRunState(runId)).toBe('finished');
    expect(child.signalCode).not.toBeNull();
  });

  it('error → cancel：cancel 不再追加 cancelled 终态', async () => {
    const { runner, store, sink, child, runId } = setup();
    emit(child, { type: 'error', code: 'E_FIRST', message: 'first error' });
    await flush();
    await runner.cancelSession('s1');
    await sink.ended;

    const events = await eventsOf(store);
    expect(ofType(events, 'run.error')).toHaveLength(1);
    expect(ofType(events, 'run.finished')).toHaveLength(0);
    expect(events.map((event) => event.type)).not.toContain('run.cancel.requested');
    expect(events.map((event) => event.type)).not.toContain('run.cancel.accepted');
    expect(runner.getRunState(runId)).toBe('failed');
  });

  it('cancel → error：cancel 先占用终态，后续 error 行被忽略', async () => {
    const { runner, store, sink, child, runId } = setup();
    const cancelling = runner.cancelSession('s1');
    emit(child, { type: 'error', code: 'E_AFTER_CANCEL', message: 'too late' });
    await flush();
    await cancelling;
    await sink.ended;

    const events = await eventsOf(store);
    expect(ofType(events, 'run.error')).toHaveLength(0);
    const finished = ofType(events, 'run.finished');
    expect(finished).toHaveLength(1);
    expect(finished[0]?.payload).toMatchObject({ outcome: 'cancelled' });
    expect(runner.getRunState(runId)).toBe('finished');
  });

  it('cancel + eventFailure：不伪造 cancelled，降级为唯一 run.error', async () => {
    const { runner, store, sink, runId } = setup('run.cancel.requested');
    await runner.cancelSession('s1');
    await sink.ended;

    const events = await eventsOf(store);
    expect(ofType(events, 'run.finished')).toHaveLength(0);
    const errors = ofType(events, 'run.error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.payload).toMatchObject({ code: 'EVENT_STORE_FAILURE' });
    expect(events.filter((event) => event.type === 'run.finished' || event.type === 'run.error')).toHaveLength(1);
    expect(sink.errors[0]?.code).toBe('EVENT_STORE_FAILURE');
    expect(runner.getRunState(runId)).toBe('failed');
  });

  it('非零退出：只落一个 run.error(ABNORMAL_EXIT)', async () => {
    const { runner, store, sink, child, runId } = setup();
    exit(child, 3);
    await sink.ended;

    const events = await eventsOf(store);
    expect(ofType(events, 'run.finished')).toHaveLength(0);
    expect(ofType(events, 'run.error')).toHaveLength(1);
    expect(ofType(events, 'run.error')[0]?.payload).toMatchObject({ code: 'ABNORMAL_EXIT' });
    expect(sink.errors[0]?.code).toBe('ABNORMAL_EXIT');
    expect(runner.getRunState(runId)).toBe('failed');
  });

  it('成功终态：run.finished 保留 final 文本且 sensitivity=sensitive', async () => {
    const { runner, store, sink, child, runId } = setup();
    emit(child, { type: 'final', text: 'all done' });
    await flush();
    exit(child, 0);
    await sink.ended;

    const events = await eventsOf(store);
    const finished = ofType(events, 'run.finished');
    expect(finished).toHaveLength(1);
    expect(finished[0]?.payload).toMatchObject({ outcome: 'finished', text: 'all done' });
    expect(finished[0]?.sensitivity).toBe('sensitive');
    expect(runner.getRunState(runId)).toBe('finished');
  });

  it('超长 final 文本经字段级截断后仍保留 outcome 与 sensitive', async () => {
    const { runner, store, sink, child, runId } = setup();
    emit(child, { type: 'final', text: 'v'.repeat(50_000) });
    await flush();
    exit(child, 0);
    await sink.ended;

    const finished = ofType(await eventsOf(store), 'run.finished')[0];
    expect(finished?.payload).toMatchObject({ outcome: 'finished', truncated: true });
    const payload = finished?.payload as { text?: string };
    expect(payload.text?.length).toBeLessThan(50_000);
    expect(runner.getRunState(runId)).toBe('finished');
  });
});

describe('canonical 事件失败阻断成功终态', () => {
  it('eventFailure + final：不带 run.finished，HTTP 侧收到 EVENT_STORE_FAILURE', async () => {
    const { runner, store, sink, child, runId } = setup('text.delta');
    emit(child, { type: 'text', text: 'will fail' });
    emit(child, { type: 'final', text: 'done' });
    await flush();
    exit(child, 0);
    await sink.ended;

    expect(sink.errors[0]?.code).toBe('EVENT_STORE_FAILURE');
    const events = await eventsOf(store);
    expect(ofType(events, 'run.finished')).toHaveLength(0);
    const errors = ofType(events, 'run.error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.payload).toMatchObject({ code: 'EVENT_STORE_FAILURE' });
    expect(runner.getRunState(runId)).toBe('failed');
  });

  it('run.finished append 失败：降级为 run.error，且 supervisor failed', async () => {
    const { runner, store, sink, child, runId } = setup('run.finished');
    emit(child, { type: 'final', text: 'done' });
    await flush();
    exit(child, 0);
    await sink.ended;

    expect(sink.errors[0]?.code).toBe('EVENT_STORE_FAILURE');
    const events = await eventsOf(store);
    expect(ofType(events, 'run.finished')).toHaveLength(0);
    const errors = ofType(events, 'run.error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.payload).toMatchObject({ code: 'EVENT_STORE_FAILURE' });
    expect(runner.getRunState(runId)).toBe('failed');
  });

  it('terminal run.error append 失败：不写 run.finished，HTTP 侧 EVENT_STORE_FAILURE', async () => {
    const { runner, store, sink, child, runId } = setup('run.error');
    emit(child, { type: 'error', code: 'E_BOOM', message: 'boom' });
    await flush();
    exit(child, 0);
    await sink.ended;

    expect(sink.errors[0]?.code).toBe('EVENT_STORE_FAILURE');
    const events = await eventsOf(store);
    expect(ofType(events, 'run.error')).toHaveLength(0);
    expect(ofType(events, 'run.finished')).toHaveLength(0);
    expect(runner.getRunState(runId)).toBe('failed');
  });
});
