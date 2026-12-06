import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SdkHost, type SdkChild, type SpawnFn } from './sdk-host.js';
import { EngineRunner, type TurnSink } from './runner.js';
import type { BridgeConfig } from './types.js';
import { ECHO_PROVIDER, EchoAdapter, createEchoAdapter } from '../driver/llm-echo.mjs';

/**
 * B30-I27 · 回声适配器 + 续聊先 resume。
 *
 * 口径：不依赖真二进制；SdkHost 注入假进程（PassThrough stdio），记录 RPC 方法与参数序列。
 * 覆盖：
 * - 握手 provider 选择（`DSH_ECHO_PROVIDER=1 → dsh-echo`，否则 `DSH_SDK_PROVIDER`，缺省 deepseek-official）；
 * - 续聊先 `session/resume`：存在 → resume 成功再 query；`not found` → 回落新建路径；
 *   其他错误 → RESUME_FAILED 且不发 query；绝不对已存在会话直 query；
 * - 回声适配器：跳过 `<system-reminder>` user 消息，回声最后一条真实输入，输出带 `history=<n>`。
 */

type ResumeBehavior = 'ok' | 'not-found' | 'already-open' | 'error';

interface RpcCall {
  method: string;
  params: Record<string, unknown>;
}

interface Harness {
  host: SdkHost;
  runner: EngineRunner;
  calls: RpcCall[];
  queryCount: { n: number };
}

interface FakeChild extends SdkChild {
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly stdin: PassThrough;
  close(code: number | null, signal?: NodeJS.Signals | null): void;
}

function makeFakeChild(): FakeChild {
  const emitter = new EventEmitter();
  const child = Object.assign(emitter, {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
  }) as FakeChild;
  child.close = (code: number | null, signal: NodeJS.Signals | null = null): void => {
    child.exitCode = code;
    child.signalCode = signal;
    setImmediate(() => child.emit('close', code, signal));
  };
  child.kill = (): boolean => {
    child.killed = true;
    return false;
  };
  return child;
}

function makeHarness(resume: ResumeBehavior): Harness {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'i27-ws-'));
  const config: BridgeConfig = {
    port: 0,
    patchPath: null,
    dshCommand: ['dsh'],
    workspaceRoot,
    idleTimeoutMs: 5_000,
    maxBodyBytes: 1_048_576,
  };
  const runner = new EngineRunner(config);
  const calls: RpcCall[] = [];
  const queryCount = { n: 0 };

  const spawn: SpawnFn = (_file, _argv) => {
    const child = makeFakeChild();
    let buf = '';
    child.stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as {
          id: string;
          method: string;
          params: Record<string, unknown>;
        };
        calls.push({ method: msg.method, params: msg.params ?? {} });
        if (msg.method === 'initialize') {
          child.stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { serverInfo: { name: 'fake-sdk', version: 'test' } },
            })}\n`,
          );
        } else if (msg.method === 'session/resume') {
          if (resume === 'not-found') {
            child.stdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32603, message: `session "${msg.params.sessionId}" not found` },
              })}\n`,
            );
          } else if (resume === 'already-open') {
            // 真机闭包语义：会话已在本常驻进程打开 / 打开中。
            child.stdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: {
                  code: -32603,
                  message: `SDK session is already open or opening: ${msg.params.sessionId}`,
                },
              })}\n`,
            );
          } else if (resume === 'error') {
            child.stdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32603, message: 'EACCES: session store permission denied' },
              })}\n`,
            );
          } else {
            child.stdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { resumed: true } })}\n`,
            );
          }
        } else if (msg.method === 'session/query') {
          queryCount.n += 1;
          child.stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { kind: 'prompt', messageId: 'm1' },
            })}\n`,
          );
        }
      }
    });
    return child;
  };

  const host = new SdkHost({
    spawn,
    materializeProfileDir: async () => undefined,
    onStdoutLine: (entry, line) => runner.feedSdkLine(entry, line),
    onStateChange: (entry, from, to) => runner.feedSdkStateChange(entry, from, to),
  });
  runner.attachSdkHost(host, { modelRoute: 'route-x' });
  return { host, runner, calls, queryCount };
}

