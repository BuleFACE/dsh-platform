import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { BridgeConfig, BridgePresetConfig, PresetMountOutcome, PresetRequest } from './types.js';
import { EngineRunner } from './runner.js';
import { createServer } from './http-server.js';
import { loadConfig } from './config.js';
import {
  PRESET_ID_RE,
  PresetChannel,
  createDriverPresetClient,
  parseDriverResult,
  resolveDriverEntry,
  type ChildLike,
  type PresetClient,
  type SpawnLike,
} from './preset.js';

const INTERNAL = 'preset-probe-token';

function presetConfig(overrides: Partial<BridgePresetConfig> = {}): BridgePresetConfig {
  return {
    enabled: true,
    runtimeDir: '/opt/runtime/dsh',
    profile: 'e4min-nocontroller',
    home: '',
    driverEntry: '',
    timeoutMs: 1_000,
    ...overrides,
  };
}

interface FakeChildHandle {
  child: ChildLike;
  stdoutText: (chunk: string) => void;
  stderrText: (chunk: string) => void;
  closeWith: (code: number | null) => void;
  failWith: (error: Error) => void;
  killSignals: string[];
}

/** 假子进程：只实现预设通道用到的最小面（stdout/stderr/error/close/kill）。 */
function createFakeChild(): FakeChildHandle {
  const outListeners: Array<(chunk: Buffer | string) => void> = [];
  const errListeners: Array<(chunk: Buffer | string) => void> = [];
  const errorListeners: Array<(error: Error) => void> = [];
  const closeListeners: Array<(code: number | null) => void> = [];
  const killSignals: string[] = [];
  const child = {
    stdout: {
      on: (_event: string, listener: (chunk: Buffer | string) => void) => {
        outListeners.push(listener);
      },
    },
    stderr: {
      on: (_event: string, listener: (chunk: Buffer | string) => void) => {
        errListeners.push(listener);
      },
    },
    on: (event: string, listener: (arg: never) => void) => {
      if (event === 'error') errorListeners.push(listener as unknown as (error: Error) => void);
      else closeListeners.push(listener as unknown as (code: number | null) => void);
    },
    kill: (signal?: string) => {
      killSignals.push(signal ?? 'SIGTERM');
    },
  } as unknown as ChildLike;
  return {
    child,
    stdoutText: (chunk) => {
      for (const listener of outListeners) listener(chunk);
    },
    stderrText: (chunk) => {
      for (const listener of errListeners) listener(chunk);
    },
    closeWith: (code) => {
      for (const listener of closeListeners) listener(code);
    },
    failWith: (error) => {
      for (const listener of errorListeners) listener(error);
    },
    killSignals,
  };
}

interface SpawnRecord {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  handle: FakeChildHandle;
}

function createFakeSpawn(): { spawnImpl: SpawnLike; calls: SpawnRecord[] } {
  const calls: SpawnRecord[] = [];
  const spawnImpl: SpawnLike = (command, args, options) => {
    const handle = createFakeChild();
    calls.push({ command, args, env: options.env, handle });
    return handle.child;
  };
  return { spawnImpl, calls };
}

function fakeClient(outcome: PresetMountOutcome, sink?: PresetRequest[]): PresetClient {
  return {
    kind: 'fake',
    async mount(request: PresetRequest): Promise<PresetMountOutcome> {
      sink?.push(request);
      return outcome;
    },
  };
}

const servers: Server[] = [];
const tempDirs: string[] = [];

async function startBridge(preset?: BridgePresetConfig): Promise<{ base: string; runner: EngineRunner }> {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-preset-'));
  tempDirs.push(workspaceRoot);
  const config: BridgeConfig = {
    port: 0,
    patchPath: null,
    dshCommand: ['dsh'],
    workspaceRoot,
    idleTimeoutMs: 1_000,
    maxBodyBytes: 1_048_576,
    internalToken: INTERNAL,
    ...(preset === undefined ? {} : { preset }),
  };
  const runner = new EngineRunner(config);
  const server = createServer(runner, config);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('listen 未拿到端口');
  servers.push(server);
  return { base: `http://127.0.0.1:${addr.port}`, runner };
}

