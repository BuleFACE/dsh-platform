import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { VCS_CONFLICT, VCS_UNAVAILABLE, type GitChild, type GitSpawn } from '@dsh/shared';
import { checkinWorkspace, type CheckinLogger } from './workspace-checkin.js';

// ---------- 假 spawn（端口注入，不依赖真实 git 子进程；口径对齐 vcs/git-exec.test.ts） ----------

interface FakeConfig {
  code?: number;
  stdout?: string;
  stderr?: string;
}

interface SpawnCall {
  command: string;
  args: string[];
  options: { cwd?: string; env: NodeJS.ProcessEnv; stdio: ['pipe', 'pipe', 'pipe'] };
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
    calls.push({
      command: 'git',
      args: [...args],
      options: { cwd: options.cwd, env: options.env, stdio: options.stdio },
    });
    setImmediate(() => {
      if (config.stdout !== undefined) child.pushOut(config.stdout);
      if (config.stderr !== undefined) child.pushErr(config.stderr);
      child.close(config.code ?? 0);
    });
    return child;
  };
  return { spawn, calls };
}

function makeRepoDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ws-checkin-'));
  mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  return dir;
}

const TOKEN = 'secret-token-xyz-123456';
const AUTHED_REMOTE = `http://oauth2:${TOKEN}@192.168.66.10:3300/dsh-user-1/proj-demo.git`;
const HEAD_SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 成功路径的固定脚本：status(dirty) → add → status(staged) → commit → rev-parse → push → remote-url。 */
function successScript(remoteStdout: string = AUTHED_REMOTE): FakeConfig[] {
  return [
    { code: 0, stdout: '?? outputs/a_report.docx' },
    { code: 0 },
    { code: 0, stdout: 'M outputs/a_report.docx' },
    { code: 0 },
    { code: 0, stdout: HEAD_SHA },
    { code: 0 },
    { code: 0, stdout: remoteStdout },
  ];
}