function collectSink(): { lines: string[]; sink: TurnSink } {
  const lines: string[] = [];
  const sink: TurnSink = {
    writeLine: (line) => lines.push(line),
    endWithError: (event) => lines.push(JSON.stringify(event)),
    end: () => undefined,
  };
  return { lines, sink };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

async function waitFor(condition: () => boolean, tries = 40): Promise<void> {
  for (let i = 0; i < tries; i += 1) {
    if (condition()) return;
    await tick();
  }
  throw new Error('waitFor 超时');
}

function eventLine(sessionId: string, event: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { sessionId, event } });
}

function statusLine(sessionId: string, status: 'idle' | 'running'): string {
  return JSON.stringify({ jsonrpc: '2.0', method: 'session.status', params: { sessionId, status } });
}

/** 结束在途 turn，释放进程引用，避免残留句柄影响后续用例。 */
function finishTurn(harness: Harness, sessionId: string): void {
  const entry = harness.host.snapshot()[0];
  if (entry === undefined) return;
  harness.runner.feedSdkLine(
    entry,
    eventLine(sessionId, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
  );
  harness.runner.feedSdkLine(entry, statusLine(sessionId, 'idle'));
}

describe('B30-I27 续聊先 resume（SDK 常驻通道握手）', () => {
  it('resume 优先：会话存在先 session/resume，成功后再 session/query，不对已存在会话直 query', async () => {
    const harness = makeHarness('ok');
    const record = harness.runner.openSession({ sessionId: 's-resume-ok' });
    const { sink } = collectSink();
    harness.runner.startTurn(record.sessionId, 'hello', sink);

    await waitFor(() => harness.queryCount.n === 1);
    const methods = harness.calls.map((call) => call.method);
    expect(methods[0]).toBe('initialize');
    expect(methods[1]).toBe('session/resume');
    expect(methods[2]).toBe('session/query');
    const resumeCall = harness.calls.find((call) => call.method === 'session/resume');
    expect(resumeCall?.params.sessionId).toBe(record.sessionId);
    expect(harness.queryCount.n).toBe(1);

    finishTurn(harness, record.sessionId);
  });

  it('resume 优先：resume 回 not found 时回落新建路径，session/query 只发一次', async () => {
    const harness = makeHarness('not-found');
    const record = harness.runner.openSession({ sessionId: 's-not-found' });
    const { sink } = collectSink();
    harness.runner.startTurn(record.sessionId, 'hello', sink);

    await waitFor(() => harness.queryCount.n === 1);
    const methods = harness.calls.map((call) => call.method);
    const resumeIndex = methods.indexOf('session/resume');
    expect(resumeIndex).toBeGreaterThanOrEqual(0);
    expect(methods[resumeIndex + 1]).toBe('session/query');
    expect(harness.queryCount.n).toBe(1);

    finishTurn(harness, record.sessionId);
  });

  it('resume 幂等：同进程第 2 轮 resume 回 already open or opening → 不 RESUME_FAILED，后续 query 正常', async () => {
    const harness = makeHarness('already-open');
    const record = harness.runner.openSession({ sessionId: 's-already-open' });

    const sink1 = collectSink();
    harness.runner.startTurn(record.sessionId, '第一轮', sink1.sink);
    await waitFor(() => harness.queryCount.n === 1);
    finishTurn(harness, record.sessionId);

    const sink2 = collectSink();
    harness.runner.startTurn(record.sessionId, '第二轮', sink2.sink);
    await waitFor(() => harness.queryCount.n === 2);

    const allLines = [...sink1.lines, ...sink2.lines];
    expect(allLines.some((line) => JSON.parse(line).code === 'RESUME_FAILED')).toBe(false);
    expect(harness.queryCount.n).toBe(2);
    expect(harness.calls.filter((call) => call.method === 'session/resume')).toHaveLength(2);
  });

  it('resume 优先：非 not found、非 already open 错误（EACCES）→ RESUME_FAILED，不发 session/query', async () => {
    const harness = makeHarness('error');
    const record = harness.runner.openSession({ sessionId: 's-resume-error' });
    const { lines, sink } = collectSink();
    harness.runner.startTurn(record.sessionId, 'hello', sink);

    await waitFor(() => lines.some((line) => JSON.parse(line).code === 'RESUME_FAILED'));
    expect(harness.queryCount.n).toBe(0);
    expect(harness.calls.some((call) => call.method === 'session/query')).toBe(false);
  });
});

describe('B30-I27 握手 provider 选择', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('DSH_ECHO_PROVIDER=1 → initialize provider 为 dsh-echo', async () => {
    vi.stubEnv('DSH_ECHO_PROVIDER', '1');
    vi.stubEnv('DSH_SDK_PROVIDER', '');
    const harness = makeHarness('ok');
    const record = harness.runner.openSession({ sessionId: 's-provider-echo' });
    const { sink } = collectSink();
    harness.runner.startTurn(record.sessionId, 'hi', sink);

    await waitFor(() => harness.queryCount.n === 1);
    const init = harness.calls.find((call) => call.method === 'initialize');
    expect(init?.params.provider).toBe('dsh-echo');

    finishTurn(harness, record.sessionId);
  });

  it('未开回声档 → 取 DSH_SDK_PROVIDER', async () => {
    vi.stubEnv('DSH_SDK_PROVIDER', 'custom-provider');
    const harness = makeHarness('ok');
    const record = harness.runner.openSession({ sessionId: 's-provider-custom' });
    const { sink } = collectSink();
    harness.runner.startTurn(record.sessionId, 'hi', sink);

    await waitFor(() => harness.queryCount.n === 1);
    const init = harness.calls.find((call) => call.method === 'initialize');
    expect(init?.params.provider).toBe('custom-provider');

    finishTurn(harness, record.sessionId);
  });

  it('两 env 均未设 → 缺省 deepseek-official', async () => {
    const harness = makeHarness('ok');
    const record = harness.runner.openSession({ sessionId: 's-provider-default' });
    const { sink } = collectSink();
    harness.runner.startTurn(record.sessionId, 'hi', sink);

    await waitFor(() => harness.queryCount.n === 1);
    const init = harness.calls.find((call) => call.method === 'initialize');
    expect(init?.params.provider).toBe('deepseek-official');

    finishTurn(harness, record.sessionId);
  });
});

