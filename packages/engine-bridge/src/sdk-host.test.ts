import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  SdkHost,
  SdkHostError,
  ensureSdkProfileDir,
  type SdkChild,
  type SdkHostOptions,
  type SdkLaunchSpec,
  type SpawnFn,
} from './sdk-host.js';
import {
  PROFILE_MATERIALIZE_UNAVAILABLE,
  ProfileMaterializeError,
} from './profile-materialize.js';

interface FakeChild extends SdkChild {
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly stdin: PassThrough;
  kill(signal?: NodeJS.Signals): boolean;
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
  child.kill = (signal: NodeJS.Signals = 'SIGTERM'): boolean => {
    if (child.killed) return false;
    child.killed = true;
    child.signalCode = signal;
    setImmediate(() => child.emit('close', null, signal));
    return true;
  };
  child.close = (code: number | null, signal: NodeJS.Signals | null = null): void => {
    child.exitCode = code;
    child.signalCode = signal;
    setImmediate(() => child.emit('close', code, signal));
  };
  return child;
}

interface Harness {
  host: SdkHost;
  children: FakeChild[];
  spawn: ReturnType<typeof vi.fn<SpawnFn>>;
  delays: number[];
  now: { value: number };
  stdoutLines: string[];
  stderrLines: string[];
  order: string[];
  materialize: ReturnType<typeof vi.fn<(home: string, profile: string) => Promise<void>>>;
  ensureDir: ReturnType<typeof vi.fn<(home: string, profile: string) => void>>;
}

function makeSpec(overrides: Partial<{ profile: string; route: string }> = {}): SdkLaunchSpec {
  return {
    key: { profile: overrides.profile ?? 'preset-a', modelRoute: overrides.route ?? 'route-x' },
    patches: ['/home/a/patch-1.yml', '/home/a/patch-2.yml'],
    home: '/home/a',
    cwd: '/work/a',
    env: { DSH_TEST: '1' },
  };
}

function setup(options: Partial<SdkHostOptions> = {}): Harness {
  const children: FakeChild[] = [];
  const delays: number[] = [];
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const now = { value: 1_000 };
  const order: string[] = [];

  const spawn = vi.fn<SpawnFn>((_file, _argv, _options) => {
    const child = makeFakeChild();
    children.push(child);
    return child;
  });

  const materialize = vi.fn<(home: string, profile: string) => Promise<void>>(
    async (_home, _profile) => {
      order.push('materialize');
    },
  );
  const ensureDir = vi.fn<(home: string, profile: string) => void>((_home, _profile) => {
    order.push('ensure-dir');
  });

  const host = new SdkHost({
    dshCommand: ['dsh'],
    maxProcesses: 16,
    idleTimeoutMs: 1_000,
    heartbeatTimeoutMs: 5_000,
    maxCrashRestarts: 3,
    backoffBaseMs: 100,
    backoffCapMs: 1_000,
    exitWaitMs: 100,
    killWaitMs: 100,
    spawn,
    sleep: async (ms: number) => {
      delays.push(ms);
    },
    now: () => now.value,
    onStdoutLine: (_entry, line) => stdoutLines.push(line),
    onStderr: (_entry, line) => stderrLines.push(line),
    sdkProfile: 'sdk',
    ensureProfileDir: ensureDir,
    materializeProfileDir: materialize,
    ...options,
  });

  return { host, children, spawn, delays, now, stdoutLines, stderrLines, order, materialize, ensureDir };
}

