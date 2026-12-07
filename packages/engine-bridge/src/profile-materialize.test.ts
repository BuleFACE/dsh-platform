import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GitSpawn } from '@dsh/shared';
import {
  MATERIALIZED_FILES,
  PROFILE_DIRTY,
  PROFILE_MATERIALIZE_UNAVAILABLE,
  ProfileMaterializeError,
  materializeProfile,
  readMaterializeConfig,
  type MaterializeConfig,
} from './profile-materialize.js';

// ---------- 假 git spawn（端口注入，不依赖 node ChildProcess） ----------

const FIXTURES: Record<string, string> = {
  'package.json': '{\n  "name": "dsh-config"\n}\n',
  'cordis.patch.yml': '[]\n',
  'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
};

interface SpawnCall {
  args: string[];
  options: { cwd?: string; env: NodeJS.ProcessEnv; stdio: ['pipe', 'pipe', 'pipe'] };
}

interface FakeChild {
  stdout: { on(event: 'data', listener: (chunk: Buffer | string) => void): void };
  stderr: { on(event: 'data', listener: (chunk: Buffer | string) => void): void };
  on(event: 'close' | 'error', listener: (...args: unknown[]) => void): void;
  kill(): void;
}

interface FakeConfig {
  code?: number;
  stdout?: string;
  stderr?: string;
  error?: Error;
  hold?: boolean;
  /** 克隆成功后写入临时仓目录的文件（模拟远端内容）。 */
  fixtures?: Record<string, string>;
}

function createFakeChild(): FakeChild & {
  pushOut: (text: string) => void;
  pushErr: (text: string) => void;
  close: (code: number | null) => void;
  fail: (err: Error) => void;
} {
  const outHandlers: Array<(chunk: Buffer | string) => void> = [];
  const errHandlers: Array<(chunk: Buffer | string) => void> = [];
  const closeHandlers: Array<(code: number | null, signal: string | null) => void> = [];
  const errorHandlers: Array<(err: Error) => void> = [];

  return {
    stdout: {
      on(_event, listener) {
        outHandlers.push(listener);
      },
    },
    stderr: {
      on(_event, listener) {
        errHandlers.push(listener);
      },
    },
    on(event, listener) {
      if (event === 'close') {
        closeHandlers.push(listener as (code: number | null, signal: string | null) => void);
      } else {
        errorHandlers.push(listener as (err: Error) => void);
      }
    },
    kill() {},
    pushOut(text) {
      for (const h of outHandlers) h(text);
    },
    pushErr(text) {
      for (const h of errHandlers) h(text);
    },
    close(code) {
      for (const h of closeHandlers) h(code, null);
    },
    fail(err) {
      for (const h of errorHandlers) h(err);
    },
  };
}

function createFakeSpawn(configs: FakeConfig[] = []): { spawn: GitSpawn; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  let cursor = 0;

  const spawn: GitSpawn = (_command, args, options) => {
    const child = createFakeChild();
    const config = configs[cursor] ?? { code: 0, fixtures: FIXTURES };
    cursor += 1;
    calls.push({ args: [...args], options });

    setImmediate(() => {
      if (config.error !== undefined) {
        child.fail(config.error);
        return;
      }
      if (config.hold) return;
      if (config.fixtures !== undefined) {
        const target = args[args.length - 1] as string;
        mkdirSync(target, { recursive: true });
        for (const [file, content] of Object.entries(config.fixtures)) {
          writeFileSync(join(target, file), content);
        }
      }
      if (config.stdout !== undefined) child.pushOut(config.stdout);
      if (config.stderr !== undefined) child.pushErr(config.stderr);
      child.close(config.code ?? 0);
    });

    return child;
  };

  return { spawn, calls };
}

function makeConfig(overrides: Partial<MaterializeConfig> = {}): MaterializeConfig {
  return {
    baseUrl: 'http://192.168.66.10:3300',
    repo: 'dsh-user-1/dsh-config',
    token: 'secret-token-abc123',
    ...overrides,
  };
}

function freshHome(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-i06-home-'));
}

