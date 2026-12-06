import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { BridgeConfig, BridgePresetConfig } from './types.js';
import { EngineRunner } from './runner.js';
import { createServer } from './http-server.js';
import { LEGACY_HEADLESS_RUNTIME_ARGV, PresetChannel, resolveDriverEntry } from './preset.js';
import { parseEngineChannel } from './config.js';

const INTERNAL = 'preset-turn-token';

/** 假 base 引擎：记录 argv（用于证明「预设会话没有走 headless 通道」）。 */
const FAKE_DSH = `
import fs from 'node:fs';
const argvOut = process.env.FAKE_DSH_ARGV_OUT;
if (argvOut) fs.writeFileSync(argvOut, JSON.stringify(process.argv.slice(2)));
if (process.argv.includes('--version')) { console.log('0.2.1-test'); process.exit(0); }
console.log(JSON.stringify({ type: 'session', sessionId: 'headless-should-not-run', cwd: process.cwd() }));
console.log(JSON.stringify({ type: 'final', text: 'headless-fallback' }));
process.exit(0);
`;

/**
 * 假薄驱动：同时扮演 mount 与 turn 两种模式。
 * turn 模式吐出的行**逐字采用 headless `--json` 的原生词汇**（session/status/text/final），
 * 以此在桥侧证明「预设 turn 与 headless turn 共用同一套归一与 canonical 映射」。
 */
const FAKE_DRIVER = `
const args = process.argv.slice(2);
const get = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const mode = get('--mode') ?? 'mount';
const argvOut = process.env.FAKE_DRIVER_ARGV_OUT;
if (argvOut) fs.appendFileSync(argvOut, JSON.stringify({ mode, args }) + '\\n');

if (mode !== 'turn') {
  process.stdout.write(JSON.stringify({
    ok: true, mode: 'create', resolvedPresetId: get('--preset') ?? null,
    headerAgentPreset: get('--preset') ?? null, verifiedBy: 'header',
  }) + '\\n');
  process.exit(0);
}

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const input = Buffer.concat(chunks).toString('utf8').trim();
const sid = get('--session') ?? 'unknown';

if (process.env.FAKE_DRIVER_ERROR === '1') {
  process.stdout.write(JSON.stringify({ type: 'error', code: 'ENGINE_BOOM', message: '预设 turn 引擎内失败' }) + '\\n');
  process.stderr.write('dsh: ENGINE_BOOM\\n');
  process.exit(1);
}

const answer = \`[stub] history=1 echo: \${input}\`;
const lines = [
  { type: 'session', sessionId: sid, cwd: process.cwd() },
  { type: 'status', phase: 'turn_start', turn: 1 },
  { type: 'status', phase: 'step_start', turn: 1, step: 1 },
  { type: 'text', text: answer },
  { type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } },
  { type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } },
  { type: 'final', text: answer },
];
for (const l of lines) process.stdout.write(JSON.stringify(l) + '\\n');
process.exit(0);
`;
// 假驱动需要 fs（appendFileSync）；以 import 形式提供，保持与真实驱动同为 ESM。
const FAKE_DRIVER_SRC = `import fs from 'node:fs';\n${FAKE_DRIVER}`;

interface Handle {
  server: Server;
  base: string;
  runner: EngineRunner;
  dir: string;
  dshArgvOut: string;
  driverArgvOut: string;
}

function presetConfig(dir: string, over: Partial<BridgePresetConfig> = {}): BridgePresetConfig {
  return {
    enabled: true,
    runtimeDir: path.join(dir, 'runtime'),
    profile: 'e4min-nocontroller',
    home: path.join(dir, 'home'),
    driverEntry: path.join(dir, 'fake-preset-driver.mjs'),
    timeoutMs: 20_000,
    ...over,
  } as BridgePresetConfig;
}