async function post(base: string, urlPath: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const res = await fetch(`${base}${urlPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Internal-Token': INTERNAL },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = text === '' ? null : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

afterAll(async () => {
  for (const server of servers) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('预设通道配置解析（dormant 缺省关）', () => {
  it('缺省休眠：enabled=false，超时回退 60000ms，路径字段为空串', () => {
    const cfg = loadConfig({ DSH_INTERNAL_TOKEN: INTERNAL } as unknown as NodeJS.ProcessEnv);
    expect(cfg.preset?.enabled).toBe(false);
    expect(cfg.preset?.timeoutMs).toBe(60_000);
    expect(cfg.preset?.runtimeDir).toBe('');
    expect(cfg.preset?.profile).toBe('');
  });

  it('DSH_PRESET_ENABLED=true/1/on 均启用，字段去空白', () => {
    for (const raw of ['true', '1', 'on', 'TRUE']) {
      const cfg = loadConfig({
        DSH_PRESET_ENABLED: raw,
        DSH_RUNTIME_DIR: '  /opt/runtime/dsh  ',
        DSH_PRESET_PROFILE: ' e4min ',
        DSH_PRESET_HOME: ' /opt/dsh-home ',
        DSH_PRESET_TIMEOUT_MS: '1500',
      } as unknown as NodeJS.ProcessEnv);
      expect(cfg.preset?.enabled).toBe(true);
      expect(cfg.preset?.runtimeDir).toBe('/opt/runtime/dsh');
      expect(cfg.preset?.profile).toBe('e4min');
      expect(cfg.preset?.home).toBe('/opt/dsh-home');
      expect(cfg.preset?.timeoutMs).toBe(1_500);
    }
  });

  it('非法超时值 fail-closed 抛错（与包内 readPositiveInt 既有口径一致，不静默降级）', () => {
    expect(() =>
      loadConfig({
        DSH_PRESET_ENABLED: 'true',
        DSH_PRESET_TIMEOUT_MS: 'abc',
      } as unknown as NodeJS.ProcessEnv),
    ).toThrow(/DSH_PRESET_TIMEOUT_MS 非法/);
  });
});

describe('PresetChannel 四态', () => {
  it('dormant：未启用时返回 dormant，只留一行日志，不构造客户端', () => {
    const lines: string[] = [];
    const channel = new PresetChannel(undefined, { log: (line) => lines.push(line) });
    let clientCalls = 0;
    const client = fakeClient({ mounted: true, status: 'mounted' });
    const counting: PresetClient = {
      kind: 'counting',
      async mount(request) {
        clientCalls += 1;
        return client.mount(request);
      },
    };
    const withClient = new PresetChannel(undefined, { client: counting, log: (line) => lines.push(line) });
    return Promise.all([
      channel.ensure({ sessionId: 's1', presetId: 'standard' }),
      channel.ensure({ sessionId: 's2', presetId: 'standard' }),
      withClient.ensure({ sessionId: 's3', presetId: 'standard' }),
    ]).then(([first, second, third]) => {
      expect(first).toEqual({ mounted: false, status: 'dormant', presetId: 'standard' });
      expect(second.status).toBe('dormant');
      expect(third.status).toBe('dormant');
      expect(clientCalls).toBe(0);
      expect(lines.filter((line) => line.includes('休眠')).length).toBe(2); // 每个通道实例各一行
    });
  });

  it('unwired：启用但缺 runtimeDir/profile 时 warn 一次并返回 unwired', async () => {
    const warns: string[] = [];
    const channel = new PresetChannel(presetConfig({ runtimeDir: '', profile: '' }), {
      warn: (line) => warns.push(line),
    });
    expect(channel.enabled).toBe(true);
    expect(channel.wired).toBe(false);
    const first = await channel.ensure({ sessionId: 's1', presetId: 'standard' });
    const second = await channel.ensure({ sessionId: 's2', presetId: 'standard' });
    expect(first.status).toBe('unwired');
    expect(first.detail).toContain('DSH_RUNTIME_DIR');
    expect(first.detail).toContain('DSH_PRESET_PROFILE');
    expect(second.status).toBe('unwired');
    expect(warns.length).toBe(1);
  });

  it('非法预设 id 直接 failed（argv 注入防线），不调客户端', async () => {
    const sink: PresetRequest[] = [];
    const channel = new PresetChannel(presetConfig(), { client: fakeClient({ mounted: true, status: 'mounted' }, sink) });
    const outcome = await channel.ensure({ sessionId: 's1', presetId: '../evil;rm -rf /' });
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toBe('INVALID_PRESET_ID');
    expect(sink.length).toBe(0);
    expect(PRESET_ID_RE.test('standard')).toBe(true);
    expect(PRESET_ID_RE.test('a'.repeat(65))).toBe(false);
  });

  it('wired：请求原样透传给客户端（含 resume 与 cwd）', async () => {
    const sink: PresetRequest[] = [];
    const channel = new PresetChannel(presetConfig(), {
      client: fakeClient({ mounted: true, status: 'mounted', verifiedBy: 'header', headerAgentPreset: 'standard' }, sink),
    });
    const outcome = await channel.ensure({ sessionId: 's1', presetId: 'standard', resume: true, cwd: '/work/s1' });
    expect(outcome.mounted).toBe(true);
    expect(outcome.verifiedBy).toBe('header');
    expect(sink[0]).toEqual({ sessionId: 's1', presetId: 'standard', resume: true, cwd: '/work/s1' });
  });

  it('客户端抛错时降级为 failed，不上抛（预设装载失败不阻断请求）', async () => {
    const channel = new PresetChannel(presetConfig(), {
      client: {
        kind: 'throwing',
        async mount(): Promise<PresetMountOutcome> {
          throw new Error('engine boot exploded');
        },
      },
      warn: () => undefined,
    });
    const outcome = await channel.ensure({ sessionId: 's1', presetId: 'standard' });
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('engine boot exploded');
  });

  it('新建装载遇「会话已存在」时回退续接（agents.resume）并成功', async () => {
    const seen: PresetRequest[] = [];
    const client: PresetClient = {
      kind: 'fallback',
      async mount(request: PresetRequest): Promise<PresetMountOutcome> {
        seen.push(request);
        if (request.resume !== true) {
          return { mounted: false, status: 'failed', presetId: request.presetId, detail: 'session already exists' };
        }
        return {
          mounted: true,
          status: 'mounted',
          presetId: request.presetId,
          headerAgentPreset: request.presetId,
          verifiedBy: 'header',
        };
      },
    };
    const channel = new PresetChannel(presetConfig(), { client, log: () => undefined });
    const outcome = await channel.ensure({ sessionId: 's-fb', presetId: 'standard' });
    expect(seen.length).toBe(2);
    expect(seen[1]?.resume).toBe(true);
    expect(outcome.mounted).toBe(true);
    expect(outcome.verifiedBy).toBe('header');
  });

  it('not found 类失败不触发续接回退（不掩盖真实错误）', async () => {
    const seen: PresetRequest[] = [];
    const client: PresetClient = {
      kind: 'notfound',
      async mount(request: PresetRequest): Promise<PresetMountOutcome> {
        seen.push(request);
        return { mounted: false, status: 'failed', presetId: request.presetId, detail: 'session "s-nf" not found' };
      },
    };
    const channel = new PresetChannel(presetConfig(), { client, warn: () => undefined });
    const outcome = await channel.ensure({ sessionId: 's-nf', presetId: 'standard' });
    expect(seen.length).toBe(1);
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('not found');
  });
});

describe('平台 id 形态分流（B30-I42）', () => {
  it('平台 id ps_…：跳过引擎 mount，留 platform-id 跳过日志，不调客户端', async () => {
    const sink: PresetRequest[] = [];
    const lines: string[] = [];
    const channel = new PresetChannel(presetConfig(), {
      client: fakeClient({ mounted: true, status: 'mounted' }, sink),
      log: (line) => lines.push(line),
    });
    const outcome = await channel.ensure({ sessionId: 's-ps', presetId: 'ps_01M94F5A197NQMF66TB88JT3Q1' });
    expect(sink.length).toBe(0);
    expect(outcome.mounted).toBe(false);
    expect(outcome.status).toBe('skipped');
    expect(outcome.detail).toBe('platform-id');
    expect(lines.some((line) => line.includes('mount=skipped reason=platform-id'))).toBe(true);
    expect(lines.some((line) => line.includes('value=ps_01M94F5A197NQMF66TB88JT3Q1'))).toBe(true);
  });

  it('平台 id agt_…：跳过引擎 mount，留 platform-id 跳过日志，不调客户端', async () => {
    const sink: PresetRequest[] = [];
    const lines: string[] = [];
    const channel = new PresetChannel(presetConfig(), {
      client: fakeClient({ mounted: true, status: 'mounted' }, sink),
      log: (line) => lines.push(line),
    });
    const outcome = await channel.ensure({ sessionId: 's-agt', presetId: 'agt_01M93RJSXS9V0STEG6N4064KYA' });
    expect(sink.length).toBe(0);
    expect(outcome.mounted).toBe(false);
    expect(outcome.status).toBe('skipped');
    expect(outcome.detail).toBe('platform-id');
    expect(lines.some((line) => line.includes('mount=skipped reason=platform-id'))).toBe(true);
    expect(lines.some((line) => line.includes('value=agt_01M93RJSXS9V0STEG6N4064KYA'))).toBe(true);
  });

  it('非平台前缀（npm 包名形态）：仍走既有 mount 路径，不被跳过', async () => {
    const sink: PresetRequest[] = [];
    const channel = new PresetChannel(presetConfig(), {
      client: fakeClient({ mounted: true, status: 'mounted' }, sink),
    });
    const outcome = await channel.ensure({ sessionId: 's-npm', presetId: 'dsh-agent-preset' });
    expect(sink.length).toBe(1);
    expect(outcome.mounted).toBe(true);
  });
});

describe('薄驱动子进程客户端', () => {
  it('argv 与凭据隔离：runtime/profile/session/preset 齐备，DEEPSEEK_API_KEY 被清空', async () => {
    const { spawnImpl, calls } = createFakeSpawn();
    const client = createDriverPresetClient(
      presetConfig({ home: '/opt/dsh-home' }),
      { spawnImpl, nodeBin: '/usr/bin/node' },
    );
    const promise = client.mount({ sessionId: 's-1', presetId: 'standard', resume: true, cwd: '/work/s-1' });
    calls[0]!.handle.stdoutText('{"ok":true,"resolvedPresetId":"standard","headerAgentPreset":"standard","verifiedBy":"header"}');
    calls[0]!.handle.closeWith(0);
    const outcome = await promise;

    expect(calls.length).toBe(1);
    expect(calls[0]!.command).toBe('/usr/bin/node');
    const argv = calls[0]!.args;
    expect(argv[0]?.endsWith(path.join('driver', 'preset-driver.mjs'))).toBe(true);
    expect(argv).toContain('--runtime');
    expect(argv[argv.indexOf('--runtime') + 1]).toBe('/opt/runtime/dsh');
    expect(argv[argv.indexOf('--profile') + 1]).toBe('e4min-nocontroller');
    expect(argv[argv.indexOf('--session') + 1]).toBe('s-1');
    expect(argv[argv.indexOf('--preset') + 1]).toBe('standard');
    expect(argv[argv.indexOf('--home') + 1]).toBe('/opt/dsh-home');
    expect(argv[argv.indexOf('--cwd') + 1]).toBe('/work/s-1');
    expect(argv).toContain('--resume');
    expect(calls[0]!.env.DEEPSEEK_API_KEY).toBe('');
    expect(calls[0]!.env.DSH_TELEMETRY_DISABLED).toBe('1');
    expect(calls[0]!.env.DSH_HOME).toBe('/opt/dsh-home');
    expect(outcome).toMatchObject({ mounted: true, status: 'mounted', presetId: 'standard', verifiedBy: 'header' });
  });

  it('新建（非 resume）不带 --resume', async () => {
    const { spawnImpl, calls } = createFakeSpawn();
    const client = createDriverPresetClient(presetConfig(), { spawnImpl });
    const promise = client.mount({ sessionId: 's-2', presetId: 'standard' });
    calls[0]!.handle.stdoutText('{"ok":true,"resolvedPresetId":"standard","verifiedBy":"handle"}');
    calls[0]!.handle.closeWith(0);
    const outcome = await promise;
    expect(calls[0]!.args).not.toContain('--resume');
    expect(outcome.verifiedBy).toBe('handle');
  });

  it('引导日志混在 stdout 时仍取最后一行 JSON', async () => {
    const { spawnImpl, calls } = createFakeSpawn();
    const client = createDriverPresetClient(presetConfig(), { spawnImpl });
    const promise = client.mount({ sessionId: 's-3', presetId: 'standard' });
    calls[0]!.handle.stdoutText('[driver] booting profile e4min\n[driver] resolving preset standard\n');
    calls[0]!.handle.stdoutText('{"ok":true,"resolvedPresetId":"standard","headerAgentPreset":"standard","verifiedBy":"header"}\n');
    calls[0]!.handle.closeWith(0);
    expect((await promise).mounted).toBe(true);
  });

  it('驱动失败：非零退出 + stderr 原文进 detail', async () => {
    const { spawnImpl, calls } = createFakeSpawn();
    const client = createDriverPresetClient(presetConfig(), { spawnImpl });
    const promise = client.mount({ sessionId: 's-4', presetId: 'standard' });
    calls[0]!.handle.stderrText('Error: agentPresets service missing');
    calls[0]!.handle.closeWith(2);
    const outcome = await promise;
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('agentPresets service missing');
  });

  it('驱动回报 ok=false 时用其 error.message 归因', async () => {
    const { spawnImpl, calls } = createFakeSpawn();
    const client = createDriverPresetClient(presetConfig(), { spawnImpl });
    const promise = client.mount({ sessionId: 's-5', presetId: 'standard' });
    calls[0]!.handle.stdoutText('{"ok":false,"error":{"stage":"services","message":"agents 服务缺失"}}');
    calls[0]!.handle.closeWith(2);
    const outcome = await promise;
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('agents 服务缺失');
  });

  it('spawn error 事件降级为 failed', async () => {
    const { spawnImpl, calls } = createFakeSpawn();
    const client = createDriverPresetClient(presetConfig(), { spawnImpl });
    const promise = client.mount({ sessionId: 's-6', presetId: 'standard' });
    calls[0]!.handle.failWith(new Error('ENOENT node'));
    const outcome = await promise;
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('薄驱动启动失败');
  });

  it('超时 SIGKILL 子进程并归因为超时', async () => {
    const { spawnImpl, calls } = createFakeSpawn();
    const client = createDriverPresetClient(presetConfig({ timeoutMs: 40 }), { spawnImpl });
    const promise = client.mount({ sessionId: 's-7', presetId: 'standard' });
    await new Promise((resolve) => setTimeout(resolve, 80));
    calls[0]!.handle.closeWith(null);
    const outcome = await promise;
    expect(calls[0]!.handle.killSignals).toContain('SIGKILL');
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('超时');
  });

  it('驱动脚本不存在时直接 failed，不 spawn', async () => {
    const { spawnImpl, calls } = createFakeSpawn();
    const client = createDriverPresetClient(
      presetConfig({ driverEntry: '/definitely/not/here/preset-driver.mjs' }),
      { spawnImpl },
    );
    const outcome = await client.mount({ sessionId: 's-8', presetId: 'standard' });
    expect(calls.length).toBe(0);
    expect(outcome.status).toBe('failed');
  });
});

describe('纯函数与默认定位', () => {
  it('parseDriverResult 取最后一行 JSON 对象，忽略日志行', () => {
    expect(parseDriverResult('noise\n{"ok":true}\n')).toEqual({ ok: true });
    expect(parseDriverResult('{"ok":false}\n{"ok":true}')).toEqual({ ok: true });
    expect(parseDriverResult('no json here')).toBeUndefined();
  });

  it('resolveDriverEntry：显式值优先；缺省能定位到包内 driver/preset-driver.mjs', () => {
    expect(resolveDriverEntry('/opt/custom.mjs')).toBe('/opt/custom.mjs');
    const found = resolveDriverEntry();
    expect(found).toBeTruthy();
    expect(found?.endsWith(path.join('driver', 'preset-driver.mjs'))).toBe(true);
    expect(fs.existsSync(found as string)).toBe(true);
  });
});

describe('HTTP 接线（POST /v1/sessions.agentPreset）', () => {
  it('通道休眠：响应体保持既有契约（无 agentPreset 键），但会话记录留痕', async () => {
    const { base, runner } = await startBridge();
    const res = await post(base, '/v1/sessions', { sessionId: 'preset-dormant-1', agentPreset: 'standard' });
    expect(res.status).toBe(200);
    expect(res.json).not.toBeNull();
    expect(Object.keys(res.json as Record<string, unknown>).sort()).toEqual(['cwd', 'sessionId']);
    expect(runner.getSession('preset-dormant-1')?.agentPreset).toBe('standard');
  });

  it('非法预设 id → 400 INVALID_PRESET_ID（不静默降级）', async () => {
    const { base } = await startBridge();
    const res = await post(base, '/v1/sessions', { sessionId: 'preset-bad-1', agentPreset: 'a b;rm' });
    expect(res.status).toBe(400);
    expect((res.json as { error?: { code?: string } } | null)?.error?.code).toBe('INVALID_PRESET_ID');
  });

  it('启用但未接线：200 且回带 unwired 结果', async () => {
    const { base } = await startBridge(presetConfig({ runtimeDir: '', profile: '' }));
    const res = await post(base, '/v1/sessions', { sessionId: 'preset-unwired-1', agentPreset: 'standard' });
    expect(res.status).toBe(200);
    const outcome = (res.json as { agentPreset?: PresetMountOutcome }).agentPreset;
    expect(outcome?.status).toBe('unwired');
    expect(outcome?.mounted).toBe(false);
  });

  it('启用且接线但驱动缺失：200 且回带 failed（装载失败不阻断开会话）', async () => {
    const { base } = await startBridge(
      presetConfig({ driverEntry: '/definitely/not/here/preset-driver.mjs' }),
    );
    const res = await post(base, '/v1/sessions', { sessionId: 'preset-failed-1', agentPreset: 'standard' });
    expect(res.status).toBe(200);
    const outcome = (res.json as { agentPreset?: PresetMountOutcome }).agentPreset;
    expect(outcome?.status).toBe('failed');
    expect(outcome?.detail).toContain('未定位到');
  });

  it('未带 agentPreset 时响应体不受通道启用影响', async () => {
    const { base } = await startBridge(presetConfig({ driverEntry: '/definitely/not/here/x.mjs' }));
    const res = await post(base, '/v1/sessions', { sessionId: 'preset-none-1' });
    expect(res.status).toBe(200);
    expect(Object.keys(res.json as Record<string, unknown>).sort()).toEqual(['cwd', 'sessionId']);
  });
});
