import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SdkHost, type SdkChild, type SpawnFn } from './sdk-host.js';
import { EngineRunner, type TurnSink } from './runner.js';
import type { BridgeConfig, SessionRecord } from './types.js';
import type { PresetManifestResolver, PresetRenderBundle } from './runner.js';
import type { RenderPlugin } from './profile-render.js';

/**
 * B30-I13 · SDK 常驻通道桥接测试。
 *
 * 口径：不依赖真二进制；SdkHost 用注入假进程（PassThrough stdio），initialize / session/query
 * 由假进程自动应答；事件通知由测试经 `runner.feedSdkLine` 注入，断言 legacy NDJSON 同构、
 * 多会话复用引用计数、子智能体新行类型与隔离、失败路径（POOL_FULL / 崩溃退避 / 关闭收尾）。
 */
const SDK_POOL_PROFILE = 'sdk';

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
    if (child.killed) return false;
    child.killed = true;
    child.signalCode = 'SIGTERM';
    setImmediate(() => child.emit('close', null, 'SIGTERM'));
    return true;
  };
  return child;
}

/**
 * 默认预设渲染输入包：任意预设 id 都能渲染出合法 patch（供既有池复用用例走通主路径）。
 * 失败路径用例再注入自定义 resolver / 落盘目录。
 */
function makeBundle(
  presetId: string,
  overrides: Partial<{ model: string; plugins: RenderPlugin[] }> = {},
): PresetRenderBundle {
  return {
    preset: {
      presetId,
      name: `管家-${presetId}`,
      systemPrompt: '',
      model: overrides.model ?? 'echo-model',
      plugins: overrides.plugins ?? [],
    },
    org: { orgId: 'org-1', name: '演示组织', responsibilities: '平台运维' },
    routes: [{ route: 'echo', provider: 'echo', models: ['echo-model'] }],
  };
}

const defaultResolver: PresetManifestResolver = (presetId) => makeBundle(presetId);

interface Harness {
  host: SdkHost;
  runner: EngineRunner;
  children: FakeChild[];
  queryCount: { n: number };
  /** 每次 spawn 的 argv（B30-I18-rework：断言 `--profile` 与 `--patch` 槽位；闭包无 `--preset`）。 */
  argvs: string[][];
  workspaceRoot: string;
}

