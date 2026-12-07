import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  VCS_FAILED,
  VCS_UNAVAILABLE,
  VcsError,
  type GitChild,
  type GitSpawn,
} from '@dsh/shared';
import {
  __resetWorkspaceCheckoutWarned,
  checkoutWorkspace,
  resolveCheckoutConfig,
  type CheckoutLogger,
} from './workspace-checkout.js';

// ---------- 假 spawn（端口注入，不依赖真实 git 子进程；口径对齐 vcs/git-exec.test.ts） ----------

interface FakeConfig {
  code?: number;
  stdout?: string;
  stderr?: string;
}

interface SpawnCall {
  command: string;
  args: string[];
  options: { cwd?: string; env: NodeJS.ProcessEnv };
}

function createFakeChild(): GitChild & {
  pushOut(text: string): void;
  pushErr(text: string): void;
  close(code: number | null): void;
} {
  const outHandlers: Array<(chunk: Buffer | string) => void> = [];
  const errHandlers: Array<(chunk: Buffer | string) => void> = [];
  const closeHandlers: Array<(code: number | null) => void> = [];
  return {
    stdout: { on(_e, l) { outHandlers.push(l); } },
    stderr: { on(_e, l) { errHandlers.push(l); } },
    on(event, l) {
      if (event === 'close') closeHandlers.push(l as (code: number | null) => void);
    },
    kill() {},
    pushOut(text) {
      for (const h of outHandlers) h(text);
    },
    pushErr(text) {
      for (const h of errHandlers) h(text);
    },
    close(code) {
      for (const h of closeHandlers) h(code);
    },
  };
}

function createFakeSpawn(configs: FakeConfig[] = []): { spawn: GitSpawn; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  let cursor = 0;
  const spawn: GitSpawn = (_command, args, options) => {
    const child = createFakeChild();
    const config = configs[cursor] ?? { code: 0 };
    cursor += 1;
    calls.push({ command: 'git', args: [...args], options: { cwd: options.cwd, env: options.env } });
    setImmediate(() => {
      if (config.stdout !== undefined) child.pushOut(config.stdout);
      if (config.stderr !== undefined) child.pushErr(config.stderr);
      child.close(config.code ?? 0);
    });
    return child;
  };
  return { spawn, calls };
}

function makeTempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'ws-checkout-'));
}

const repoConfig = {
  repoSlug: 'dsh-user-1/proj-demo',
  baseUrl: 'http://192.168.66.10:3300',
  token: 'secret-token-xyz-123456',
};

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  __resetWorkspaceCheckoutWarned();
});

// ---------- env 解析 ----------

describe('resolveCheckoutConfig 环境解析', () => {
  it('未设 DSH_WORKSPACE_REPO → repoSlug=null（lite 边界），基址用缺省值', () => {
    const cfg = resolveCheckoutConfig({});
    expect(cfg.repoSlug).toBeNull();
    expect(cfg.baseUrl).toBe('http://192.168.66.10:3300');
    expect(cfg.token).toBe('');
  });

  it('解析 slug / 基址 / 令牌，基址去尾斜杠，空白 slug 归 null', () => {
    const cfg = resolveCheckoutConfig({
      DSH_WORKSPACE_REPO: 'dsh-user-1/proj-demo',
      DSH_GITEA_BASE_URL: 'http://gitea:3300/',
      DSH_GITEA_TOKEN: 'tok',
    });
    expect(cfg.repoSlug).toBe('dsh-user-1/proj-demo');
    expect(cfg.baseUrl).toBe('http://gitea:3300');
    expect(cfg.token).toBe('tok');

    expect(resolveCheckoutConfig({ DSH_WORKSPACE_REPO: '   ' }).repoSlug).toBeNull();
  });
});

// ---------- lite 边界 ----------

describe('未配 DSH_WORKSPACE_REPO（退回 B30 行为）', () => {
  it('不物化：返回 lite、不调 git、warn 只记一次', async () => {
    const warnings: string[] = [];
    const logger: CheckoutLogger = { warn: (m) => warnings.push(m) };
    const { spawn, calls } = createFakeSpawn();
    const cwd = makeTempDir();
    tempDirs.push(cwd);

    const first = await checkoutWorkspace({ cwd, config: { repoSlug: null, baseUrl: '', token: '' }, spawn, logger });
    expect(first.mode).toBe('lite');
    expect(first.cwd).toBe(cwd);
    expect(calls).toHaveLength(0);
    expect(warnings).toHaveLength(1);

    const second = await checkoutWorkspace({ cwd, config: { repoSlug: null, baseUrl: '', token: '' }, spawn, logger });
    expect(second.mode).toBe('lite');
    expect(warnings).toHaveLength(1); // warn-once，不重复刷
  });
});

// ---------- 首次 clone ----------

describe('首次物化（空目录 → 浅克隆）', () => {
  it('clone 到 cwd，仓根 = cwd；exclude 落盘 work/ out/ in/', async () => {
    // 端口按「目录是否存在」分流 clone / fetch；clone 分支必须给一个不存在的路径。
    const cwd = path.join(os.tmpdir(), `ws-checkout-missing-${randomUUID()}`);
    tempDirs.push(cwd);
    const { spawn, calls } = createFakeSpawn([{ code: 0 }]);

    const outcome = await checkoutWorkspace({ cwd, config: repoConfig, spawn });

    expect(outcome.mode).toBe('materialized');
    expect(outcome.cwd).toBe(cwd);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args[0]).toBe('clone');
    expect(calls[0]!.args).toContain('--depth');
    expect(calls[0]!.args).toContain('1');
    // clone 目标目录就是会话目录（仓根 = cwd，不是其子目录）
    expect(calls[0]!.args.at(-1)).toBe(cwd);

    const exclude = readFileSync(path.join(cwd, '.git', 'info', 'exclude'), 'utf8');
    for (const pattern of ['work/', 'out/', 'in/']) {
      expect(exclude).toContain(pattern);
    }
  });
});