async function startBridge(presetFor?: (dir: string) => BridgePresetConfig): Promise<Handle> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preset-turn-'));
  fs.writeFileSync(path.join(dir, 'fake-dsh.mjs'), FAKE_DSH, 'utf-8');
  fs.writeFileSync(path.join(dir, 'fake-preset-driver.mjs'), FAKE_DRIVER_SRC, 'utf-8');
  const preset = presetFor?.(dir);
  const dshArgvOut = path.join(dir, 'dsh-argv.log');
  const driverArgvOut = path.join(dir, 'driver-argv.log');
  const config: BridgeConfig = {
    port: 0,
    patchPath: null,
    dshCommand: [process.execPath, path.join(dir, 'fake-dsh.mjs')],
    workspaceRoot: path.join(dir, 'ws'),
    idleTimeoutMs: 10_000,
    maxBodyBytes: 1_048_576,
    internalToken: INTERNAL,
    preset,
  };
  const runner = new EngineRunner(config);
  await runner.init();
  const server = createServer(runner, config);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('listen 未拿到端口');
  return {
    server,
    base: `http://127.0.0.1:${addr.port}`,
    runner,
    dir,
    dshArgvOut,
    driverArgvOut,
  };
}

async function post(base: string, urlPath: string, body: unknown): Promise<{ status: number; text: string; json: unknown }> {
  const res = await fetch(`${base}${urlPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Internal-Token': INTERNAL },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

function ndjsonLines(text: string): Array<Record<string, unknown>> {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const handles: Handle[] = [];

afterAll(async () => {
  for (const handle of handles) {
    try {
      await handle.server.close();
    } catch {
      /* 纯函数用例的占位 handle 没有 server */
    }
    fs.rmSync(handle.dir, { recursive: true, force: true });
  }
});

describe('预设 turn 通道 · 分叉判定（纯函数）', () => {
  it('会话不带预设 → headless（既有路径，契约不变）', () => {
    const channel = new PresetChannel(undefined);
    const decision = channel.turnCommand({ sessionId: 's1', presetId: '', cwd: '/w', env: {} });
    expect(decision.kind).toBe('headless');
  });

  it('默认配置（两开关都不给）：无预设会话走 SDK 常驻宿主，决策不含 headless one-shot argv', () => {
    const channel = new PresetChannel(undefined, { channelMode: parseEngineChannel({}).mode });
    const decision = channel.turnCommand({ sessionId: 's1', presetId: '', cwd: '/w', env: {} });
    expect(decision.kind).toBe('sdk-host');
    // SDK 常驻路径不构造 legacy headless 段：无 `--profile headless`、无 `--json` one-shot 标记。
    expect(decision.kind).not.toBe('headless');
  });

  it('DSH_LEGACY_HEADLESS=1 回退：无预设会话回到 legacy headless，固定运行时参数与改造前逐字一致', () => {
    const channel = new PresetChannel(undefined, { channelMode: parseEngineChannel({ DSH_LEGACY_HEADLESS: '1' }).mode });
    const decision = channel.turnCommand({ sessionId: 's1', presetId: '', cwd: '/w', env: {} });
    expect(decision.kind).toBe('headless');
    // 改造前 legacy one-shot 固定运行时参数（期望值硬编码在本测试，不用被测代码自算；
    // runner.buildArgv 在其后追加 `--session-id` 与 `-`，完整 argv 顺序由 command-order.test.ts 钉死）。
    expect(LEGACY_HEADLESS_RUNTIME_ARGV).toEqual(['--profile', 'headless', '--json']);
  });

  it('组合优先级：两开关同时给 → legacy 显式回退覆盖 SDK；仅给 SDK 开关 → sdk-host', () => {
    const both = new PresetChannel(undefined, {
      channelMode: parseEngineChannel({ DSH_SDK_HOST_ENABLED: '1', DSH_LEGACY_HEADLESS: '1' }).mode,
    });
    expect(both.turnCommand({ sessionId: 's1', presetId: '', cwd: '/w', env: {} }).kind).toBe('headless');

    const sdkOnly = new PresetChannel(undefined, {
      channelMode: parseEngineChannel({ DSH_SDK_HOST_ENABLED: '1' }).mode,
    });
    expect(sdkOnly.turnCommand({ sessionId: 's1', presetId: '', cwd: '/w', env: {} }).kind).toBe('sdk-host');
  });

  it('SDK 模式下带预设会话：通道休眠仍 PRESET_TURN_UNAVAILABLE，不回退 headless', () => {
    const channel = new PresetChannel(undefined, { channelMode: 'sdk-host' });
    const decision = channel.turnCommand({ sessionId: 's1', presetId: 'standard', cwd: '/w', env: {} });
    expect(decision.kind).toBe('unavailable');
    if (decision.kind !== 'unavailable') return;
    expect(decision.code).toBe('PRESET_TURN_UNAVAILABLE');
  });

  it('带预设但通道休眠 → PRESET_TURN_UNAVAILABLE，且明说不回退 headless', () => {
    const channel = new PresetChannel(undefined);
    const decision = channel.turnCommand({ sessionId: 's1', presetId: 'standard', cwd: '/w', env: {} });
    expect(decision.kind).toBe('unavailable');
    if (decision.kind !== 'unavailable') return;
    expect(decision.code).toBe('PRESET_TURN_UNAVAILABLE');
    expect(decision.message).toContain('dsh-headless/lib/index.js:223');
  });

  it('带预设但通道未接线 → PRESET_TURN_UNWIRED', () => {
    const channel = new PresetChannel({
      enabled: true,
      runtimeDir: '',
      profile: '',
      home: '',
      driverEntry: '',
      timeoutMs: 1000,
    } as BridgePresetConfig);
    const decision = channel.turnCommand({ sessionId: 's1', presetId: 'standard', cwd: '/w', env: {} });
    expect(decision.kind).toBe('unavailable');
    if (decision.kind !== 'unavailable') return;
    expect(decision.code).toBe('PRESET_TURN_UNWIRED');
    expect(decision.message).toContain('DSH_RUNTIME_DIR');
  });

  it('非法预设 id → INVALID_PRESET_ID（argv 注入防线）', () => {
    const channel = new PresetChannel(presetConfig(os.tmpdir()));
    const decision = channel.turnCommand({ sessionId: 's1', presetId: '../evil;rm -rf /', cwd: '/w', env: {} });
    expect(decision.kind).toBe('unavailable');
    if (decision.kind !== 'unavailable') return;
    expect(decision.code).toBe('INVALID_PRESET_ID');
  });

  it('接线但驱动脚本不存在 → PRESET_DRIVER_MISSING（不 spawn 必然失败的命令）', () => {
    const channel = new PresetChannel(presetConfig(os.tmpdir(), { driverEntry: path.join(os.tmpdir(), 'nope-driver.mjs') }));
    const decision = channel.turnCommand({ sessionId: 's1', presetId: 'standard', cwd: '/w', env: {} });
    expect(decision.kind).toBe('unavailable');
    if (decision.kind !== 'unavailable') return;
    expect(decision.code).toBe('PRESET_DRIVER_MISSING');
  });

  it('接线完好 → preset 命令：turn 模式 + 恒 resume + 清空模型凭据 + 保留白名单 env', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preset-cmd-'));
    const driver = path.join(dir, 'fake-preset-driver.mjs');
    fs.writeFileSync(driver, FAKE_DRIVER_SRC, 'utf-8');
    handles.push({
      server: null as unknown as Server,
      base: '',
      runner: null as unknown as EngineRunner,
      dir,
      dshArgvOut: '',
      driverArgvOut: '',
    });
    const channel = new PresetChannel(presetConfig(dir, { driverEntry: driver }));
    const decision = channel.turnCommand({
      sessionId: 's-turn',
      presetId: 'standard',
      cwd: path.join(dir, 'ws'),
      env: { PATH: '/usr/bin', FOO: 'bar' },
    });
    expect(decision.kind).toBe('preset');
    if (decision.kind !== 'preset') return;
    const { file, argv, env } = decision.command;
    expect(file).toBe(process.execPath);
    expect(argv[0]).toBe(driver);
    expect(argv).toContain('--mode');
    expect(argv[argv.indexOf('--mode') + 1]).toBe('turn');
    expect(argv[argv.indexOf('--session') + 1]).toBe('s-turn');
    expect(argv[argv.indexOf('--preset') + 1]).toBe('standard');
    expect(argv).toContain('--resume');
    expect(argv[argv.indexOf('--cwd') + 1]).toBe(path.join(dir, 'ws'));
    expect(env.DEEPSEEK_API_KEY).toBe('');
    expect(env.DSH_TELEMETRY_DISABLED).toBe('1');
    expect(env.FOO).toBe('bar');
  });

  it('缺省驱动定位仍指向包内真实驱动', () => {
    const entry = resolveDriverEntry();
    expect(entry).toBeDefined();
    expect(entry?.endsWith(path.join('driver', 'preset-driver.mjs'))).toBe(true);
  });
});

describe('预设 turn 通道 · 桥内端到端（假驱动，契约同构）', () => {
  let bridge: Handle;

  beforeAll(async () => {
    bridge = await startBridge((dir) => presetConfig(dir));
    handles.push(bridge);
  });

  it('预设会话 turn：走薄驱动而非 headless，NDJSON 与 headless 词汇逐字同构', async () => {
    const opened = await post(bridge.base, '/v1/sessions', {
      sessionId: 'preset-turn-1',
      agentPreset: 'standard',
      env: { FAKE_DSH_ARGV_OUT: bridge.dshArgvOut, FAKE_DRIVER_ARGV_OUT: bridge.driverArgvOut },
    });
    expect(opened.status).toBe(200);
    const openedBody = opened.json as { agentPreset?: { status?: string } };
    expect(openedBody.agentPreset?.status).toBe('mounted');

    const turn = await post(bridge.base, '/v1/sessions/preset-turn-1/turns', { input: '第一轮：请回声这句话' });
    expect(turn.status).toBe(200);
    const lines = ndjsonLines(turn.text);
    const types = lines.map((line) => line.type);
    // 首行仍是 HTTP 层补的 bridge.session（与 headless 路径一致）
    expect(types[0]).toBe('bridge.session');
    expect(types).toContain('session');
    expect(types).toContain('text');
    expect(types).toContain('final');
    const finalLine = lines.find((line) => line.type === 'final') as { text: string };
    expect(finalLine.text).toContain('第一轮：请回声这句话');
    expect(turn.text).not.toContain('headless-fallback');

    // headless 通道未被触碰（假 base 引擎没有写下 argv）
    expect(fs.existsSync(bridge.dshArgvOut)).toBe(false);
    // 薄驱动确实以 turn 模式 + resume 被拉起
    const driverCalls = fs
      .readFileSync(bridge.driverArgvOut, 'utf-8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { mode: string; args: string[] });
    const turnCall = driverCalls.find((call) => call.mode === 'turn');
    expect(turnCall).toBeDefined();
    expect(turnCall?.args).toContain('--resume');
  });

  it('canonical 事件与 headless 路径同构：run.started → text.delta → run.finished', async () => {
    const events = await bridge.runner.replayEvents('preset-turn-1', -1);
    const types = events.map((event) => event.type);
    expect(types).toContain('run.started');
    expect(types).toContain('text.delta');
    expect(types).toContain('run.finished');
    expect(types).not.toContain('run.error');
  });

  it('第二轮续接：同一会话再次 turn 成功且事件序号递增', async () => {
    const before = (await bridge.runner.replayEvents('preset-turn-1', -1)).length;
    const turn = await post(bridge.base, '/v1/sessions/preset-turn-1/turns', { input: '第二轮：引用第一轮内容' });
    expect(turn.status).toBe(200);
    const lines = ndjsonLines(turn.text);
    const finalLine = lines.find((line) => line.type === 'final') as { text: string };
    expect(finalLine.text).toContain('第二轮：引用第一轮内容');
    const after = await bridge.runner.replayEvents('preset-turn-1', -1);
    expect(after.length).toBeGreaterThan(before);
    expect(after.map((event) => event.type)).toContain('run.finished');
  });

  it('驱动内失败：如实下发 error 终态，不回退 headless', async () => {
    const opened = await post(bridge.base, '/v1/sessions', {
      sessionId: 'preset-turn-err',
      agentPreset: 'standard',
      env: { FAKE_DRIVER_ERROR: '1', FAKE_DSH_ARGV_OUT: path.join(bridge.dir, 'dsh-argv-err.log') },
    });
    expect(opened.status).toBe(200);

    const turn = await post(bridge.base, '/v1/sessions/preset-turn-err/turns', { input: '触发引擎内失败' });
    expect(turn.status).toBe(200);
    const lines = ndjsonLines(turn.text);
    const errorLine = lines.find((line) => line.type === 'error') as { code?: string } | undefined;
    expect(errorLine?.code).toBe('ENGINE_BOOM');
    expect(turn.text).not.toContain('headless-fallback');
    expect(fs.existsSync(path.join(bridge.dir, 'dsh-argv-err.log'))).toBe(false);

    const events = await bridge.runner.replayEvents('preset-turn-err', -1);
    const types = events.map((event) => event.type);
    expect(types).toContain('run.error');
    expect(types).not.toContain('run.finished');
  });
});

describe('预设 turn 通道 · 休眠时带预设会话不静默回退', () => {
  let bridge: Handle;

  beforeAll(async () => {
    bridge = await startBridge(undefined);
    handles.push(bridge);
  });

  it('通道休眠 + 会话带预设 → turn 立即 error（PRESET_TURN_UNAVAILABLE），headless 未被拉起', async () => {
    const opened = await post(bridge.base, '/v1/sessions', {
      sessionId: 'preset-turn-dormant',
      agentPreset: 'standard',
      env: { FAKE_DSH_ARGV_OUT: path.join(bridge.dir, 'dsh-argv-dormant.log') },
    });
    expect(opened.status).toBe(200);
    expect((opened.json as { agentPreset?: unknown }).agentPreset).toBeUndefined();

    const turn = await post(bridge.base, '/v1/sessions/preset-turn-dormant/turns', { input: '休眠态一轮' });
    expect(turn.status).toBe(200);
    const lines = ndjsonLines(turn.text);
    const errorLine = lines.find((line) => line.type === 'error') as { code?: string; message?: string } | undefined;
    expect(errorLine?.code).toBe('PRESET_TURN_UNAVAILABLE');
    expect(errorLine?.message).toContain('不回退');
    expect(fs.existsSync(path.join(bridge.dir, 'dsh-argv-dormant.log'))).toBe(false);

    const events = await bridge.runner.replayEvents('preset-turn-dormant', -1);
    expect(events.map((event) => event.type)).toContain('run.error');
  });

  it('通道休眠 + 会话不带预设 → 仍走 headless（既有契约逐字不变）', async () => {
    const dshArgv = path.join(bridge.dir, 'dsh-argv-plain.log');
    const opened = await post(bridge.base, '/v1/sessions', {
      sessionId: 'plain-turn-1',
      env: { FAKE_DSH_ARGV_OUT: dshArgv },
    });
    expect(opened.status).toBe(200);
    const turn = await post(bridge.base, '/v1/sessions/plain-turn-1/turns', { input: '普通一轮' });
    expect(turn.status).toBe(200);
    expect(turn.text).toContain('headless-fallback');
    const argv = JSON.parse(fs.readFileSync(dshArgv, 'utf-8')) as string[];
    expect(argv).toContain('--profile');
    expect(argv).toContain('headless');
    expect(argv).toContain('--json');
  });
});
