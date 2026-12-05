#!/usr/bin/env node
/**
 * B30-I15 · 端到端验收主编排（node 内置模块零依赖；跨 Windows / Linux 同一套）。
 *
 * 串起最小集全链路（草案 §4.3 I15、§8 风险 10/11）：
 *   01 健康探测（platform-core / engine-bridge `/healthz`）
 *   02 compose 起栈（或对已起栈跳过编排）
 *   02b `dsh login`：服务凭据换平台令牌落本地（03/03b/04 走 v1 面，只认 Bearer）
 *   03 `dsh agent create` 建服务账号 / 预设
 *   04 `dsh plugin set` 给预设装 / 改插件配置（含一个 MCP 服务条目）
 *   05 restart-required 重启池键进程（I10 口径：禁 HMR，不是热生效）
 *   06 MCP probe（必经步骤；未拿到工具整体判 FAIL，不是 SKIP）
 *   07 SDK `Agent.create().run()` 第一轮，校验 NDJSON 事件流
 *   08 同一会话续接第二轮，校验上下文延续
 *   09 汇总：每步 PASS / FAIL / SKIP，末行一行机读结论
 *
 * 两种模式：
 *   `--dry-run`（缺省）只做参数校验 + 打印将要执行的命令序列，不发网络请求、不起子进程；
 *     退出码 0 = 参数合法，2 = 参数 / 配置非法。
 *   `--run`（或 `DSH_E2E_MODE=run`）在测试 VM 对真实栈执行；本机无 docker / kubectl /
 *     alpha.3 二进制，禁止在本机伪造真机结果。
 *
 * 本轮用回声 provider（`DSH_ECHO_PROVIDER=1`，缺省即 1），不接真模型；接真模型的切换点见
 * `scripts/b30/e2e/README.md` 第 8 节。
 *
 * B30-I19 口径：agent ↔ preset 最小绑定已持久化——03 建账号时带 presetId，03b `agent show`
 * 回读详情断言绑定一致，04 用回读到的 presetId 跑 `plugin set`；不再因拿不到 presetId 而 SKIP。
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const EXIT_OK = 0;
const EXIT_USAGE = 2;

// ───────────────────────────── 参数 / 环境解析 ─────────────────────────────

function parseArgv(argv) {
  const opts = {};
  const valueFlags = new Set([
    'base-url', 'bridge-url', 'compose-file', 'compose-project', 'org', 'agent-name',
    'from', 'plugin-name', 'plugin-package', 'service', 'mcp-transport', 'mcp-url',
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    let key;
    let value;
    if (eq > 2) {
      key = token.slice(2, eq);
      value = token.slice(eq + 1);
    } else {
      key = token.slice(2);
    }
    if (value !== undefined) opts[key] = value;
    else if (valueFlags.has(key) && argv[i + 1] !== undefined) {
      opts[key] = argv[i + 1];
      i += 1;
    } else {
      opts[key] = true;
    }
  }
  return opts;
}

function truthy(value) {
  return ['1', 'true', 'on', 'yes'].includes(String(value ?? '').toLowerCase());
}

function readConfig(opts, env) {
  const composeFile = opts['compose-file'] || env.DSH_COMPOSE_FILE
    || 'deploy/compose/docker-compose.yml';
  return {
    mode: opts.mode || (opts['dry-run'] ? 'dry-run' : opts.run ? 'run' : env.DSH_E2E_MODE || 'dry-run'),
    baseUrl: (opts['base-url'] || env.DSH_BASE_URL || 'http://127.0.0.1:3100').replace(/\/+$/, ''),
    bridgeUrl: (opts['bridge-url'] || env.DSH_BRIDGE_URL || 'http://127.0.0.1:8100').replace(/\/+$/, ''),
    composeFile,
    composeProject: opts['compose-project'] || env.DSH_COMPOSE_PROJECT || 'dsh-b30',
    composeSkip: truthy(env.DSH_COMPOSE_SKIP),
    org: opts.org || env.DSH_ORG || 'org-a',
    agentName: opts['agent-name'] || env.DSH_AGENT_NAME || 'e2e-agent',
    fromTemplate: opts.from || env.DSH_AGENT_FROM || 'tool-assisted',
    pluginName: opts['plugin-name'] || env.DSH_PLUGIN_NAME || 'mcp-kb',
    pluginPackage: opts['plugin-package'] || env.DSH_PLUGIN_PACKAGE || '@deepseek-ai/dsh-mcp-client',
    mcpName: opts.service || env.DSH_MCP_NAME || 'demo-mcp',
    mcpTransport: (opts['mcp-transport'] || env.DSH_MCP_TRANSPORT || 'http').toLowerCase(),
    // B30-I20：缺省指向 compose 内 mcp-demo 演示占位端点（回环映射 127.0.0.1:8300）；
    // 该服务是演示占位不是 MCP 本体，鉴权 / 审计留后续。k3s 形态无此容器时经 DSH_MCP_URL 覆盖。
    mcpUrl: opts['mcp-url'] || env.DSH_MCP_URL || 'http://127.0.0.1:8300/mcp',
    echoProvider: env.DSH_ECHO_PROVIDER ?? '1',
    internalToken: env.DSH_INTERNAL_TOKEN || '',
    // B30-I23：03 之前先 `dsh login`（服务凭据换平台令牌落本地）；缺省取 compose bootstrap 种子。
    clientId: env.BOOTSTRAP_CLIENT_ID || env.DSH_CLIENT_ID || '',
    clientSecret: env.BOOTSTRAP_CLIENT_SECRET || env.DSH_CLIENT_SECRET || '',
    scope: env.DSH_SCOPE || 'agent:rw,preset:rw',
    timeoutMs: Number(env.DSH_TIMEOUT || 30000),
    cliBin: env.DSH_CLI_BIN || 'dsh',
    cliArgs: env.DSH_CLI_ARGS ? env.DSH_CLI_ARGS.split(',').map((s) => s.trim()).filter(Boolean) : [],
    workDir: env.DSH_E2E_WORKDIR || path.join(os.tmpdir(), 'dsh-b30-e2e'),
  };
}

function validateConfig(cfg) {
  const problems = [];
  for (const [label, raw] of [['baseUrl', cfg.baseUrl], ['bridgeUrl', cfg.bridgeUrl]]) {
    try { new URL(raw); } catch { problems.push(`${label} 不是合法地址：${raw}`); }
  }
  if (!['stdio', 'http'].includes(cfg.mcpTransport)) {
    problems.push(`mcpTransport 只支持 stdio / http，收到 ${cfg.mcpTransport}`);
  }
  if (!['1', '0', 'true', 'false'].includes(String(cfg.echoProvider).toLowerCase())) {
    problems.push(`DSH_ECHO_PROVIDER 取值非法：${cfg.echoProvider}`);
  }
  if (cfg.mode === 'run' && cfg.internalToken === '') {
    problems.push('run 模式需要内部令牌（$DSH_INTERNAL_TOKEN），turn 回流只认 X-Internal-Token');
  }
  return problems;
}

// ───────────────────────────── 小件 ─────────────────────────────

function sh(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  return { code: result.status ?? 1, stdout: result.stdout || '', stderr: result.stderr || '' };
}

async function httpGet(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    const body = await res.text();
    return { ok: res.ok, status: res.status, body };
  } catch (error) {
    return { ok: false, status: 0, body: String(error && error.message || error) };
  } finally {
    clearTimeout(timer);
  }
}

function extractJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

function printPlan(cmd, args) {
  console.log(`  $ ${cmd} ${args.join(' ')}`);
}

const ALLOWED_EVENT_TYPES = new Set([
  'status', 'thinking', 'text', 'tool_call', 'tool_result', 'final', 'error',
  'subagent_started', 'subagent_finished',
]);

const cfg = readConfig(parseArgv(process.argv.slice(2)), process.env);
const dryRun = cfg.mode !== 'run';

// ───────────────────────────── 步骤登记 ─────────────────────────────

const ctx = {
  agentId: '',
  presetId: '',
  sessionId: '',
  round1: null,
  round2: null,
};

const steps = [];
function step(id, title, fn) { steps.push({ id, title, fn }); }

// 00 配置自检
step('00-config', '配置自检（地址 / transport / 回声开关 / 令牌）', () => {
  const problems = validateConfig(cfg);
  if (problems.length > 0) {
    return { status: 'FAIL', detail: problems.join('；') };
  }
  return {
    status: 'PASS',
    detail: `baseUrl=${cfg.baseUrl} bridgeUrl=${cfg.bridgeUrl} echoProvider=${cfg.echoProvider} mcpTransport=${cfg.mcpTransport}`,
  };
});

// 01 健康探测
step('01-health', '健康探测：platform-core / engine-bridge `/healthz`', async () => {
  if (dryRun) {
    printPlan('curl', ['-fsS', `${cfg.baseUrl}/healthz`]);
    printPlan('curl', ['-fsS', `${cfg.bridgeUrl}/healthz`]);
    return { status: 'PLANNED', detail: 'dry-run：不发请求' };
  }
  const [platform, bridge] = await Promise.all([
    httpGet(`${cfg.baseUrl}/healthz`, cfg.timeoutMs),
    httpGet(`${cfg.bridgeUrl}/healthz`, cfg.timeoutMs),
  ]);
  const ok = platform.ok && bridge.ok;
  const detail = `platform=${platform.status} bridge=${bridge.status}`;
  return ok ? { status: 'PASS', detail } : { status: 'FAIL', detail: `${detail}；任一健康端点非 200` };
});

// 02 compose 起栈
step('02-compose-up', 'compose 起栈（`docker compose up -d`）', async () => {
  if (cfg.composeSkip) {
    return { status: 'SKIP', detail: 'DSH_COMPOSE_SKIP=1：栈已在运行，跳过编排' };
  }
  const composeArgs = ['compose', '-f', cfg.composeFile, '-p', cfg.composeProject];
  if (dryRun) {
    printPlan('docker', [...composeArgs, 'up', '-d']);
    printPlan('docker', [...composeArgs, 'ps']);
    return { status: 'PLANNED', detail: 'dry-run：不起栈' };
  }
  const up = sh('docker', [...composeArgs, 'up', '-d']);
  if (up.code !== 0) {
    return { status: 'FAIL', detail: `compose up 退出码 ${up.code}；${up.stderr.trim().slice(-300)}` };
  }
  const ps = sh('docker', [...composeArgs, 'ps']);
  return { status: 'PASS', detail: `compose up -d 成功；\n${ps.stdout.trim()}` };
});

// 02b 登录：服务凭据换平台令牌落本地凭据目录（B30-I23；v1 业务面只认 Bearer，内部令牌不覆盖）
step('02b-login', '`dsh login`：服务凭据换平台令牌落本地', async () => {
  if (dryRun) {
    printPlan(cfg.cliBin, [...cfg.cliArgs, 'login', '--client-id', cfg.clientId || '<client-id>',
      '--scope', cfg.scope, '--base-url', cfg.baseUrl]);
    return { status: 'PLANNED', detail: 'dry-run：不换令牌' };
  }
  if (!cfg.clientId || !cfg.clientSecret) {
    return { status: 'SKIP', detail: '未给 BOOTSTRAP_CLIENT_ID/BOOTSTRAP_CLIENT_SECRET（或 DSH_CLIENT_ID/DSH_CLIENT_SECRET）：03/03b/04 无平台令牌，将在 v1 面 401/403 收口；内部令牌只认 /internal/*，不能替代 login' };
  }
  const loginArgs = [...cfg.cliArgs, 'login', '--client-id', cfg.clientId,
    '--client-secret', cfg.clientSecret, '--scope', cfg.scope, '--base-url', cfg.baseUrl];
  const run = sh(cfg.cliBin, loginArgs);
  if (run.code !== 0) {
    return { status: 'FAIL', detail: `login 退出码 ${run.code}；${run.stderr.trim().slice(-300)}` };
  }
  return { status: 'PASS', detail: `已落平台令牌（client=${cfg.clientId}；scope=${cfg.scope}）` };
});

// 03 建服务账号 / 预设
step('03-agent-create', '`dsh agent create` 建服务账号（绑定模板预设）', async () => {
  const args = [...cfg.cliArgs, 'agent', 'create', '--name', cfg.agentName, '--org', cfg.org,
    '--from', cfg.fromTemplate, '--json', '--base-url', cfg.baseUrl];
  if (dryRun) {
    printPlan(cfg.cliBin, args);
    return { status: 'PLANNED', detail: 'dry-run：不调用平台' };
  }
  const run = sh(cfg.cliBin, args);
  if (run.code !== 0) {
    return { status: 'FAIL', detail: `agent create 退出码 ${run.code}；${run.stderr.trim().slice(-300)}` };
  }
  const payload = extractJson(run.stdout);
  ctx.agentId = String(payload?.agentId || '');
  // POST 201 列表视图不回带 presetId；绑定关系以 03b 详情回读为准（此处只做兼容记录）。
  ctx.presetId = String(payload?.presetId || '');
  if (!ctx.agentId) {
    return { status: 'FAIL', detail: '创建响应里没有 agentId' };
  }
  return { status: 'PASS', detail: `agentId=${ctx.agentId}；presetId 待 03b 详情回读` };
});

// 03b 读回 agent 详情：GET /v1/agents/:agentId，断言详情回带绑定预设且 agentId 一致（B30-I19）
step('03b-agent-show', '`dsh agent show` 读回详情并断言 presetId 回读一致', async () => {
  if (dryRun) {
    printPlan(cfg.cliBin, [...cfg.cliArgs, 'agent', 'show', ctx.agentId || '<agent-id>', '--json', '--base-url', cfg.baseUrl]);
    return { status: 'PLANNED', detail: 'dry-run：不调用平台' };
  }
  const run = sh(cfg.cliBin, [...cfg.cliArgs, 'agent', 'show', ctx.agentId, '--json', '--base-url', cfg.baseUrl]);
  if (run.code !== 0) {
    return { status: 'FAIL', detail: `agent show 退出码 ${run.code}；${run.stderr.trim().slice(-300)}` };
  }
  const detail = extractJson(run.stdout);
  if (!detail) {
    return { status: 'FAIL', detail: 'agent show 响应不是 JSON：' + run.stdout.trim().slice(-200) };
  }
  if (String(detail.agentId || '') !== ctx.agentId) {
    return { status: 'FAIL', detail: `回读 agentId 不一致：回读 ${detail.agentId} / 创建 ${ctx.agentId}` };
  }
  ctx.presetId = String(detail.presetId || '');
  if (!ctx.presetId) {
    return { status: 'FAIL', detail: '回读详情未带 presetId（agent ↔ preset 绑定未持久化）' };
  }
  return { status: 'PASS', detail: `agentId=${ctx.agentId} presetId=${ctx.presetId}（回读一致）` };
});

// 04 插件 / MCP 条目落预设：用 03b 回读到的 presetId 跑 PUT /v1/presets/:id
step('04-plugin-set', '`dsh plugin set` 回写插件配置（含 MCP 服务条目）', async () => {
  const config = [`transport=http`, `url=${cfg.mcpUrl}`];
  const args = [...cfg.cliArgs, 'plugin', 'set', ctx.presetId || '<preset-id>', cfg.pluginName,
    '--package', cfg.pluginPackage, ...config];
  if (dryRun) {
    printPlan(cfg.cliBin, args);
    return { status: 'PLANNED', detail: 'dry-run：不调平台 PUT；MCP 条目按 D-8 渲染进 mcp-manager.config.servers.<name>' };
  }
  if (!ctx.presetId) {
    return { status: 'FAIL', detail: '03b 未回读到绑定预设（presetId 缺失），无法 plugin set；不伪造回写结果' };
  }
  const run = sh(cfg.cliBin, args);
  if (run.code !== 0) {
    return { status: 'FAIL', detail: `plugin set 退出码 ${run.code}；${run.stderr.trim().slice(-300)}` };
  }
  return { status: 'PASS', detail: `插件 ${cfg.pluginName}（${cfg.pluginPackage}）已回写到预设 ${ctx.presetId}` };
});

// 05 restart-required 重启池键进程
step('05-restart-pool', 'restart-required：按池键重启常驻进程（非热生效）', async () => {
  if (cfg.composeSkip) {
    return { status: 'SKIP', detail: 'compose 编排已跳过；进程重启在既有栈内由桥 restarter 口径承担，外部脚本不重复操作' };
  }
  const composeArgs = ['compose', '-f', cfg.composeFile, '-p', cfg.composeProject];
  if (dryRun) {
    printPlan('docker', [...composeArgs, 'restart', 'engine-bridge']);
    printPlan('curl', ['-fsS', `${cfg.bridgeUrl}/healthz`]);
    return { status: 'PLANNED', detail: 'dry-run：不重启进程' };
  }
  const restart = sh('docker', [...composeArgs, 'restart', 'engine-bridge']);
  if (restart.code !== 0) {
    return { status: 'FAIL', detail: `bridge 重启退出码 ${restart.code}；${restart.stderr.trim().slice(-300)}` };
  }
  const health = await httpGet(`${cfg.bridgeUrl}/healthz`, cfg.timeoutMs);
  if (!health.ok) {
    return { status: 'FAIL', detail: `重启后 bridge 健康探测非 200：${health.status}` };
  }
  return {
    status: 'PASS',
    detail: 'bridge 已重启；池键 (profile, modelRoute) 常驻进程下次 acquire 冷启动读新 patch。'
      + ' 进程内 restarter 回执 restarted/not-in-pool 属桥内部观测面，外部脚本不可见；not-in-pool 不旁路拉起（I10 口径）。',
  };
});

// 06 MCP probe（必经；未拿到工具整体 FAIL）
step('06-mcp-probe', 'MCP probe：直连 MCP 服务列工具（三态判据见 probe 脚本头注）', async () => {
  const probeArgs = ['--service', cfg.mcpName, '--transport', cfg.mcpTransport];
  if (cfg.mcpTransport === 'http' && cfg.mcpUrl) probeArgs.push('--url', cfg.mcpUrl);
  const probePath = path.join(HERE, 'mcp-probe.mjs');
  if (dryRun) {
    printPlan('node', [probePath, ...probeArgs]);
    return { status: 'PLANNED', detail: 'dry-run：不发起 MCP 连接' };
  }
  const run = process.platform === 'win32'
    ? sh(process.execPath, [probePath, ...probeArgs])
    : sh('node', [probePath, ...probeArgs]);
  const tail = `${run.stdout}\n${run.stderr}`.trim().split(/\r?\n/).slice(-6).join(' | ');
  if (run.code === 0) {
    return { status: 'PASS', detail: `probe 拿到工具；${tail}` };
  }
  if (run.code === 2) {
    return { status: 'FAIL', detail: `probe 连上但 0 工具（风险 10 照妖镜命中）；${tail}` };
  }
  if (run.code === 3) {
    return { status: 'FAIL', detail: `probe 配置错误；${tail}` };
  }
  return { status: 'FAIL', detail: `probe 连不上 / 启动失败；${tail}` };
});

// 07 SDK 第一轮
const MARKER = `e2e-marker-${Date.now().toString(36)}`;
const ROUND1_MESSAGE = `请记住这个标记词，下一轮我会问你：${MARKER}`;
const ROUND2_MESSAGE = '我上一轮给你的标记词是什么？请原样回答。';

function driverArgs(mode, extra) {
  const args = [path.join(HERE, 'sdk_round.py'), '--mode', mode, '--agent-id', ctx.agentId, ...extra];
  return args;
}

step('07-round-1', 'SDK 第一轮：打开会话跑一轮，校验 NDJSON 事件流', async () => {
  const out = path.join(cfg.workDir, 'round1.json');
  const args = driverArgs('run', ['--message', ROUND1_MESSAGE, '--out', out]);
  if (dryRun) {
    printPlan('python', args);
    return { status: 'PLANNED', detail: 'dry-run：不跑 turn' };
  }
  const run = sh('python', args);
  if (run.code !== 0) {
    return { status: 'FAIL', detail: `第一轮 driver 退出码 ${run.code}；${run.stderr.trim().slice(-300)}` };
  }
  const summary = extractJson(run.stdout);
  if (!summary) return { status: 'FAIL', detail: 'driver 输出解析不到汇总 JSON' };
  ctx.round1 = summary;
  ctx.sessionId = String(summary.sessionId || '');
  const problems = [];
  if (!(summary.eventCount > 0)) problems.push('事件数为 0');
  if ((summary.unknownTypes || []).length > 0) problems.push(`未知事件类型：${summary.unknownTypes.join(',')}`);
  const types = new Set(Object.keys(summary.typeCounts || {}));
  if (![...types].some((t) => t === 'final' || t === 'stream.done')) problems.push('缺少收尾事件 final / stream.done');
  if (problems.length > 0) return { status: 'FAIL', detail: problems.join('；') };
  return { status: 'PASS', detail: `事件 ${summary.eventCount} 条；类型 ${JSON.stringify(summary.typeCounts)}` };
});

// 08 第二轮续接
step('08-round-2-resume', '同一会话续接第二轮，校验上下文延续', async () => {
  const out = path.join(cfg.workDir, 'round2.json');
  const args = driverArgs('resume', ['--session-id', ctx.sessionId || '<session-id>', '--message', ROUND2_MESSAGE, '--out', out]);
  if (dryRun) {
    printPlan('python', args);
    return { status: 'PLANNED', detail: 'dry-run：不跑续接 turn' };
  }
  if (!ctx.sessionId) {
    return { status: 'SKIP', detail: '第一轮未拿到 sessionId，无法续接；不伪造上下文结论' };
  }
  const run = sh('python', args);
  if (run.code !== 0) {
    return { status: 'FAIL', detail: `第二轮 driver 退出码 ${run.code}；${run.stderr.trim().slice(-300)}` };
  }
  const summary = extractJson(run.stdout);
  if (!summary) return { status: 'FAIL', detail: 'driver 输出解析不到汇总 JSON' };
  ctx.round2 = summary;
  const problems = [];
  if (!(summary.eventCount > 0)) problems.push('第二轮事件数为 0');
  if ((summary.unknownTypes || []).length > 0) problems.push(`未知事件类型：${summary.unknownTypes.join(',')}`);
  const continued = String(summary.finalText || '').includes(MARKER);
  if (!continued) problems.push('第二轮回复未回带第一轮标记词，上下文未延续');
  if (problems.length > 0) return { status: 'FAIL', detail: problems.join('；') };
  return { status: 'PASS', detail: '第二轮回带标记词，上下文延续成立' };
});

// ───────────────────────────── 执行与汇总 ─────────────────────────────

async function main() {
  if (cfg.mode !== 'dry-run' && cfg.mode !== 'run') {
    console.error(`未知模式 \`${cfg.mode}\`（只支持 dry-run / run）`);
    process.exit(EXIT_USAGE);
  }
  if (!dryRun) {
    mkdirSync(cfg.workDir, { recursive: true });
  }

  console.log(`[e2e] 模式=${cfg.mode} 平台=${cfg.baseUrl} 桥=${cfg.bridgeUrl} 回声provider=${cfg.echoProvider}`);
  console.log('[e2e] ────────────────────────────────────────────────────────');

  const results = [];
  for (const s of steps) {
    let res;
    try {
      res = await s.fn();
    } catch (error) {
      res = { status: 'FAIL', detail: `步骤未捕获异常：${String(error && error.message || error)}` };
    }
    results.push({ id: s.id, title: s.title, ...res });
    console.log(`${s.id}  ${res.status.padEnd(7)} ${s.title}`);
    if (res.detail) console.log(`        ↳ ${res.detail}`);
  }

  console.log('[e2e] ────────────────────────────────────────────────────────');
  const counts = { PASS: 0, FAIL: 0, SKIP: 0, PLANNED: 0 };
  for (const r of results) counts[r.status] = (counts[r.status] || 0) + 1;
  console.log(`[e2e] 汇总：PASS=${counts.PASS} FAIL=${counts.FAIL} SKIP=${counts.SKIP} PLANNED=${counts.PLANNED}`);

  if (dryRun) {
    const configProblems = validateConfig(cfg);
    if (configProblems.length > 0) {
      console.error(`[e2e] CONFIG_FAIL: ${configProblems.join('；')}`);
      console.log('E2E_DRYRUN=CONFIG_FAIL');
      process.exit(EXIT_USAGE);
    }
    console.log('E2E_DRYRUN=OK');
    process.exit(EXIT_OK);
  }

  const failed = results.filter((r) => r.status === 'FAIL').length;
  const verdict = failed === 0 ? 'PASS' : 'FAIL';
  console.log(`E2E_RESULT=${verdict} passed=${counts.PASS} failed=${counts.FAIL} skipped=${counts.SKIP}`);
  process.exit(failed === 0 ? EXIT_OK : 1);
}

main().catch((error) => {
  console.error(`[e2e] 未捕获异常：${String(error && error.message || error)}`);
  console.log('E2E_RESULT=FAIL passed=0 failed=1 skipped=0');
  process.exit(1);
});