// ---------- 幂等：二次同目录不重复 clone ----------

describe('已有 .git 复用（幂等）', () => {
  const matchingOrigin = 'http://192.168.66.10:3300/dsh-user-1/proj-demo.git';

  function seedExistingRepo(cwd: string): void {
    mkdirSync(path.join(cwd, '.git', 'info'), { recursive: true });
  }

  it('二次 open 走 fetch，不重复 clone；全程不出现 reset --hard / 丢弃改动的 argv', async () => {
    const cwd = makeTempDir();
    tempDirs.push(cwd);
    seedExistingRepo(cwd);
    const { spawn, calls } = createFakeSpawn([
      { code: 0, stdout: matchingOrigin },
      { code: 0 },
      { code: 0, stdout: matchingOrigin },
      { code: 0 },
    ]);

    const first = await checkoutWorkspace({ cwd, config: repoConfig, spawn });
    expect(first.mode).toBe('materialized');

    const second = await checkoutWorkspace({ cwd, config: repoConfig, spawn });
    expect(second.mode).toBe('materialized');

    const cloneCalls = calls.filter((c) => c.args[0] === 'clone');
    expect(cloneCalls).toHaveLength(0);
    const fetchCalls = calls.filter((c) => c.args[0] === 'fetch');
    expect(fetchCalls).toHaveLength(2);

    // 绝不 reset --hard、绝不 checkout 丢弃工作树改动
    for (const call of calls) {
      expect(call.args).not.toContain('reset');
      expect(call.args).not.toContain('--hard');
    }
  });

  it('exclude 幂等追加：二次调用后每条模式仍只出现一次', async () => {
    const cwd = makeTempDir();
    tempDirs.push(cwd);
    seedExistingRepo(cwd);
    const { spawn } = createFakeSpawn([
      { code: 0, stdout: matchingOrigin },
      { code: 0 },
      { code: 0, stdout: matchingOrigin },
      { code: 0 },
    ]);

    await checkoutWorkspace({ cwd, config: repoConfig, spawn });
    await checkoutWorkspace({ cwd, config: repoConfig, spawn });

    const exclude = readFileSync(path.join(cwd, '.git', 'info', 'exclude'), 'utf8');
    const lines = exclude.split(/\r?\n/).filter((l) => l !== '');
    for (const pattern of ['work/', 'out/', 'in/']) {
      expect(lines.filter((l) => l === pattern)).toHaveLength(1);
    }
  });
});

// ---------- fail-closed：远端不可达 ----------

describe('远端不可达 fail-closed', () => {
  it('clone 失败 → 抛 VcsError（VCS_UNAVAILABLE），不退回空目录继续跑会话', async () => {
    const cwd = makeTempDir();
    tempDirs.push(cwd);
    const { spawn } = createFakeSpawn([
      { code: 128, stderr: "fatal: unable to access 'http://host/repo.git/': Could not resolve host: host" },
    ]);

    await expect(checkoutWorkspace({ cwd, config: repoConfig, spawn })).rejects.toMatchObject({
      name: 'VcsError',
      code: VCS_UNAVAILABLE,
    });
  });

  it('既有目录非空但非 git 仓 → fail-closed（VCS_FAILED），不在旧目录上硬塞副本', async () => {
    const cwd = makeTempDir();
    tempDirs.push(cwd);
    writeFileSync(path.join(cwd, 'foreign.txt'), 'keep-me');
    const { spawn } = createFakeSpawn();

    await expect(checkoutWorkspace({ cwd, config: repoConfig, spawn })).rejects.toMatchObject({
      name: 'VcsError',
      code: VCS_FAILED,
    });
  });

  it('空目录无 .git → 不 fail-closed，进入端口复用（fetch）路径', async () => {
    const cwd = makeTempDir();
    tempDirs.push(cwd);
    const { spawn, calls } = createFakeSpawn([{ code: 0 }]);

    const outcome = await checkoutWorkspace({ cwd, config: repoConfig, spawn });
    expect(outcome.mode).toBe('materialized');
    expect(calls[0]!.args[0]).toBe('fetch');
  });

  it('origin 与目标仓不匹配 → fail-closed（VCS_FAILED）', async () => {
    const cwd = makeTempDir();
    tempDirs.push(cwd);
    mkdirSync(path.join(cwd, '.git', 'info'), { recursive: true });
    const { spawn } = createFakeSpawn([{ code: 0, stdout: 'https://gitea/other/other.git' }]);

    await expect(checkoutWorkspace({ cwd, config: repoConfig, spawn })).rejects.toMatchObject({
      name: 'VcsError',
      code: VCS_FAILED,
    });
  });
});

// ---------- 凭据不进日志 / 错误 ----------

describe('凭据脱敏', () => {
  it('令牌不出现在日志与错误消息中；失败消息不含 userinfo', async () => {
    const cwd = makeTempDir();
    tempDirs.push(cwd);
    const warnings: string[] = [];
    const logger: CheckoutLogger = { warn: (m) => warnings.push(m) };
    const { spawn } = createFakeSpawn([
      { code: 128, stderr: 'fatal: Authentication failed' },
    ]);

    const err = await checkoutWorkspace({ cwd, config: repoConfig, spawn, logger }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VcsError);
    const message = (err as VcsError).message;

    expect(message).not.toContain(repoConfig.token);
    expect(message).not.toMatch(/oauth2:[^@/]*@/);
    expect(warnings).toHaveLength(0);
  });
});
