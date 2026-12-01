import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { BridgeConfig } from './types.js';
import { EngineRunner } from './runner.js';
import { createServer } from './http-server.js';

/**
 * 端到端核对 runner 拉起顺序：
 * spawn(dshCommand[0], [...dshCommand.slice(1), ...运行时参数])。
 * 固定前缀参数（含带空格的参数）必须排在引擎运行时参数（--profile/--json/-）之前。
 */
const FAKE_DSH = `
import fs from 'node:fs';
const argvOut = process.env.FAKE_ARGV_OUT;
if (argvOut) fs.writeFileSync(argvOut, JSON.stringify(process.argv.slice(1)));
if (process.argv.includes('--version')) { console.log('0.2.1-order-test'); process.exit(0); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lines = [
  '{"type":"session","sessionId":"session-order-1","cwd":"/root"}',
  '{"type":"final","text":"ok"}'
];
for (const l of lines) { console.log(l); await sleep(10); }
process.exit(0);
`;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 等待 fake 子进程落盘 argv 文件（新写脚本偶发被安全软件延迟扫描，给有限重试窗口）。 */
async function waitArgvFile(file: string): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf-8');
    await sleep(100);
  }
  throw new Error(`argv 记录文件未生成: ${file}`);
}

let fakePath: string;
let argvOut: string;
let server: Server;
let base: string;
let workspaceRoot: string;

beforeAll(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cmd-'));
  fakePath = path.join(dir, 'fake-dsh.mjs');
  argvOut = path.join(dir, 'argv.json');
  fs.writeFileSync(fakePath, FAKE_DSH, 'utf-8');

  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cmd-ws-'));
  const config: BridgeConfig = {
    port: 0,
    allowInsecureLocal: true,
    patchPath: null,
    // 可执行文件 + 两个固定前缀参数（第二个刻意带空格）
    dshCommand: [process.execPath, fakePath, '--fixed-a', 'fixed b'],
    workspaceRoot,
    idleTimeoutMs: 1_000,
    maxBodyBytes: 1_048_576,
  };
  const runner = new EngineRunner(config);
  await runner.init();
  server = createServer(runner, config);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('listen 未拿到端口');
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await server.close();
});

describe('runner spawn 参数顺序', () => {
  it('固定前缀参数在前，运行时参数在后；带空格前缀参数整体作为单个 argv 元素', async () => {
    const opened = await fetch(`${base}/v1/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ env: { FAKE_ARGV_OUT: argvOut } }),
    });
    const { sessionId } = (await opened.json()) as { sessionId: string };

    const turn = await fetch(`${base}/v1/sessions/${sessionId}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: '顺序核对' }),
    });
    expect(turn.status).toBe(200);
    const body = await turn.text();
    const errorLine = body
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type?: string; message?: string })
      .find((e) => e.type === 'error');
    expect(errorLine).toBeUndefined();

    const argv = JSON.parse(await waitArgvFile(argvOut)) as string[];
    // argv[0] 为入口脚本（dshCommand[1]），其后是其余固定前缀参数
    expect(argv[0]).toBe(fakePath);
    expect(argv[1]).toBe('--fixed-a');
    expect(argv[2]).toBe('fixed b');
    // 运行时参数恒排在固定前缀之后
    expect(argv.slice(3)).toEqual(['--profile', 'headless', '--json', '-']);
  });
});
