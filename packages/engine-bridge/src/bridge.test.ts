import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { BridgeConfig } from './types.js';
import { EngineRunner, type Purger } from './runner.js';
import { createServer } from './http-server.js';

const FAKE_DSH = `
import fs from 'node:fs';
const scenario = process.env.FAKE_DSH_SCENARIO || 'events';
const argvOut = process.env.FAKE_DSH_ARGV_OUT;
if (argvOut) fs.writeFileSync(argvOut, JSON.stringify(process.argv.slice(2)));
if (process.argv.includes('--version')) { console.log('0.2.1-test'); process.exit(0); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const envOut = process.env.FAKE_DSH_ENV_OUT;
if (envOut) fs.writeFileSync(envOut, JSON.stringify(process.env));
if (scenario === 'crash') { console.error('boom-stderr-line'); process.exit(3); }
if (scenario === 'envdump') { process.exit(0); }
if (scenario === 'hang') { setInterval(() => {}, 1000); }
const lines = [
  '{"type":"session","sessionId":"session-real-123","cwd":"/root"}',
  '{"type":"status","phase":"turn_start","turn":1}',
  '{"type":"thinking","text":"reading file"}',
  '{"type":"tool_call","callId":"c1","tool":"read","input":{"file_path":"/tmp/x.txt"}}',
  '{"type":"tool_result","callId":"c1","status":"completed","result":"1: hello-from-file"}',
  '{"type":"text","text":"第一行是 hello-from-file"}',
  '{"type":"final","text":"hello-from-file"}'
];
if (scenario !== 'hang') {
  for (const l of lines) { console.log(l); await sleep(15); }
  process.exit(0);
}
`;

let fakePath: string;
let argvOut: string;

interface BridgeHandle {
  server: Server;
  base: string;
  runner: EngineRunner;
  workspaceRoot: string;
}

async function startBridge(idleTimeoutMs = 800): Promise<BridgeHandle> {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-ws-'));
  const config: BridgeConfig = {
    port: 0,
    allowInsecureLocal: true,
    patchPath: null,
    dshCommand: [process.execPath, fakePath],
    workspaceRoot,
    idleTimeoutMs,
    maxBodyBytes: 1_048_576,
  };
  const runner = new EngineRunner(config);
  await runner.init();
  const server = createServer(runner, config);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('listen 未拿到端口');
  return { server, base: `http://127.0.0.1:${addr.port}`, runner, workspaceRoot };
}

