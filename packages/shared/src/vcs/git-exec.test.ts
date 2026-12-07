import { describe, expect, it } from 'vitest';
import {
  VCS_AUTH_FAILED,
  VCS_CONFLICT,
  VCS_FAILED,
  VCS_TIMEOUT,
  VCS_UNAVAILABLE,
  VcsError,
  cloneOrFetch,
  commit,
  push,
  redact,
  runGit,
  status,
  type GitChild,
  type GitSpawn,
} from './git-exec.js';

// ---------- 假 spawn（端口注入，不依赖 node ChildProcess） ----------

interface FakeConfig {
  code?: number;
  stdout?: string;
  stderr?: string;
  /** spawn error 事件（如 ENOENT）。 */
  error?: Error;
  /** 保持不退出（配合超时用例）。 */
  hold?: boolean;
}

interface SpawnCall {
  command: string;
  args: string[];
  options: { cwd?: string; env: NodeJS.ProcessEnv; stdio: ['pipe', 'pipe', 'pipe'] };
  child: FakeChild;
}

interface FakeChild extends GitChild {
  readonly killed: boolean;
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
  let killed = false;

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
    kill() {
      killed = true;
    },
    get killed() {
      return killed;
    },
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

  const spawn: GitSpawn = (command, args, options) => {
    const child = createFakeChild();
    const config = configs[cursor] ?? { code: 0 };
    cursor += 1;
    calls.push({ command, args: [...args], options, child });

    setImmediate(() => {
      if (config.error !== undefined) {
        child.fail(config.error);
        return;
      }
      if (config.hold) return;
      if (config.stdout !== undefined) child.pushOut(config.stdout);
      if (config.stderr !== undefined) child.pushErr(config.stderr);
      child.close(config.code ?? 0);
    });

    return child;
  };

  return { spawn, calls };
}

// ---------- 成功路径 ----------

describe('runGit 成功路径', () => {
  it('退出码 0 返回 stdout/stderr，argv 原样进 spawn（不拼 shell）', async () => {
    const { spawn, calls } = createFakeSpawn([{ code: 0, stdout: 'git version 2.55.0\n' }]);

    const result = await runGit(['--version'], { spawn });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('git version 2.55.0');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe('git');
    expect(calls[0]!.args).toEqual(['--version']);
    // 端口形态：options 里不开 shell、不喂拼接命令行
    expect('shell' in calls[0]!.options).toBe(false);
  });

  it('env 只透传显式白名单键，不继承全量 process.env', async () => {
    process.env.DSH_VCS_TEST_SECRET = 'leak-me';
    try {
      const { spawn, calls } = createFakeSpawn([{ code: 0 }]);

      await runGit(['status'], { spawn, env: { GIT_TERMINAL_PROMPT: '0' } });

      const env = calls[0]!.options.env;
      expect(env.GIT_TERMINAL_PROMPT).toBe('0');
      expect(env.DSH_VCS_TEST_SECRET).toBeUndefined();
    } finally {
      delete process.env.DSH_VCS_TEST_SECRET;
    }
  });
});

// ---------- 错误码闭集 ----------

describe('失败归因（fail-closed，一律抛 VcsError）', () => {
  it('spawn error（命令不存在 ENOENT）→ VCS_UNAVAILABLE', async () => {
    const err = new Error('spawn git ENOENT') as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    const { spawn } = createFakeSpawn([{ error: err }]);

    await expect(runGit(['clone', 'https://x/y.git'], { spawn })).rejects.toMatchObject({
      name: 'VcsError',
      code: VCS_UNAVAILABLE,
    });
  });

  it('仓不可达 / 网络解析失败 → VCS_UNAVAILABLE', async () => {
    const { spawn } = createFakeSpawn([
      {
        code: 128,
        stderr:
          "fatal: unable to access 'https://host/repo.git/': Could not resolve host: host",
      },
    ]);

    await expect(runGit(['fetch'], { spawn })).rejects.toMatchObject({ code: VCS_UNAVAILABLE });
  });

  it('403 / permission denied → VCS_AUTH_FAILED', async () => {
    const { spawn } = createFakeSpawn([
      { code: 128, stderr: 'fatal: Authentication failed for https://host/repo.git/ (403)' },
    ]);

    await expect(runGit(['push'], { spawn })).rejects.toMatchObject({ code: VCS_AUTH_FAILED });
  });

  it('non-fast-forward / rejected → VCS_CONFLICT', async () => {
    const { spawn } = createFakeSpawn([
      { code: 1, stderr: ' ! [rejected]        main -> main (non-fast-forward)' },
    ]);

    await expect(push({ cwd: '/work/x', spawn })).rejects.toMatchObject({ code: VCS_CONFLICT });
  });

  it('remote 提示需先 pull（updates were rejected）→ VCS_CONFLICT', async () => {
    const { spawn } = createFakeSpawn([
      {
        code: 1,
        stderr:
          '! [rejected] main -> main (fetch first)\nUpdates were rejected because the remote contains work that you do not have locally.',
      },
    ]);

    await expect(push({ cwd: '/work/x', spawn })).rejects.toMatchObject({ code: VCS_CONFLICT });
  });

  it('子进程超时未退出 → VCS_TIMEOUT，并 kill 子进程', async () => {
    const { spawn, calls } = createFakeSpawn([{ hold: true }]);

    await expect(
      runGit(['push'], { spawn, timeoutMs: 20 }),
    ).rejects.toMatchObject({ code: VCS_TIMEOUT });
    expect(calls[0]!.child.killed).toBe(true);
  });

  it('其余非零退出（无匹配归因）→ VCS_FAILED', async () => {
    const { spawn } = createFakeSpawn([{ code: 128, stderr: 'fatal: not a git repository' }]);

    await expect(runGit(['status'], { spawn })).rejects.toMatchObject({ code: VCS_FAILED });
  });

  it('失败时不返回任何降级值：rejects 而非回落到本地副本', async () => {
    const { spawn } = createFakeSpawn([{ code: 128, stderr: 'fatal: boom' }]);

    const outcome = await runGit(['status'], { spawn }).then(
      () => 'resolved',
      (err: unknown) => (err instanceof VcsError ? 'rejected' : 'other'),
    );
    expect(outcome).toBe('rejected');
  });
});