async function flushTicks(times = 10): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('SdkHost', () => {
  it('启动：按启动规格拉起常驻进程，argv / env / cwd 正确，stdout 与 stderr 分流', async () => {
    const h = setup();
    const handle = await h.host.acquire(makeSpec());

    expect(h.spawn).toHaveBeenCalledTimes(1);
    const [file, argv, spawnOptions] = h.spawn.mock.calls[0]!;
    expect(file).toBe('dsh');
    expect(argv).toEqual([
      '--profile',
      'sdk',
      '--patch',
      '/home/a/patch-1.yml',
      '--patch',
      '/home/a/patch-2.yml',
    ]);
    expect(spawnOptions.cwd).toBe('/work/a');
    expect(spawnOptions.env.DSH_HOME).toBe('/home/a');
    expect(spawnOptions.env.DSH_TEST).toBe('1');

    expect(handle.entry.state).toBe('running');
    expect(handle.entry.refs).toBe(1);
    expect(handle.entry.child()).toBe(h.children[0]);

    h.children[0]!.stdout.write('{"type":"status","phase":"idle"}\n');
    h.children[0]!.stderr.write('engine booted\n');
    expect(h.stdoutLines).toEqual(['{"type":"status","phase":"idle"}']);
    expect(h.stderrLines).toEqual(['engine booted']);

    handle.release();
    await h.host.shutdown();
  });

  it('复用：同键第二次 acquire 不重复起进程，引用计数累加后归还', async () => {
    const h = setup();
    const spec = makeSpec();
    const first = await h.host.acquire(spec);
    const second = await h.host.acquire(spec);

    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect(second.entry.id).toBe(first.entry.id);
    expect(second.entry.refs).toBe(2);

    first.release();
    expect(second.entry.refs).toBe(1);
    second.release();
    expect(second.entry.refs).toBe(0);

    await h.host.shutdown();
  });

  it('池上限：满额先 LRU 回收空闲进程；全部在途时拒绝（POOL_FULL），不强杀在途会话', async () => {
    const h = setup({ maxProcesses: 1 });
    const specA = makeSpec({ profile: 'preset-a', route: 'route-x' });
    const specB = makeSpec({ profile: 'preset-b', route: 'route-x' });
    const specC = makeSpec({ profile: 'preset-c', route: 'route-x' });

    const handleA = await h.host.acquire(specA);
    handleA.release(); // A 进入空闲，refs=0
    h.now.value = 1_100;

    // 容量已满：LRU 回收空闲的 A，再拉起 B。
    const handleB = await h.host.acquire(specB);
    expect(h.spawn).toHaveBeenCalledTimes(2);
    expect(h.host.snapshot().map((e) => e.key.profile)).toEqual(['preset-b']);

    // B 正在服务会话（refs=1），无可回收空闲进程 → 拒绝。
    await expect(h.host.acquire(specC)).rejects.toMatchObject({ code: 'POOL_FULL' });
    expect(h.spawn).toHaveBeenCalledTimes(2);

    handleB.release();
    await h.host.shutdown();
  });

  it('空闲回收：空闲超时后被清扫摘除，再次 acquire 可重新拉起', async () => {
    const h = setup({ idleTimeoutMs: 1_000 });
    const spec = makeSpec();
    const handle = await h.host.acquire(spec);
    handle.release();

    h.now.value = 2_001; // 距上次活动 1001ms，严格超过空闲超时
    h.host.sweepNow();
    expect(h.host.snapshot()).toHaveLength(0);

    const relaunched = await h.host.acquire(spec);
    expect(h.spawn).toHaveBeenCalledTimes(2);
    expect(relaunched.entry.state).toBe('running');

    relaunched.release();
    await h.host.shutdown();
  });

  it('崩溃退避重启：按指数退避重试，连续崩溃超上限后标记 unavailable，不再空转拉起', async () => {
    const h = setup({ maxCrashRestarts: 2, backoffBaseMs: 100 });
    // 每个子进程拉起后立即以 code=1 退出，模拟连续崩溃。
    h.spawn.mockImplementation((_file, _argv, _options) => {
      const child = makeFakeChild();
      h.children.push(child);
      setImmediate(() => child.close(1));
      return child;
    });

    const handle = await h.host.acquire(makeSpec());
    await flushTicks();

    // 第 1 次崩溃 → 退避 100ms 重启；第 2 次 → 200ms 重启；第 3 次超限 → unavailable。
    expect(h.delays).toEqual([100, 200]);
    expect(h.spawn).toHaveBeenCalledTimes(3);
    expect(handle.entry.state).toBe('unavailable');
    expect(handle.entry.crashCount).toBe(3);

    // 不可用后再次 acquire 直接拒绝，不再新增进程。
    await expect(h.host.acquire(makeSpec())).rejects.toMatchObject({ code: 'POOL_UNAVAILABLE' });
    expect(h.spawn).toHaveBeenCalledTimes(3);

    handle.release();
    await h.host.shutdown();
  });

  it('心跳失活：有在途会话但长时间无流活动，判定卡死并强杀走重启', async () => {
    const h = setup({ heartbeatTimeoutMs: 5_000 });
    const handle = await h.host.acquire(makeSpec());

    h.now.value = 6_001; // 超过心跳静默超时
    h.host.sweepNow();

    expect(h.children[0]!.killed).toBe(true);
    expect(handle.entry.state).toBe('restarting');

    handle.release();
    await h.host.shutdown();
  });

  it('shutdown：优雅停止全部常驻进程并清空池', async () => {
    const h = setup();
    const handleA = await h.host.acquire(makeSpec({ profile: 'preset-a' }));
    const handleB = await h.host.acquire(makeSpec({ profile: 'preset-b' }));

    await h.host.shutdown();

    for (const child of h.children) {
      expect(child.killed).toBe(true);
    }
    expect(h.host.snapshot()).toHaveLength(0);
    handleA.release();
    handleB.release();
  });

  it('拒绝非法启动规格（缺字段抛 INVALID_SPEC）', async () => {
    const h = setup();
    await expect(
      h.host.acquire({
        key: { profile: '', modelRoute: 'route-x' },
        patches: [],
        home: '',
        cwd: '',
      }),
    ).rejects.toBeInstanceOf(SdkHostError);
    await h.host.shutdown();
  });

  it('B31-I06 接线：物化先于补缺目录（materialize → ensureProfileDir）', async () => {
    const h = setup();
    const handle = await h.host.acquire(makeSpec());

    expect(h.order).toEqual(['materialize', 'ensure-dir']);
    expect(h.materialize).toHaveBeenCalledWith('/home/a', 'sdk');
    expect(h.ensureDir).toHaveBeenCalledWith('/home/a', 'sdk');

    handle.release();
    await h.host.shutdown();
  });

  it('B31-I06 物化失败 fail-closed：不拉起子进程、不补缺目录，记录走崩溃失败路径', async () => {
    const h = setup({
      materializeProfileDir: async () => {
        throw new ProfileMaterializeError(PROFILE_MATERIALIZE_UNAVAILABLE, 'gitea unreachable');
      },
    });

    await h.host.acquire(makeSpec());
    await flushTicks();

    expect(h.spawn).toHaveBeenCalledTimes(0);
    expect(h.ensureDir).not.toHaveBeenCalled();

    await h.host.shutdown();
  });
});

describe('ensureSdkProfileDir · 幂等创建 SDK profile 目录', () => {
  it('写 bundle manifest / cordis.yml / cordis.patch.yml / pnpm-workspace.yaml；二次调用不覆盖既有文件', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-sdk-profile-'));
    const dir = ensureSdkProfileDir(home, 'sdk');

    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      dsh: { profile: { bundles: string[] } };
    };
    expect(manifest.dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app']);
    expect(readFileSync(join(dir, 'cordis.yml'), 'utf8')).toBe('[]\n');
    expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toBe('[]\n');
    expect(existsSync(join(dir, 'pnpm-workspace.yaml'))).toBe(true);

    ensureSdkProfileDir(home, 'sdk');
    expect(readFileSync(join(dir, 'cordis.yml'), 'utf8')).toBe('[]\n');
  });
});