describe('B31-I08 轮末 checkin', () => {
  it('1. add argv 精确断言：数组形态、无 shell、含 -f，pathspec 仅 outputs/', async () => {
    const cwd = makeRepoDir();
    tempDirs.push(cwd);
    const { spawn, calls } = createFakeSpawn(successScript());

    const result = await checkinWorkspace({ cwd, sessionId: 'sid-001', turnId: 'turn_abc', spawn });

    expect(result.state).toBe('ready');
    const addCall = calls.find((c) => c.args[0] === 'add');
    expect(addCall).toBeDefined();
    // 数组 argv，不经 shell；-f 必须出现在 add 上
    expect(addCall!.args).toEqual(['add', '-f', '--', 'outputs/']);
    // 无 shell 开关
    expect('shell' in addCall!.options).toBe(false);
    expect(addCall!.options.stdio).toEqual(['pipe', 'pipe', 'pipe']);
  });

  it('2. 成功路径：ready + 提交链接（链接去 userinfo，指向 commit）', async () => {
    const cwd = makeRepoDir();
    tempDirs.push(cwd);
    const { spawn, calls } = createFakeSpawn(successScript());

    const result = await checkinWorkspace({ cwd, sessionId: 'sid-001', turnId: 'turn_abc', spawn });

    expect(result.state).toBe('ready');
    expect(result.commit).toBe(HEAD_SHA);
    expect(result.link).toBe(`http://192.168.66.10:3300/dsh-user-1/proj-demo/commit/${HEAD_SHA}`);
    // 链接绝不指向 scratch，也不含 userinfo
    expect(result.link).not.toContain('oauth2:');
    expect(result.link).not.toContain('outputs/');

    const pushCall = calls.find((c) => c.args[0] === 'push');
    expect(pushCall!.args).toEqual(['push']);
  });

  it('3. 非快进被拒 → VCS_CONFLICT + pending，不抛到 turn 层', async () => {
    const cwd = makeRepoDir();
    tempDirs.push(cwd);
    const { spawn } = createFakeSpawn([
      { code: 0, stdout: '?? outputs/a_report.docx' },
      { code: 0 },
      { code: 0, stdout: 'M outputs/a_report.docx' },
      { code: 0 },
      { code: 0, stdout: HEAD_SHA },
      { code: 128, stderr: '! [rejected] main -> main (non-fast-forward)' },
    ]);

    const result = await checkinWorkspace({ cwd, sessionId: 'sid-002', turnId: 'turn_def', spawn });

    expect(result.state).toBe('pending');
    expect(result.errorCode).toBe(VCS_CONFLICT);
    expect(result.commit).toBe(HEAD_SHA);
  });

  it('4. 远端不可达 → VCS_UNAVAILABLE + pending', async () => {
    const cwd = makeRepoDir();
    tempDirs.push(cwd);
    const { spawn } = createFakeSpawn([
      { code: 0, stdout: '?? outputs/a_report.docx' },
      { code: 0 },
      { code: 0, stdout: 'M outputs/a_report.docx' },
      { code: 0 },
      { code: 0, stdout: HEAD_SHA },
      { code: 128, stderr: "fatal: unable to access 'http://host/repo.git/': Could not resolve host: host" },
    ]);

    const result = await checkinWorkspace({ cwd, sessionId: 'sid-003', turnId: 'turn_ghi', spawn });

    expect(result.state).toBe('pending');
    expect(result.errorCode).toBe(VCS_UNAVAILABLE);
  });

  it('5. 令牌不出现在日志与错误串（redact 脱敏）', async () => {
    const cwd = makeRepoDir();
    tempDirs.push(cwd);
    const warnings: string[] = [];
    const logger: CheckinLogger = { warn: (m) => warnings.push(m) };
    const taintedStderr = `fatal: Authentication failed for 'http://oauth2:${TOKEN}@host/proj.git/'`;
    const { spawn } = createFakeSpawn([
      { code: 0, stdout: '?? outputs/a_report.docx' },
      { code: 0 },
      { code: 0, stdout: 'M outputs/a_report.docx' },
      { code: 0 },
      { code: 0, stdout: HEAD_SHA },
      { code: 128, stderr: taintedStderr },
    ]);

    const result = await checkinWorkspace({
      cwd,
      sessionId: 'sid-004',
      turnId: 'turn_jkl',
      spawn,
      logger,
    });

    expect(result.state).toBe('pending');
    const allText = [result.message ?? '', ...warnings].join('\n');
    expect(allText).not.toContain(TOKEN);
    expect(allText).not.toMatch(/oauth2:[^@/]*@/);
  });

  it('6. work/ out/ in/ 不进 add 列表；push 无 force / +refspec', async () => {
    const cwd = makeRepoDir();
    tempDirs.push(cwd);
    const { spawn, calls } = createFakeSpawn(successScript());

    await checkinWorkspace({ cwd, sessionId: 'sid-005', turnId: 'turn_mno', spawn });

    for (const call of calls) {
      for (const scratch of ['work/', 'out/', 'in/']) {
        expect(call.args).not.toContain(scratch);
      }
    }
    const pushCall = calls.find((c) => c.args[0] === 'push');
    expect(pushCall!.args).not.toContain('--force');
    expect(pushCall!.args).not.toContain('--force-with-lease');
    for (const arg of pushCall!.args) {
      expect(arg.startsWith('+')).toBe(false);
    }
  });

  it('7. 无变更则跳过：不 add / 不 commit / 不 push，无空提交', async () => {
    const cwd = makeRepoDir();
    tempDirs.push(cwd);
    const { spawn, calls } = createFakeSpawn([{ code: 0, stdout: '' }]);

    const result = await checkinWorkspace({ cwd, sessionId: 'sid-006', turnId: 'turn_pqr', spawn });

    expect(result.state).toBe('skipped');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args[0]).toBe('status');
    expect(calls.some((c) => c.args[0] === 'add')).toBe(false);
    expect(calls.some((c) => c.args[0] === 'commit')).toBe(false);
    expect(calls.some((c) => c.args[0] === 'push')).toBe(false);
  });

  it('8. lite 边界：目录非 git 仓 → 零 git 调用，skipped', async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'ws-checkin-norepo-'));
    tempDirs.push(cwd);
    const { spawn, calls } = createFakeSpawn();

    const result = await checkinWorkspace({ cwd, sessionId: 'sid-007', spawn });

    expect(result.state).toBe('skipped');
    expect(calls).toHaveLength(0);
  });

  it('9. commit 信息含会话 id + 轮次，不含令牌', async () => {
    const cwd = makeRepoDir();
    tempDirs.push(cwd);
    const { spawn, calls } = createFakeSpawn(successScript());

    await checkinWorkspace({ cwd, sessionId: 'sid-008', turnId: 'turn_stu', spawn });

    const commitCall = calls.find((c) => c.args[0] === 'commit');
    const message = commitCall!.args[2]!;
    expect(message).toContain('session=sid-008');
    expect(message).toContain('turn=turn_stu');
    expect(message).not.toContain(TOKEN);
  });
});