describe('materializeProfile · C4 profile 物化（B31-I06）', () => {
  it('首次物化：三文件落盘，状态文件记录源/写入 sha256 与时间', async () => {
    const home = freshHome();
    const { spawn } = createFakeSpawn();

    const report = await materializeProfile(home, 'sdk', {
      config: makeConfig(),
      spawn,
    });

    const dir = join(home, 'profiles', 'sdk');
    expect(report.dir).toBe(dir);
    for (const file of MATERIALIZED_FILES) {
      expect(readFileSync(join(dir, file), 'utf8')).toBe(FIXTURES[file]);
    }
    expect(report.files.map((f) => f.status)).toEqual(['written', 'written', 'written']);

    const state = JSON.parse(readFileSync(join(dir, '.materialized.json'), 'utf8')) as {
      files: Record<string, { sourceSha256: string; writtenSha256: string; writtenAt: string }>;
    };
    for (const file of MATERIALIZED_FILES) {
      const record = state.files[file];
      expect(record).toBeDefined();
      expect(record?.sourceSha256).toBe(record?.writtenSha256);
      expect(record?.writtenAt).toBeTruthy();
    }
  });

  it('二次同源：幂等不落盘（状态 unchanged，目标文件 mtime / 写入时间不变）', async () => {
    const home = freshHome();
    const { spawn } = createFakeSpawn();

    const first = await materializeProfile(home, 'sdk', {
      config: makeConfig(),
      spawn,
    });
    const dir = join(home, 'profiles', 'sdk');
    const mtimesBefore = MATERIALIZED_FILES.map((f) => statSync(join(dir, f)).mtimeMs);
    const stateBefore = readFileSync(join(dir, '.materialized.json'), 'utf8');

    const second = await materializeProfile(home, 'sdk', {
      config: makeConfig(),
      spawn,
    });

    expect(second.files.map((f) => f.status)).toEqual(['unchanged', 'unchanged', 'unchanged']);
    expect(second.dirtyFiles).toEqual([]);
    MATERIALIZED_FILES.forEach((file, i) => {
      expect(statSync(join(dir, file)).mtimeMs).toBe(mtimesBefore[i]);
    });
    expect(readFileSync(join(dir, '.materialized.json'), 'utf8')).toBe(stateBefore);
    expect(first.files.map((f) => f.sourceSha256)).toEqual(
      second.files.map((f) => f.sourceSha256),
    );
  });

  it('本地手改：与上次记录不符 → 保留本地不覆盖（PROFILE_DIRTY），warn 一次', async () => {
    const home = freshHome();
    const { spawn } = createFakeSpawn();
    const warnings: string[] = [];

    await materializeProfile(home, 'sdk', {
      config: makeConfig(),
      spawn,
      onWarn: (msg) => warnings.push(msg),
    });

    const dir = join(home, 'profiles', 'sdk');
    const dirtyContent = '[] # 本地手改注释\n';
    writeFileSync(join(dir, 'cordis.patch.yml'), dirtyContent);

    const report = await materializeProfile(home, 'sdk', {
      config: makeConfig(),
      spawn,
      onWarn: (msg) => warnings.push(msg),
    });

    // 手改内容保留，未被新源覆盖。
    expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toBe(dirtyContent);
    expect(report.dirtyFiles).toEqual(['cordis.patch.yml']);
    const dirty = report.files.find((f) => f.file === 'cordis.patch.yml');
    expect(dirty?.status).toBe('preserved-dirty');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(PROFILE_DIRTY);
    // 其余两文件仍按记录相符处理。
    expect(report.files.filter((f) => f.status === 'unchanged')).toHaveLength(2);
  });

  it('源不可达：fail-closed 抛 PROFILE_MATERIALIZE_UNAVAILABLE，不退回本地生成', async () => {
    const home = freshHome();
    const { spawn } = createFakeSpawn([
      {
        code: 128,
        stderr: "fatal: unable to access 'http://host/dsh-config.git/': Could not resolve host: host",
      },
    ]);

    await expect(
      materializeProfile(home, 'sdk', { config: makeConfig(), spawn }),
    ).rejects.toMatchObject({
      name: 'ProfileMaterializeError',
      code: PROFILE_MATERIALIZE_UNAVAILABLE,
    });

    // 目标目录三文件均未创建；不存在「本地兜底生成」的占位产物。
    const dir = join(home, 'profiles', 'sdk');
    for (const file of MATERIALIZED_FILES) {
      expect(existsSync(join(dir, file))).toBe(false);
    }
  });

  it('令牌缺失：readMaterializeConfig 即 fail-closed，不静默跳过', () => {
    expect(() => readMaterializeConfig({ DSH_GITEA_TOKEN: '' })).toThrow(
      ProfileMaterializeError,
    );
    try {
      readMaterializeConfig({ DSH_GITEA_TOKEN: '' });
      throw new Error('未抛错');
    } catch (error) {
      expect(error).toBeInstanceOf(ProfileMaterializeError);
      expect((error as ProfileMaterializeError).code).toBe(PROFILE_MATERIALIZE_UNAVAILABLE);
    }
  });

  it('令牌不进日志与错误串：失败消息 / 告警经脱敏，不含明文令牌', async () => {
    const home = freshHome();
    const token = 'secret-token-abc123';
    const warnings: string[] = [];
    const { spawn, calls } = createFakeSpawn([
      { code: 128, stderr: 'fatal: Authentication failed for http://host/repo.git/ (403)' },
    ]);

    let caught: unknown;
    try {
      await materializeProfile(home, 'sdk', {
        config: makeConfig({ token }),
        spawn,
        onWarn: (msg) => warnings.push(msg),
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProfileMaterializeError);
    const message = (caught as Error).message;
    expect(message).not.toContain(token);
    expect(warnings.join('\n')).not.toContain(token);
    // 令牌只存在于内部 argv 的远端 URL userinfo；错误串已脱敏。
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args.join(' ')).toContain(`oauth2:${token}@`);
  });

  it('远端 URL 用标准 userinfo 形态（B31-I09b 真机 404 回归）', async () => {
    const home = freshHome();
    const { spawn, calls } = createFakeSpawn();

    await materializeProfile(home, 'sdk', { config: makeConfig(), spawn });

    const raw = calls[0]!.args[3]!;
    const parsed = new URL(raw);
    expect(parsed.username).toBe('oauth2');
    expect(parsed.password).toBe('secret-token-abc123');
    // host 必须就是配置里的 host:port，不能被 `oauth2:<token>@` 顶到 path 里去
    expect(parsed.host).toBe('192.168.66.10:3300');
    expect(parsed.pathname).toBe('/dsh-user-1/dsh-config.git');
    // 旧拼法把 `oauth2:<token>@` 写在 host 之后，落到 pathname 开头 → Gitea 当成仓名，
    // 回 404 `remote: Not found.`（B31-I09b 第三跑，看起来像令牌失效、其实是 URL 拼错）。
    // 断言只能落在 pathname 上：正确写法 `http://oauth2:…@host` 的 scheme 双斜杠
    // 天然含 `/oauth2:` 子串，用 `not.toContain('/oauth2:')` 断言 raw 本身就是假阳性。
    expect(parsed.pathname.startsWith('/oauth2:')).toBe(false);
  });

  it('仓内缺文件：fail-closed 抛 unavailable，不用本地旧文件兜底', async () => {
    const home = freshHome();
    const partial: Record<string, string> = { 'package.json': FIXTURES['package.json'] };
    const { spawn } = createFakeSpawn([{ code: 0, fixtures: partial }]);

    await expect(
      materializeProfile(home, 'sdk', { config: makeConfig(), spawn }),
    ).rejects.toMatchObject({ code: PROFILE_MATERIALIZE_UNAVAILABLE });
  });

  it('临时克隆目录清理：物化结束后 tmp 下不留本模块临时仓', async () => {
    const home = freshHome();
    const { spawn } = createFakeSpawn();

    await materializeProfile(home, 'sdk', { config: makeConfig(), spawn });

    const leftovers = readdirSync(tmpdir()).filter((name) => name.startsWith('dsh-profile-mat-'));
    expect(leftovers).toEqual([]);
  });

  it('env 缺省值：baseUrl / repo 回落契约缺省，令牌从 env 读取', () => {
    const config = readMaterializeConfig({ DSH_GITEA_TOKEN: 't-1' });
    expect(config.baseUrl).toBe('http://192.168.66.10:3300');
    expect(config.repo).toBe('dsh-user-1/dsh-config');
    expect(config.token).toBe('t-1');
  });

  it('注入时钟：writtenAt 来自注入时钟', async () => {
    const home = freshHome();
    const { spawn } = createFakeSpawn();
    const fixed = new Date('2026-12-07T08:00:00.000Z').getTime();

    await materializeProfile(home, 'sdk', {
      config: makeConfig(),
      spawn,
      now: () => fixed,
    });

    const state = JSON.parse(
      readFileSync(join(home, 'profiles', 'sdk', '.materialized.json'), 'utf8'),
    ) as { files: Record<string, { writtenAt: string }> };
    expect(state.files['package.json']?.writtenAt).toBe('2026-12-07T08:00:00.000Z');
  });
});
