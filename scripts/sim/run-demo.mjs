/**
 * 本地全链演示（常驻）：Mongo → 仿真四库 :4310 → 仿真 MCPHub :4320 → 仿真调度 :8201
 * → platform-core :3100 → 门户 LibreChat :3080。
 * 用法：node scripts/sim/run-demo.mjs
 * 退出：Ctrl-C（回收本次启动的子进程；已在运行的 Mongo 不杀）。
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const nodeExe = process.execPath;
const portalDir = path.join(root, 'packages', 'portal', 'librechat');
const logDir = path.join(root, '.tmp', 'demo');
fs.mkdirSync(logDir, { recursive: true });

const children = [];
const start = (tag, cmd, args, opts = {}) => {
  const out = fs.openSync(path.join(logDir, `${tag}.out.log`), 'a');
  const err = fs.openSync(path.join(logDir, `${tag}.err.log`), 'a');
  const child = spawn(cmd, args, {
    cwd: opts.cwd ?? root,
    env: { ...process.env, ...(opts.env ?? {}) },
    stdio: ['ignore', out, err],
  });
  children.push(child);
  console.log(`[demo] ${tag} pid=${child.pid}`);
};

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  const env = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!match || line.trimStart().startsWith('#')) continue;
    env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
  return env;
}

const portOpen = (port) => new Promise((resolve) => {  const s = net.connect(port, '127.0.0.1');
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('error', () => { s.destroy(); resolve(false); });
});

const waitPort = async (port, label, timeoutMs = 60000) => {  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await portOpen(port)) { console.log(`[demo] ${label} :${port} 就绪`); return true; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${label} :${port} 未就绪，见 ${logDir}`);
};

const cleanup = () => {
  for (const c of children) { try { c.kill('SIGTERM'); } catch {} }
};

(async () => {
  const mongoReady = await portOpen(27017);
  if (!mongoReady) {
    const mongod = process.env.DSH_MONGOD_EXE ?? 'mongod';
    const dbpath = process.env.DSH_MONGO_DBPATH
      ?? path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'dsh', 'mongodb-data');
    fs.mkdirSync(dbpath, { recursive: true });
    if (!fs.existsSync(mongod)) throw new Error(`未找到 mongod：${mongod}；请设置 DSH_MONGOD_EXE 或将 mongod 前置到 PATH。`);
    start('mongo', mongod, ['--dbpath', dbpath, '--bind_ip', '127.0.0.1', '--port', '27017']);
    await waitPort(27017, 'mongo');
  }

  start('fourlib', nodeExe, ['scripts/sim/fourlib-sim.mjs']);
  start('mcphub', nodeExe, ['scripts/sim/mcphub-sim.mjs']);
  start('scheduler', nodeExe, ['scripts/sim/scheduler-sim.mjs']);
  await Promise.all([waitPort(4310, 'fourlib'), waitPort(4320, 'mcphub'), waitPort(8201, 'scheduler')]);

  const portalEnv = loadEnvFile(path.join(portalDir, '.env'));
  const env = {
    DSH_ENV: 'local',
    DSH__SERVER__PORT: '3100',
    DSH__FACADE__APIKEY: portalEnv.DSH_FACADE_APIKEY ?? 'sim-facade-key',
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
    DSH__ARCHIVE__STORE__LOCALPATH: path.join(root, '.tmp', 'demo', 'archive'),
    DSH__ARCHIVE__STATE_ROOT: path.join(root, '.tmp', 'demo', 'archive-state'),
  };
  start('platform', nodeExe, ['packages/platform-core/dist/main.js'], { env });
  await waitPort(3100, 'platform');

  if (!fs.existsSync(path.join(portalDir, 'api', 'server', 'index.js'))) {
    throw new Error(`门户入口不存在：${portalDir}`);
  }
  start('portal', nodeExe, ['api/server/index.js'], {
    cwd: portalDir,
    env: { NODE_ENV: 'production', ...portalEnv },
  });
  await waitPort(3080, 'portal', 120000);

  console.log('[demo] DEMO_READY');
  console.log('[demo] 门户       http://127.0.0.1:3080');
  console.log(`[demo] facade     http://127.0.0.1:3100/v1  (Bearer ${env.DSH__FACADE__APIKEY})`);
  console.log('[demo] 四库统计   http://127.0.0.1:4310/stats');
  console.log('[demo] Ctrl-C 结束演示');
  setInterval(() => {}, 1 << 30);
})().catch((error) => {
  console.error('[demo] FAILED', error);
  cleanup();
  process.exit(1);
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(0); });