describe('B30-I27 回声适配器 driver/llm-echo.mjs', () => {
  it('跳过 system-reminder：回声取最后一条真实用户输入，history 按消息总数计', async () => {
    const Adapter = createEchoAdapter(class FakeBase {});
    const adapter = new Adapter();
    const messages = [
      { role: 'user', content: '<system-reminder>内部注入提示，不应被回声</system-reminder>' },
      { role: 'user', content: '真话' },
    ];
    const frames: unknown[] = [];
    for await (const frame of adapter.stream({ messages })) frames.push(frame);
    const text = frames
      .filter((frame): frame is { type: string; text: string } =>
        typeof frame === 'object' && frame !== null && (frame as { type?: string }).type === 'text-delta',
      )
      .map((frame) => frame.text)
      .join('');
    expect(text).toContain('真话');
    expect(text).toContain('history=2');
    expect(text).not.toContain('内部注入提示');
  });

  it('模块导出含 provider 标识与适配器类；裸 EchoAdapter 出流同样回声', async () => {
    expect(ECHO_PROVIDER).toBe('dsh-echo');
    expect(typeof EchoAdapter).toBe('function');
    const adapter = new EchoAdapter();
    const frames: unknown[] = [];
    for await (const frame of adapter.stream({ messages: [{ role: 'user', content: '你好' }] })) {
      frames.push(frame);
    }
    const text = frames
      .filter((frame): frame is { type: string; text: string } =>
        typeof frame === 'object' && frame !== null && (frame as { type?: string }).type === 'text-delta',
      )
      .map((frame) => frame.text)
      .join('');
    expect(text).toContain('你好');
    expect(text).toContain('history=1');
  });
});