function makeHarness(
  options: {
    modelRoute?: string;
    maxProcesses?: number;
    resolveModelRoute?: (record: SessionRecord) => string;
    presetResolver?: PresetManifestResolver;
    presetPatchDir?: string;
  } = {},
): Harness {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-bridge-ws-'));
  const config: BridgeConfig = {
    port: 0,
    patchPath: null,
    dshCommand: ['dsh'],
    workspaceRoot,
    idleTimeoutMs: 5_000,
    maxBodyBytes: 1_048_576,
  };
  const runner = new EngineRunner(config);
  const children: FakeChild[] = [];
  const queryCount = { n: 0 };
  const argvs: string[][] = [];

  const spawn: SpawnFn = (_file, argv) => {
    argvs.push([...argv]);
    const child = makeFakeChild();
    let buf = '';
    child.stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id: string; method: string };
        if (msg.method === 'initialize') {
          child.stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { serverInfo: { name: 'fake-sdk', version: 'test' } },
            })}\n`,
          );
        } else if (msg.method === 'session/resume') {
          // B30-I27：续聊先 resume；既有用例按「会话已存在、resume 成功」应答。
          child.stdout.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { resumed: true } })}\n`,
          );
        } else if (msg.method === 'session/query') {
          queryCount.n += 1;
          child.stdout.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { kind: 'prompt', messageId: 'm1' } })}\n`,
          );
        }
      }
    });
    children.push(child);
    return child;
  };

  const host = new SdkHost({
    spawn,
    maxProcesses: options.maxProcesses,
    ensureProfileDir: () => undefined,
    materializeProfileDir: async () => undefined,
    onStdoutLine: (entry, line) => runner.feedSdkLine(entry, line),
    onStateChange: (entry, from, to) => runner.feedSdkStateChange(entry, from, to),
  });
  runner.attachSdkHost(host, {
    modelRoute: options.modelRoute ?? 'route-x',
    resolveModelRoute: options.resolveModelRoute,
    presetResolver: options.presetResolver ?? defaultResolver,
    presetPatchDir: options.presetPatchDir,
  });
  return { host, runner, children, queryCount, argvs, workspaceRoot };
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

/**
 * 提取 patch 产物的有效行（去掉注释 / 空行 / 行尾空白，保留缩进）。
 * 不依赖第三方 YAML 解析：用行级缩进与顶层 `- ` 结构做等价断言。
 */
function patchProductLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line.trim() !== '' && !line.trimStart().startsWith('#'));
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

describe('B30-I13 SDK 常驻通道桥接', () => {
  it('SDK 池键跟随 DSH_SDK_PROFILE，不被 DSH_PRESET_PROFILE 污染', async () => {
    const prevSdk = process.env.DSH_SDK_PROFILE;
    const prevPreset = process.env.DSH_PRESET_PROFILE;
    process.env.DSH_SDK_PROFILE = 'sdk-pool-key';
    process.env.DSH_PRESET_PROFILE = 'headless';
    try {
      const harness = makeHarness();
      const record = harness.runner.openSession({ sessionId: 'session-pool-key' });
      const { sink } = collectSink();
      harness.runner.startTurn(record.sessionId, 'hello', sink);

      await waitFor(() => harness.host.snapshot().length === 1);
      expect(harness.host.snapshot()[0]?.key.profile).toBe('sdk-pool-key');
    } finally {
      if (prevSdk === undefined) delete process.env.DSH_SDK_PROFILE;
      else process.env.DSH_SDK_PROFILE = prevSdk;
      if (prevPreset === undefined) delete process.env.DSH_PRESET_PROFILE;
      else process.env.DSH_PRESET_PROFILE = prevPreset;
    }
  });

  it('同 (profile, 路由) 两个并发会话复用同一进程，结束后引用计数归零', async () => {
    const harness = makeHarness();
    const { runner, host, children } = harness;

    const a = runner.openSession({ sessionId: 'session-a', agentPreset: 'preset-a' });
    const b = runner.openSession({ sessionId: 'session-b', agentPreset: 'preset-a' });
    const sinkA = collectSink();
    const sinkB = collectSink();
    runner.startTurn(a.sessionId, 'hello a', sinkA.sink);
    runner.startTurn(b.sessionId, 'hello b', sinkB.sink);

    await waitFor(() => harness.queryCount.n === 2);
    await waitFor(() => host.snapshot().length === 1 && host.snapshot()[0]?.refs === 2);
    expect(children).toHaveLength(1);

    const entry = host.get({ profile: SDK_POOL_PROFILE, preset: 'preset-a', modelRoute: 'route-x' });
    expect(entry).toBeDefined();
    harness.runner.feedSdkLine(entry!, eventLine(a.sessionId, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }));
    harness.runner.feedSdkLine(entry!, statusLine(a.sessionId, 'idle'));
    harness.runner.feedSdkLine(entry!, eventLine(b.sessionId, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }));
    harness.runner.feedSdkLine(entry!, statusLine(b.sessionId, 'idle'));

    await waitFor(() => (entry?.refs ?? -1) === 0);
    expect(children).toHaveLength(1);
  });

  it('不同模型路由落到不同常驻进程（池键含 route）', async () => {
    const harness = makeHarness({
      resolveModelRoute: (record) => (record.sessionId === 'session-a' ? 'route-a' : 'route-b'),
    });
    const { runner, host, children } = harness;

    const a = runner.openSession({ sessionId: 'session-a', agentPreset: 'preset-a' });
    const b = runner.openSession({ sessionId: 'session-b', agentPreset: 'preset-a' });
    const sinkA = collectSink();
    const sinkB = collectSink();
    runner.startTurn(a.sessionId, 'hello a', sinkA.sink);
    runner.startTurn(b.sessionId, 'hello b', sinkB.sink);

    await waitFor(() => harness.queryCount.n === 2);
    expect(children).toHaveLength(2);
    expect(host.snapshot()).toHaveLength(2);
    expect(new Set(host.snapshot().map((entry) => entry.key.modelRoute))).toEqual(
      new Set(['route-a', 'route-b']),
    );

    harness.runner.feedSdkLine(host.get({ profile: SDK_POOL_PROFILE, preset: 'preset-a', modelRoute: 'route-a' })!, eventLine(a.sessionId, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }));
    harness.runner.feedSdkLine(host.get({ profile: SDK_POOL_PROFILE, preset: 'preset-a', modelRoute: 'route-b' })!, eventLine(b.sessionId, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }));
    harness.runner.feedSdkLine(host.get({ profile: SDK_POOL_PROFILE, preset: 'preset-a', modelRoute: 'route-a' })!, statusLine(a.sessionId, 'idle'));
    harness.runner.feedSdkLine(host.get({ profile: SDK_POOL_PROFILE, preset: 'preset-a', modelRoute: 'route-b' })!, statusLine(b.sessionId, 'idle'));
    await waitFor(() => host.snapshot().every((entry) => entry.refs === 0));
  });

  it('事件桥同构：投影行序列与字段集合对齐 legacy headless 契约（快照断言）', async () => {
    const harness = makeHarness();
    const { runner, host } = harness;
    const record = runner.openSession({ sessionId: 'session-a', agentPreset: 'preset-a' });
    const { lines, sink } = collectSink();
    runner.startTurn(record.sessionId, 'hello', sink);

    await waitFor(() => harness.queryCount.n > 0);
    const entry = host.get({ profile: SDK_POOL_PROFILE, preset: 'preset-a', modelRoute: 'route-x' });
    expect(entry).toBeDefined();

    const events: Array<Record<string, unknown>> = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'reasoning', text: 'reasoning-1' }, { type: 'text', text: 'hello assistant' }] } },
      },
      { type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: '{"file_path":"/tmp/x"}' } },
      {
        type: 'tool/result',
        surfaceOp: 'append',
        data: { message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'ok' }] } },
      },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'final answer' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    for (const event of events) {
      harness.runner.feedSdkLine(entry!, eventLine(record.sessionId, event));
    }
    harness.runner.feedSdkLine(entry!, statusLine(record.sessionId, 'idle'));

    await waitFor(() => lines.some((line) => JSON.parse(line).type === 'final'));

    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsed.map((row) => row.type)).toEqual([
      'session',
      'status',
      'status',
      'thinking',
      'text',
      'tool_call',
      'tool_result',
      'text',
      'status',
      'final',
    ]);
    const toolCall = parsed.find((row) => row.type === 'tool_call') as Record<string, unknown>;
    expect(toolCall.callId).toBe('c1');
    expect(toolCall.tool).toBe('read');
    expect(toolCall.input).toEqual({ file_path: '/tmp/x' });
    const toolResult = parsed.find((row) => row.type === 'tool_result') as Record<string, unknown>;
    expect(toolResult.callId).toBe('c1');
    expect(toolResult.status).toBe('completed');
    expect(toolResult.result).toBe('ok');
    const final = parsed.find((row) => row.type === 'final') as Record<string, unknown>;
    expect(final.sessionId).toBe(record.sessionId);
    expect(final.text).toBe('final answer');
    expect(final.reason).toEqual({ kind: 'completed' });
  });

  it('子智能体事件作为新行类型透传；不打扰未订阅会话，老类型行不受影响', async () => {
    const harness = makeHarness();
    const { runner, host } = harness;
    const a = runner.openSession({ sessionId: 'session-a', agentPreset: 'preset-a' });
    const b = runner.openSession({ sessionId: 'session-b', agentPreset: 'preset-a' });
    const sinkA = collectSink();
    const sinkB = collectSink();
    runner.startTurn(a.sessionId, 'hello a', sinkA.sink);
    runner.startTurn(b.sessionId, 'hello b', sinkB.sink);
    await waitFor(() => harness.queryCount.n === 2);
    await waitFor(() => host.snapshot().length === 1 && host.snapshot()[0]?.refs === 2);
    const entry = host.get({ profile: SDK_POOL_PROFILE, preset: 'preset-a', modelRoute: 'route-x' });

    harness.runner.feedSdkLine(entry!, JSON.stringify({
      jsonrpc: '2.0',
      method: 'subagent.started',
      params: { parentSessionId: a.sessionId, childSessionId: 'sub-1' },
    }));
    harness.runner.feedSdkLine(entry!, JSON.stringify({
      jsonrpc: '2.0',
      method: 'subagent.finished',
      params: {
        provider: 'dsh-sdk',
        agentId: 'sub-1',
        parentSessionId: a.sessionId,
        childSessionId: 'sub-1',
        status: 'ok',
        stopReason: 'completed',
      },
    }));
    // 父会话收到子智能体行；兄弟会话零打扰。
    expect(sinkA.lines.some((line) => JSON.parse(line).type === 'subagent_started')).toBe(true);
    expect(sinkA.lines.some((line) => JSON.parse(line).type === 'subagent_finished')).toBe(true);
    expect(sinkB.lines.some((line) => line.includes('subagent'))).toBe(false);

    const started = sinkA.lines.map((line) => JSON.parse(line)).find((row) => row.type === 'subagent_started');
    expect(started).toMatchObject({ parentSessionId: a.sessionId, childSessionId: 'sub-1' });
    const finished = sinkA.lines.map((line) => JSON.parse(line)).find((row) => row.type === 'subagent_finished');
    expect(finished).toMatchObject({
      provider: 'dsh-sdk',
      agentId: 'sub-1',
      parentSessionId: a.sessionId,
      childSessionId: 'sub-1',
      status: 'ok',
      stopReason: 'completed',
    });

    harness.runner.feedSdkLine(entry!, statusLine(a.sessionId, 'idle'));
    harness.runner.feedSdkLine(entry!, statusLine(b.sessionId, 'idle'));
    await waitFor(() => (entry?.refs ?? -1) === 0);
  });

  it('池满拒绝：第二个组合 acquire 抛 POOL_FULL，turn 以错误行收尾', async () => {
    const harness = makeHarness({ maxProcesses: 1 });
    const { runner, host } = harness;
    const a = runner.openSession({ sessionId: 'session-a', agentPreset: 'preset-a' });
    const sinkA = collectSink();
    runner.startTurn(a.sessionId, 'hello a', sinkA.sink);
    await waitFor(() => host.snapshot().length === 1 && host.snapshot()[0]?.refs === 1);

    const b = runner.openSession({ sessionId: 'session-b', agentPreset: 'preset-b' });
    const sinkB = collectSink();
    runner.startTurn(b.sessionId, 'hello b', sinkB.sink);

    await waitFor(() => sinkB.lines.some((line) => JSON.parse(line).code === 'POOL_FULL'));
    const errLine = sinkB.lines.map((line) => JSON.parse(line)).find((row) => row.type === 'error');
    expect(errLine?.code).toBe('POOL_FULL');
  });

  it('进程崩溃退避重启：在途 turn 报错 ENGINE_LOST，会话登记保留，句柄已归还', async () => {
    const harness = makeHarness();
    const { runner, host } = harness;
    const a = runner.openSession({ sessionId: 'session-a', agentPreset: 'preset-a' });
    const sinkA = collectSink();
    runner.startTurn(a.sessionId, 'hello', sinkA.sink);
    await waitFor(() => host.snapshot().length === 1 && host.snapshot()[0]?.refs === 1);
    await waitFor(() => harness.queryCount.n > 0);
    const entry = host.get({ profile: SDK_POOL_PROFILE, preset: 'preset-a', modelRoute: 'route-x' });

    harness.runner.feedSdkStateChange(entry!, 'running', 'restarting');
    await waitFor(() => sinkA.lines.some((line) => JSON.parse(line).code === 'ENGINE_LOST'));
    expect(runner.getSession(a.sessionId)).toBeDefined();
    await waitFor(() => (entry?.refs ?? -1) === 0);
  });

  it('关闭桥：在途 SDK turn 以 BRIDGE_SHUTDOWN 收尾，进程池清空', async () => {
    const harness = makeHarness();
    const { runner, host } = harness;
    const a = runner.openSession({ sessionId: 'session-a', agentPreset: 'preset-a' });
    const sinkA = collectSink();
    runner.startTurn(a.sessionId, 'hello', sinkA.sink);
    await waitFor(() => host.snapshot().length === 1 && host.snapshot()[0]?.refs === 1);

    await runner.shutdownSdkHost();
    await waitFor(() => sinkA.lines.some((line) => JSON.parse(line).code === 'BRIDGE_SHUTDOWN'));
    expect(host.snapshot()).toHaveLength(0);
  });
});

/**
 * B30-I18-rework · 预设渲染成 patch，宿主只传 `--profile` + `--patch`。
 *
 * 闭包 CLI 没有 `--preset`（真机实测 `unknown option '--preset'`）。返工口径：
 * 渲染层把预设 manifest 单向渲染成 patch 文件，宿主 argv 只放内置 profile 名与 `--patch <产物>`；
 * 预设 id 仍进池键（一个常驻进程只挂一个预设，进程级事实不变）。
 */
describe('B30-I18-rework 预设 → patch 单向渲染', () => {
  function argvOf(harness: Harness): string[] {
    const argv = harness.argvs[0];
    expect(argv).toBeDefined();
    return argv as string[];
  }

  it('预设存在 → 产物文件真实生成、绝对路径进 --patch、行结构符合预期；argv 无 --preset', async () => {
    const harness = makeHarness();
    const { runner, host } = harness;
    const a = runner.openSession({ sessionId: 'session-i18', agentPreset: 'ps_demo' });
    const sink = collectSink();
    runner.startTurn(a.sessionId, 'hello', sink.sink);
    await waitFor(() => harness.queryCount.n > 0);

    const argv = argvOf(harness);
    expect(argv[argv.indexOf('--profile') + 1]).toBe('sdk');
    expect(argv).not.toContain('--preset');
    const patchIdx = argv.indexOf('--patch');
    expect(patchIdx).toBeGreaterThanOrEqual(0);
    const patchFile = argv[patchIdx + 1] as string;
    expect(path.isAbsolute(patchFile)).toBe(true);
    expect(fs.existsSync(patchFile)).toBe(true);
    const lines = patchProductLines(fs.readFileSync(patchFile, 'utf8'));
    // 顶层条目只有注册表启用覆盖行；空插件清单不产出 `- insert:` 块
    expect(lines[0]).toBe('- id: "agent-preset-registry"');
    expect(lines[1]).toBe('  disabled: false');
    expect(lines.some((line) => line.startsWith('- insert:'))).toBe(false);
    // 不回写预设声明行 / 默认模型选择行
    expect(lines.some((line) => line.includes('agent-default-model'))).toBe(false);
    expect(lines.some((line) => line.includes('dsh-agent-preset'))).toBe(false);
    expect(lines.some((line) => /^- id: "preset-/.test(line))).toBe(false);
    // 行缩进层级合法：顶层 `- ` 条目之外，子行必须缩进
    for (const line of lines) {
      if (line.startsWith('- ')) continue;
      expect(line.startsWith('  ')).toBe(true);
    }
    // 池键 preset 段保留：进程分组事实不变，预设 id 不参与 profile 槽
    expect(host.get({ profile: SDK_POOL_PROFILE, preset: 'ps_demo', modelRoute: 'route-x' })).toBeDefined();
    expect(host.get({ profile: 'ps_demo', modelRoute: 'route-x' })).toBeUndefined();
  });

  it('预设带 mcp-client 插件 → 产物 - insert: 行含 dsh-mcp-client 与 serverName', async () => {
    const resolver: PresetManifestResolver = (id) =>
      makeBundle(id, {
        plugins: [
          {
            name: 'docs-mcp',
            package: '@deepseek-ai/dsh-mcp-client',
            config: { transport: 'streamable-http', url: 'https://mcp.local/docs' },
          },
        ],
      });
    const harness = makeHarness({ presetResolver: resolver });
    const { runner } = harness;
    const a = runner.openSession({ sessionId: 'session-i18-mcp', agentPreset: 'ps_mcp' });
    const sink = collectSink();
    runner.startTurn(a.sessionId, 'hello', sink.sink);
    await waitFor(() => harness.queryCount.n > 0);

    const argv = argvOf(harness);
    const patchFile = argv[argv.indexOf('--patch') + 1] as string;
    const text = fs.readFileSync(patchFile, 'utf8');
    expect(text).toContain('- insert:');
    expect(text).toContain('@deepseek-ai/dsh-mcp-client');
    expect(text).toContain('serverName: "docs-mcp"');
    expect(text).not.toContain('mcp-manager');
    expect(text).not.toContain('servers:');
    const lines = patchProductLines(text);
    // 注册表覆盖行在 `- insert:` 块之前
    expect(lines[0]).toBe('- id: "agent-preset-registry"');
    const insertIdx = lines.findIndex((line) => line === '- insert:');
    expect(insertIdx).toBeGreaterThanOrEqual(0);
    // insert 子行缩进层级：`    - id:` / `      name:` / `      config:` / `        serverName:`
    expect(lines[insertIdx + 1]).toBe('    - id: "mcp-docs-mcp"');
    expect(lines[insertIdx + 2]).toBe('      name: "@deepseek-ai/dsh-mcp-client"');
    expect(lines[insertIdx + 3]).toBe('      config:');
    expect(lines[insertIdx + 4]).toBe('        serverName: "docs-mcp"');
  });

  it('会话不带预设 → 不产生 --patch，也无 --preset，--profile 为 SDK profile（sdk）', async () => {
    const harness = makeHarness();
    const { runner } = harness;
    const a = runner.openSession({ sessionId: 'session-i18-none' });
    const sink = collectSink();
    runner.startTurn(a.sessionId, 'hello', sink.sink);
    await waitFor(() => harness.queryCount.n > 0);

    const argv = argvOf(harness);
    expect(argv[argv.indexOf('--profile') + 1]).toBe('sdk');
    expect(argv).not.toContain('--preset');
    expect(argv).not.toContain('--patch');
  });

  it('池键 profile 段可经装配参数覆盖；argv --profile 固定 SDK profile（与池键分离）', async () => {
    const harness = makeHarness();
    const { runner, host } = harness;
    runner.attachSdkHost(host, {
      modelRoute: 'route-x',
      profile: 'headless-safe',
      presetResolver: defaultResolver,
    });
    const a = runner.openSession({ sessionId: 'session-i18-profile', agentPreset: 'preset-7' });
    const sink = collectSink();
    runner.startTurn(a.sessionId, 'hello', sink.sink);
    await waitFor(() => harness.queryCount.n > 0);

    const argv = argvOf(harness);
    expect(argv[argv.indexOf('--profile') + 1]).toBe('sdk');
    expect(host.get({ profile: 'headless-safe', preset: 'preset-7', modelRoute: 'route-x' })).toBeDefined();
    expect(argv).not.toContain('--preset');
    const patchIdx = argv.indexOf('--patch');
    expect(patchIdx).toBeGreaterThanOrEqual(0);
    expect(fs.existsSync(argv[patchIdx + 1] as string)).toBe(true);
  });

  it('预设不存在（解析器返回 undefined）→ PRESET_NOT_FOUND 错误终态，不起进程、不静默跑无预设', async () => {
    const harness = makeHarness({ presetResolver: () => undefined });
    const { runner, host, children } = harness;
    const a = runner.openSession({ sessionId: 'session-i18-miss', agentPreset: 'ps_missing' });
    const sink = collectSink();
    runner.startTurn(a.sessionId, 'hello', sink.sink);
    await waitFor(() => sink.lines.some((line) => JSON.parse(line).code === 'PRESET_NOT_FOUND'));
    expect(children).toHaveLength(0);
    expect(host.snapshot()).toHaveLength(0);
  });

  it('渲染失败（模型不在路由表）→ PRESET_RENDER_FAILED 错误终态，不静默回退无预设', async () => {
    const resolver: PresetManifestResolver = (id) => makeBundle(id, { model: 'unknown-model' });
    const harness = makeHarness({ presetResolver: resolver });
    const { runner, host, children } = harness;
    const a = runner.openSession({ sessionId: 'session-i18-render', agentPreset: 'ps_bad' });
    const sink = collectSink();
    runner.startTurn(a.sessionId, 'hello', sink.sink);
    await waitFor(() => sink.lines.some((line) => JSON.parse(line).code === 'PRESET_RENDER_FAILED'));
    expect(children).toHaveLength(0);
    expect(host.snapshot()).toHaveLength(0);
  });

  it('patch 落盘失败（目录被既有文件占用）→ PRESET_PATCH_WRITE_FAILED 错误终态', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-bridge-writefail-'));
    const blocker = path.join(ws, 'blocker');
    fs.writeFileSync(blocker, 'occupied');
    const harness = makeHarness({ presetPatchDir: path.join(blocker, 'sub') });
    const { runner, host, children } = harness;
    const a = runner.openSession({ sessionId: 'session-i18-write', agentPreset: 'ps_write' });
    const sink = collectSink();
    runner.startTurn(a.sessionId, 'hello', sink.sink);
    await waitFor(() => sink.lines.some((line) => JSON.parse(line).code === 'PRESET_PATCH_WRITE_FAILED'));
    expect(children).toHaveLength(0);
    expect(host.snapshot()).toHaveLength(0);
  });
});