async function postSession(base: string, body: Record<string, unknown>): Promise<{ status: number; json: { sessionId: string; cwd?: string } }> {
  const res = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as { sessionId: string; cwd?: string } };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function postTurn(base: string, sid: string, body: Record<string, unknown>) {
  const res = await fetch(`${base}/v1/sessions/${sid}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const lines = text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  return { status: res.status, lines };
}

/**
 * 最小探针：验证当前运行时是否具备文件删除能力。
 * 在仓库内 `.tmp-vitest` 建临时文件 → unlinkSync → 复查 existsSync；
 * true 表示删除可用，false 表示删除类 syscall 被环境拦截（不抛错但文件残留）。
 * 探针文件用完尽力清理，清不掉不影响断言。
 */
function deleteProbeAvailable(): boolean {
  const tmpRoot = path.join(process.cwd(), '..', '..', '.tmp-vitest');
  fs.mkdirSync(tmpRoot, { recursive: true });
  const probeFile = path.join(tmpRoot, `delete-probe-${randomUUID()}.txt`);
  try {
    fs.writeFileSync(probeFile, 'probe');
    fs.unlinkSync(probeFile);
    return !fs.existsSync(probeFile);
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(probeFile, { force: true });
    } catch {
      // 清不掉不影响断言
    }
  }
}

describe('engine-bridge', () => {
  let bridge: BridgeHandle;

  beforeAll(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-'));
    fakePath = path.join(dir, 'fake-dsh.mjs');
    argvOut = path.join(dir, 'argv.json');
    fs.writeFileSync(fakePath, FAKE_DSH, 'utf-8');
  });

  afterAll(async () => {
    await bridge.server.close();
  });

  it('GET /healthz 返回 ok 与 dsh 版本', async () => {
    bridge = await startBridge();
    const res = await fetch(`${bridge.base}/healthz`);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({ ok: true, engine: 'dsh', version: '0.2.1-test' });
  });

  it('完整 turn：bridge.session 首行 + tool_call/tool_result/final 透传', async () => {
    const { json } = await postSession(bridge.base, {});
    const sid: string = json.sessionId;
    expect(sid).toMatch(/^session-/);

    const { status, lines } = await postTurn(bridge.base, sid, { input: '读 /tmp/x.txt 告诉我第一行' });
    expect(status).toBe(200);

    expect(lines[0]).toMatchObject({ type: 'bridge.session', sessionId: sid });
    const types = lines.map((l) => l.type);
    expect(types).toContain('tool_call');
    expect(types).toContain('tool_result');
    expect(types.indexOf('tool_call')).toBeLessThan(types.indexOf('tool_result'));
    expect(lines.at(-1)).toMatchObject({ type: 'final', text: 'hello-from-file' });

    const toolCall = lines.find((l) => l.type === 'tool_call');
    expect(toolCall).toMatchObject({ tool: 'read', input: { file_path: '/tmp/x.txt' } });
  });

  it('同 sessionId 第二轮走磁盘续接：argv 携带 --session-id 真实会话 id', async () => {
    const { json } = await postSession(bridge.base, { env: { FAKE_DSH_ARGV_OUT: argvOut } });
    const sid: string = json.sessionId;
    await postTurn(bridge.base, sid, { input: '第一轮' });

    await postTurn(bridge.base, sid, { input: '第二轮：刚才读到什么？' });
    const argv = JSON.parse(fs.readFileSync(argvOut, 'utf-8'));
    expect(argv).toContain('--session-id');
    expect(argv[argv.indexOf('--session-id') + 1]).toBe('session-real-123');
    expect(argv).toContain('--profile');
    expect(argv).toContain('headless');
    expect(argv).toContain('--json');
  });

  it('dsh 异常退出：流末下发 ABNORMAL_EXIT 并附带 stderr', async () => {
    const { json } = await postSession(bridge.base, { env: { FAKE_DSH_SCENARIO: 'crash' } });
    const { lines } = await postTurn(bridge.base, json.sessionId, { input: '触发崩溃' });
    const last = lines.at(-1);
    expect(last).toMatchObject({ type: 'error', code: 'ABNORMAL_EXIT' });
    expect(last.stderr).toContain('boom-stderr-line');
  });

  it('空闲断流超时：下发 IDLE_TIMEOUT 并杀掉进程', async () => {
    const short = await startBridge(300);
    try {
      const { json } = await postSession(short.base, { env: { FAKE_DSH_SCENARIO: 'hang' } });
      const { lines } = await postTurn(short.base, json.sessionId, { input: '挂起任务' });
      const last = lines.at(-1);
      expect(last).toMatchObject({ type: 'error', code: 'IDLE_TIMEOUT' });
    } finally {
      await short.server.close();
    }
  });

  it('DELETE /v1/sessions/{sid} 返回 204 并移除登记（磁盘数据保留）', async () => {
    const { json } = await postSession(bridge.base, {});
    const sid: string = json.sessionId;
    expect(bridge.runner.getSession(sid)).toBeDefined();

    const res = await fetch(`${bridge.base}/v1/sessions/${sid}`, { method: 'DELETE' });
    expect(res.status).toBe(204);
    expect(bridge.runner.getSession(sid)).toBeUndefined();
  });

  it('DELETE 未知会话返回 404 NOT_FOUND（重复关闭可观测桥内已清空）', async () => {
    const { json } = await postSession(bridge.base, {});
    const sid: string = json.sessionId;
    const first = await fetch(`${bridge.base}/v1/sessions/${sid}`, { method: 'DELETE' });
    expect(first.status).toBe(204);

    const again = await fetch(`${bridge.base}/v1/sessions/${sid}`, { method: 'DELETE' });
    expect(again.status).toBe(404);
    const body = await again.json();
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('cwd 越界（/etc、../、/root/.dsh）→ 400 INVALID_CWD', async () => {
    for (const bad of ['/etc', '../escape', '/root/.dsh', '/workspace/../../etc']) {
      const res = await fetch(`${bridge.base}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: bad }),
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.code).toBe('INVALID_CWD');
    }
  });

  it('正常会话：cwd 落到 <workspaceRoot>/<sid>，work/out/in 子目录存在', async () => {
    const { json } = await postSession(bridge.base, {});
    const sid: string = json.sessionId;
    expect(json.cwd).toBe(path.join(bridge.workspaceRoot, sid));
    for (const sub of ['work', 'out', 'in']) {
      expect(fs.existsSync(path.join(json.cwd ?? '', sub))).toBe(true);
    }
  });

  it('普通 close 保留目录、续接复用文件；purge=1 按真实删除能力返回 204（目录已删）或 500 PURGE_FAILED（删除能力不可用）', async () => {
    const { json } = await postSession(bridge.base, {});
    const sid: string = json.sessionId;
    const cwd: string = json.cwd ?? '';
    fs.writeFileSync(path.join(cwd, 'out', 'note.txt'), 'keep-me');

    const close = await fetch(`${bridge.base}/v1/sessions/${sid}`, { method: 'DELETE' });
    expect(close.status).toBe(204);
    // 普通 close：目录与文件保留
    expect(fs.existsSync(path.join(cwd, 'out', 'note.txt'))).toBe(true);

    const resume = await postSession(bridge.base, { sessionId: sid });
    expect(resume.json.cwd).toBe(cwd);
    expect(fs.readFileSync(path.join(cwd, 'out', 'note.txt'), 'utf-8')).toBe('keep-me');

    const purged = await fetch(`${bridge.base}/v1/sessions/${sid}?purge=1`, { method: 'DELETE' });
    if (purged.status === 204) {
      // 删除能力可用：目录必须真实消失；绝不允许「204 且目录还在」
      expect(fs.existsSync(cwd)).toBe(false);
    } else {
      // 删除能力不可用：必须是 500 PURGE_FAILED，且探针证明本运行时删除被拦截；目录残留可接受
      expect(purged.status).toBe(500);
      const body = await purged.json();
      expect(body.error.code).toBe('PURGE_FAILED');
      expect(deleteProbeAvailable()).toBe(false);
    }
  });

  it('purge 目录连续失败：DELETE purge=1 返回 500 PURGE_FAILED，不假成功', async () => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-ws-purge-'));
    const config: BridgeConfig = {
      port: 0,
      allowInsecureLocal: true,
      patchPath: null,
      dshCommand: [process.execPath, fakePath],
      workspaceRoot,
      idleTimeoutMs: 800,
      maxBodyBytes: 1_048_576,
      exitWaitMs: 1_000,
      killWaitMs: 500,
    };
    let purgeCalls = 0;
    const failingPurger: Purger = () => {
      purgeCalls += 1;
      throw new Error('EBUSY: mock 目录被占用');
    };
    const purgerRunner = new EngineRunner(config, undefined, failingPurger);
    await purgerRunner.init();
    const purgerServer = createServer(purgerRunner, config);
    await new Promise<void>((resolve) => purgerServer.listen(0, '127.0.0.1', resolve));
    const addr = purgerServer.address();
    if (!addr || typeof addr === 'string') throw new Error('listen 未拿到端口');
    const purgerBase = `http://127.0.0.1:${addr.port}`;
    try {
      const opened = await postSession(purgerBase, {});
      const sid: string = opened.json.sessionId;
      const res = await fetch(`${purgerBase}/v1/sessions/${sid}?purge=1`, { method: 'DELETE' });
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.error.code).toBe('PURGE_FAILED');
      // 首轮立即尝试 + 3 次退避重试，共 4 次删除尝试
      expect(purgeCalls).toBe(4);
    } finally {
      await purgerServer.close();
    }
  });

  it('新会话 open 不删除其他会话目录：A close 默认保留后，开 B 不清扫 A 的文件', async () => {
    const a = await postSession(bridge.base, {});
    const sidA: string = a.json.sessionId;
    const cwdA: string = a.json.cwd ?? '';
    fs.writeFileSync(path.join(cwdA, 'out', 'keep.txt'), 'kept-by-design');

    const closeA = await fetch(`${bridge.base}/v1/sessions/${sidA}`, { method: 'DELETE' });
    expect(closeA.status).toBe(204);

    const b = await postSession(bridge.base, {});
    const sidB: string = b.json.sessionId;
    expect(sidB).not.toBe(sidA);
    // 不做自动清扫：A 目录与文件原样保留，B 目录独立
    expect(fs.existsSync(path.join(cwdA, 'out', 'keep.txt'))).toBe(true);
    expect(fs.existsSync(path.join(b.json.cwd ?? '', 'out'))).toBe(true);
  });

  it('空 input 返回 400；未知路由返回 404', async () => {
    const { json } = await postSession(bridge.base, {});
    const bad = await fetch(`${bridge.base}/v1/sessions/${json.sessionId}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: '   ' }),
    });
    expect(bad.status).toBe(400);
    const badBody = await bad.json();
    expect(badBody.error.code).toBe('MISSING_INPUT');

    const miss = await fetch(`${bridge.base}/v1/nope`, { method: 'GET' });
    expect(miss.status).toBe(404);
  });

  it('BLK-9：同 session 在途 turn 未结束 → 第二轮 409 SESSION_BUSY，不新增第二个子进程', async () => {
    const hang = await startBridge(5_000);
    try {
      const { json } = await postSession(hang.base, { env: { FAKE_DSH_SCENARIO: 'hang' } });
      const sid: string = json.sessionId;

      const first = fetch(`${hang.base}/v1/sessions/${sid}/turns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: '挂起任务' }),
      });
      await sleep(150); // 等首个子进程起来并保持在途
      expect(hang.runner.hasActiveTurn(sid)).toBe(true);

      const second = await fetch(`${hang.base}/v1/sessions/${sid}/turns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: '第二轮' }),
      });
      expect(second.status).toBe(409);
      const secondBody = await second.json();
      expect(secondBody.error.code).toBe('SESSION_BUSY');

      // 忙锁仍在：第二轮未起新进程，首个 turn 继续在途
      expect(hang.runner.hasActiveTurn(sid)).toBe(true);
      await hang.runner.closeSession(sid);
      await first.catch(() => undefined);
    } finally {
      await hang.server.close();
    }
  });

  it('IMP-17：敏感/受保护环境变量经请求拒绝（400 FORBIDDEN_ENV）；父进程非白名单凭据不进子进程', async () => {
    const sensitive: Record<string, string>[] = [
      { DOUBAO_API_KEY: 'leak' },
      { X_TOKEN: 'tok' },
      { MY_SECRET: 's' },
      { PATH: '/evil' },
      { 'BAD KEY': 'v' },
    ];
    for (const env of sensitive) {
      const res = await fetch(`${bridge.base}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ env }),
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.code).toBe('FORBIDDEN_ENV');
    }

    // 父进程注入一个非白名单秘密变量；请求侧普通变量可透传，秘密变量不得进入子进程环境
    process.env.REVIEW_PARENT_SECRET = 'parent-secret-xyz';
    try {
      const envOut = path.join(bridge.workspaceRoot, `env-${randomUUID()}.json`);
      const opened = await postSession(bridge.base, {
        env: { FAKE_DSH_SCENARIO: 'envdump', FAKE_DSH_ENV_OUT: envOut, REVIEW_PUBLIC: 'public-ok' },
      });
      await postTurn(bridge.base, opened.json.sessionId, { input: 'env-check' });

      const childEnv = JSON.parse(fs.readFileSync(envOut, 'utf-8')) as Record<string, string | undefined>;
      expect(childEnv.REVIEW_PARENT_SECRET).toBeUndefined();
      expect(childEnv.REVIEW_PUBLIC).toBe('public-ok');
    } finally {
      delete process.env.REVIEW_PARENT_SECRET;
    }
  });
});
