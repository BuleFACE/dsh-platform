/**
 * 本地全链仿真启动器。
 *
 * `pnpm sim`            起 fourlib-sim + mcphub-sim + scheduler-sim + platform-core 并常驻
 * `pnpm sim:verify`     起全链 → 发一轮 OpenAI facade 对话 → 断言四库检索命中 → 退出
 * `--no-build`          跳过 platform-core 构建（默认构建，保证跑的是当前源码）
 *
 * 依赖：Node 24、已构建的 packages/scheduler/dist（由 pnpm build 生成）。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const verify = process.argv.includes('--verify');
const noBuild = process.argv.includes('--no-build');
const children = [];
const logs = [];

function log(name, line) {
  const text = `[${name}] ${line}`;
  logs.push(text);
  console.log(text);
}

function runBuild() {
  if (noBuild) return;
  const cmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const result = spawnSync(cmd, ['--filter', '@dsh/platform-core', 'build'], { cwd: root, stdio: 'inherit', shell: false });
  if (result.status !== 0) throw new Error('platform-core 构建失败');
}

function start(name, command, args, env) {
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.on('data', (chunk) => {
    for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) log(name, line);
  });
  child.stderr.on('data', (chunk) => {
    for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) log(`${name}:err`, line);
  });
  child.on('exit', (code) => {
    if (code !== 0 && code !== null) log(name, `退出码 ${code}`);
  });
  children.push({ name, child });
  return child;
}

async function waitHealth(name, url, timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // 继续等
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`${name} 健康检查超时: ${url}`);
}

async function shutdown(code) {
  for (const { child } of children.reverse()) {
    if (!child.killed) child.kill('SIGTERM');
  }
  await new Promise((resolve) => setTimeout(resolve, 1500));
  process.exit(code);
}

async function smoke() {
  const chat = await fetch('http://127.0.0.1:3100/v1/chat/completions', {
    method: 'POST',
    headers: {
      authorization: 'Bearer sim-facade-key',
      'content-type': 'application/json',
      'x-request-id': 'sim-verify-1',
    },
    body: JSON.stringify({ model: 'dsh-default', stream: false, messages: [{ role: 'user', content: '四库检索测试' }] }),
  });
  const body = await chat.text();
  if (!chat.ok) throw new Error(`facade 对话失败 ${chat.status}: ${body.slice(0, 300)}`);

  const stats = await (await fetch('http://127.0.0.1:4310/stats')).json();
  if (stats.knowledge < 1 || stats.rule < 1 || stats.param < 1) {
    throw new Error(`四库检索未触发: ${JSON.stringify(stats)}`);
  }
  const mcpRes = await fetch('http://127.0.0.1:4320/v1/tools', {
    headers: { authorization: 'Bearer sim-mcp-token' },
  });
  if (!mcpRes.ok) throw new Error(`MCPHub 仿真工具目录失败 ${mcpRes.status}`);
  await mcpRes.json();
  const mcp = await (await fetch('http://127.0.0.1:4320/stats')).json();
  if (mcp.tools < 1) throw new Error(`MCPHub 仿真未被调用: ${JSON.stringify(mcp)}`);

  console.log(`SIM_VERIFY_OK ${JSON.stringify({ facadeStatus: chat.status, sseBytes: body.length, fourlib: stats, mcphub: mcp })}`);
}

async function main() {
  runBuild();
  if (!existsSync(join(root, 'packages/platform-core/dist/main.js'))) throw new Error('缺少 platform-core/dist/main.js');
  if (!existsSync(join(root, 'packages/scheduler/dist/main.js'))) throw new Error('缺少 packages/scheduler/dist，先执行 pnpm build');

  start('fourlib', process.execPath, [join(root, 'scripts/sim/fourlib-sim.mjs')], {
    FOURLIB_SIM_PORT: '4310',
    FOURLIB_SIM_TOKEN: 'sim-token',
  });
  start('mcphub', process.execPath, [join(root, 'scripts/sim/mcphub-sim.mjs')], {
    SIM_MCPHUB_PORT: '4320',
    SIM_MCPHUB_TOKEN: 'sim-mcp-token',
  });
  start('scheduler', process.execPath, [join(root, 'scripts/sim/scheduler-sim.mjs')], {
    SIM_SCHEDULER_PORT: '8201',
    SIM_SCHEDULER_TOKEN: 'sim-scheduler-token',
  });

  await waitHealth('fourlib', 'http://127.0.0.1:4310/healthz');
  await waitHealth('mcphub', 'http://127.0.0.1:4320/healthz');
  await waitHealth('scheduler', 'http://127.0.0.1:8201/healthz');

  const env = {
    DSH_ENV: 'local',
    DSH__SERVER__PORT: '3100',
    DSH__FACADE__APIKEY: 'sim-facade-key',
    DSH__ENGINE__ADAPTER: 'mock',
    DSH__ENGINE__RESOLVER: 'static',
    DSH__ENGINE__SCHEDULERURL: 'http://127.0.0.1:8201',
    DSH__ENGINE__SCHEDULERTOKEN: 'sim-scheduler-token',
    DSH__GATEWAY__KNOWLEDGE__ENABLED: 'true',
    DSH__GATEWAY__KNOWLEDGE__ENDPOINT: 'http://127.0.0.1:4310',
    DSH__GATEWAY__KNOWLEDGE__TOKEN: 'sim-token',
    DSH__GATEWAY__RULE__ENABLED: 'true',
    DSH__GATEWAY__RULE__ENDPOINT: 'http://127.0.0.1:4310',
    DSH__GATEWAY__RULE__TOKEN: 'sim-token',
    DSH__GATEWAY__PARAM__ENABLED: 'true',
    DSH__GATEWAY__PARAM__ENDPOINT: 'http://127.0.0.1:4310',
    DSH__GATEWAY__PARAM__TOKEN: 'sim-token',
    DSH__GATEWAY__MNEMON__ENDPOINT: 'http://127.0.0.1:4310',
    DSH__GATEWAY__MNEMON__TOKEN: 'sim-token',
    DSH__ARCHIVE__STORE__TYPE: 'local',
    DSH__ARCHIVE__STORE__LOCALPATH: join(root, '.tmp/sim/archive'),
    DSH__ARCHIVE__STATE_ROOT: join(root, '.tmp/sim/archive-state'),
  };
  start('platform', process.execPath, [join(root, 'packages/platform-core/dist/main.js')], env);
  await waitHealth('platform', 'http://127.0.0.1:3100/healthz', 60000);

  console.log('SIM_READY platform=http://127.0.0.1:3100 fourlib=http://127.0.0.1:4310 mcphub=http://127.0.0.1:4320 scheduler=http://127.0.0.1:8201');
  if (verify) {
    await smoke();
    await shutdown(0);
  }
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));
process.on('exit', () => {
  for (const { child } of children) if (!child.killed) child.kill('SIGTERM');
});

main().catch(async (error) => {
  console.error(`SIM_FAILED ${error instanceof Error ? error.message : String(error)}`);
  await shutdown(1);
});