// ---------- argv 数组契约 ----------

describe('argv 数组（含空格 / 引号不拼 shell）', () => {
  it('commit 的 message 与路径逐项进 argv，引号 / 空格原样保留', async () => {
    const { spawn, calls } = createFakeSpawn([{ code: 0 }, { code: 0 }]);
    const message = 'fix: "a b" 与 路径 空格';
    const path = 'work in/out/file name.txt';

    await commit({ cwd: '/work/x', message, paths: [path], spawn });

    expect(calls[0]!.args).toEqual(['add', '--', path]);
    expect(calls[1]!.args).toEqual(['commit', '-m', message]);
    expect(calls[1]!.args).toHaveLength(3);
    // 不含 shell 拼接痕迹（空格被拆成多个参数 / 引号被吃掉）
    expect(calls[1]!.args[2]).toBe(message);
  });
});

// ---------- 脱敏 ----------

describe('redact 脱敏', () => {
  it('错误消息不含 URL userinfo 与 token', async () => {
    const url = 'https://bob:hunter2secret@github.com/org/repo.git';
    const { spawn } = createFakeSpawn([
      {
        code: 128,
        stderr: `fatal: unable to access '${url}': Could not resolve host`,
      },
    ]);

    const err = await runGit(['clone', url, '/tmp/x'], { spawn }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VcsError);
    const message = (err as VcsError).message;

    expect(message).not.toContain('hunter2secret');
    expect(message).not.toContain('bob:hunter2');
    expect(message).not.toMatch(/https:\/\/[^/\s]*:[^/\s]*@/);
    expect(message).toContain('***@');
  });

  it('redact 去掉 URL userinfo 与 gh token 串', () => {
    expect(redact('https://bob:hunter2@example.com/x')).not.toContain('hunter2');
    expect(redact('https://bob@example.com/x')).not.toContain('bob@');
    expect(redact('token ghp_abcdefghijklmnopqrstuvwxyz1234567890')).not.toContain('ghp_');
  });
});

// ---------- 四个最小动作的 argv 组装 ----------

describe('四个最小动作', () => {
  it('cloneOrFetch：目录不存在 → clone --depth/--branch/url/dir', async () => {
    const { spawn, calls } = createFakeSpawn([{ code: 0 }]);

    await cloneOrFetch({
      url: 'https://gitea/org/proj.git',
      dir: 'D:/nonexistent-dir-i05-xyz',
      ref: 'main',
      depth: 1,
      spawn,
    });

    expect(calls[0]!.args).toEqual([
      'clone',
      '--depth',
      '1',
      '--branch',
      'main',
      'https://gitea/org/proj.git',
      'D:/nonexistent-dir-i05-xyz',
    ]);
  });

  it('cloneOrFetch：目录已存在 → fetch origin <ref>', async () => {
    const { spawn, calls } = createFakeSpawn([{ code: 0 }]);

    await cloneOrFetch({ url: 'https://gitea/org/proj.git', dir: process.cwd(), ref: 'main', spawn });

    expect(calls[0]!.args).toEqual(['fetch', 'origin', 'main']);
    expect(calls[0]!.options.cwd).toBe(process.cwd());
  });

  it('status → git status --porcelain=v1 --branch', async () => {
    const { spawn, calls } = createFakeSpawn([{ code: 0, stdout: '?? vcs/\n' }]);

    await status('/work/x', { spawn });

    expect(calls[0]!.args).toEqual(['status', '--porcelain=v1', '--branch']);
    expect(calls[0]!.options.cwd).toBe('/work/x');
  });

  it('push → git push <remote> <branch>', async () => {
    const { spawn, calls } = createFakeSpawn([{ code: 0 }]);

    await push({ cwd: '/work/x', remote: 'origin', branch: 'main', spawn });

    expect(calls[0]!.args).toEqual(['push', 'origin', 'main']);
  });
});

// ---------- 真机冒烟（本机 git，不需要 Gitea） ----------

describe('真机冒烟', () => {
  it('runGit(["--version"]) 返回本机 git 版本号', async () => {
    const result = await runGit(['--version']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^git version \d/);
  });
});
