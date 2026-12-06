#!/usr/bin/env node
/**
 * B30-I15 / B30-I26 · 端到端验收主编排（node 内置模块零依赖；跨 Windows / Linux 同一套）。
 *
 * 串起最小集全链路（草案 §4.3 I15、§8 风险 10/11）：
 *   01 健康探测（platform-core / engine-bridge `/healthz`）
 *   02 compose 起栈（或对已起栈跳过编排）
 *   02b `dsh login`：服务凭据换平台令牌落本地（03/03b/04 走 v1 面，只认 Bearer）
 *   03 `dsh agent create` 建服务账号 / 预设
 *   03b `dsh agent show` 回读绑定预设并断言一致
 *   04 `dsh plugin set` 给预设装 MCP 条目（`@deepseek-ai/dsh-mcp-client`，serverName=mcp-kb）
 *   04b `dsh plugin set` 给预设装回声插件条目（local-echo，绝对路径 llm-echo.mjs，必须预设声明）
 *   05 restart-required 重启池键进程（I10 口径：禁 HMR，不是热生效）
 *   06 MCP probe（必经步骤；未拿到工具整体判 FAIL，不是 SKIP）
 *   07 SDK `Agent.create().run()` 第一轮：driver 退出 0 + 汇总 JSON 可解析 + 会话有收尾事件 +
 *     桥 patch 产物在 + 桥日志命中预设链路（mount 成功不再是判据，见 B30-I38 / I42）
 *   07b 会话事件流落盘断言（I26′）：`DSH_SESSIONS` 流 >0 且可取到本会话事件
 *   07c 回放断言（I26′）：sessionId 一致、seq 连续无洞、回放含本轮 turn/end
 *   08 同一会话续接第二轮，断言 history 计数递增（后者 > 前者）
 *   09 汇总：每步 PASS / FAIL / SKIP，末行一行机读结论
 *
 * B30-I26 新增自检：
 *   - `dump-selfcheck`：把渲染产物喂闭包 `--dump-config`，grep 四标记
 *     `dsh-sdk-jsonrpc-server` / `dsh-mcp-client` / `llm-echo.mjs` / `agent-preset-registry`，
 *     **缺一即 FAIL**（不是 SKIP、不是 warn）。
 *   - `event-stream`：断的是 NATS 流 / 桥 replay 接口从流里读回的事件，不是桥对外吐的 NDJSON 行数。
 *   - `replay-assert`：业务 sequence 从 0 连续无洞；末条会话归属一致；回放内容可见本轮收尾标记。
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
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHECK_CODE,
  buildExpectedPatchYaml,
  checkDumpMarks,
  parseHistoryCount,
  historyCountFromSummary,
  analyzeReplay,
  resolveAgentSuffix,
  resolveAgentName,
  pickAgentByName,
  classifyDumpStage,
  validateMcpTransport,
  resolvePythonBin,
  detectRoundEnd,
  matchBridgePresetLog,
  classifyPatchListing,
} from './selfcheck-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const EXIT_OK = 0;
const EXIT_USAGE = 2;

// ───────────────────────────── 参数 / 环境解析 ─────────────────────────────

function parseArgv(argv) {
  const opts = {};
  const valueFlags = new Set([
    'base-url', 'bridge-url', 'compose-file', 'compose-project', 'org', 'agent-name',
    'from', 'plugin-name', 'plugin-package', 'service', 'mcp-transport', 'mcp-url',
    'only', 'patch-file', 'session-id', 'nats-url', 'event-stream',
    'bridge-container', 'nats-container', 'dump-home', 'selfcheck-missing-mark',
    'echo-plugin-name', 'echo-plugin-path',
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
    // B30-I35：`DSH_AGENT_NAME` / `--agent-name` 全量覆盖；缺省名按 `e2e-agent-b30-<suffix>` 组装，
    // suffix 解析顺序见 `resolveAgentSuffix`（显式 → IMAGE_TAG 前 7 位 → HEAD 短 sha → local）。
    agentNameOverride: opts['agent-name'] || env.DSH_AGENT_NAME || '',
    agentSuffix: env.DSH_AGENT_SUFFIX || '',
    imageTag: env.IMAGE_TAG || '',
    fromTemplate: opts.from || env.DSH_AGENT_FROM || 'tool-assisted',
    pluginName: opts['plugin-name'] || env.DSH_PLUGIN_NAME || 'mcp-kb',
    pluginPackage: opts['plugin-package'] || env.DSH_PLUGIN_PACKAGE || '@deepseek-ai/dsh-mcp-client',
    // B30-I26 追加：回声 provider 插件必须由预设显式声明。tool-assisted 模板只带
    // @dsh/plugin-memory（普通 npm → 进 unrendered[]）；不显式声明就不会渲染 llm-echo.mjs 行。
    // package 必须是闭包内绝对路径，相对路径会被渲染器打进 unrendered[]。
    echoPluginName: opts['echo-plugin-name'] || env.DSH_ECHO_PLUGIN_NAME || 'local-echo',
    echoPluginPath: opts['echo-plugin-path'] || env.DSH_ECHO_PLUGIN_PATH || '/app/runtime/dsh/plugins/llm-echo.mjs',
    mcpName: opts.service || env.DSH_MCP_NAME || 'demo-mcp',
    // B30-I38：缺省 `streamable-http`（运行时插件 schema 只接受 stdio / streamable-http；
    // 旧值 `http` 在 00-config 自检阶段即报错并提示改名，不静默接受）。
    mcpTransport: (opts['mcp-transport'] || env.DSH_MCP_TRANSPORT || 'streamable-http').toLowerCase(),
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
    // B30-I26：事件流 / dump 自检接线参数
    natsUrl: opts['nats-url'] || env.DSH_NATS_URL || 'nats://127.0.0.1:4222',
    eventStream: opts['event-stream'] || env.DSH_EVENT_STREAM || 'DSH_SESSIONS',
    bridgeContainer: env.DSH_BRIDGE_CONTAINER || 'dsh-engine-bridge',
    natsContainer: env.DSH_NATS_CONTAINER || 'dsh-nats',
    patchFile: opts['patch-file'] || env.DSH_E2E_PATCH_FILE || '',
    overrideSessionId: opts['session-id'] || env.DSH_E2E_SESSION_ID || '',
    dumpHome: env.DSH_E2E_DUMP_HOME || '/tmp/dsh-i26-home',
    selfcheckMissingMark: opts['selfcheck-missing-mark'] || '',
  };
}

function validateConfig(cfg) {
  const problems = [];
  for (const [label, raw] of [['baseUrl', cfg.baseUrl], ['bridgeUrl', cfg.bridgeUrl]]) {
    try { new URL(raw); } catch { problems.push(`${label} 不是合法地址：${raw}`); }
  }
  const transportCheck = validateMcpTransport(cfg.mcpTransport);
  if (!transportCheck.ok) problems.push(transportCheck.message);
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

async function httpGet(url, timeoutMs, headers) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, headers });
    const body = await res.text();
    return { ok: res.ok, status: res.status, body };
  } catch (error) {
    return { ok: false, status: 0, body: String(error && error.message || error) };
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 有界轮询健康端点：`intervalMs` 间隔、`timeoutMs` 上限；超时仍按 FAIL 收口（判据不放宽，
 * 只是把「重启后探一次」改成「轮询到 200 或 30s 上限」）。
 * @param {string} url
 * @param {{ intervalMs?: number, timeoutMs?: number, perRequestTimeoutMs?: number }} opts
 */
async function pollHealth(url, { intervalMs = 200, timeoutMs = 30000, perRequestTimeoutMs } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = { ok: false, status: 0, body: '' };
  let attempts = 0;
  do {
    last = await httpGet(url, perRequestTimeoutMs);
    attempts += 1;
    if (last.ok) return { ok: true, status: last.status, attempts };
    if (Date.now() + intervalMs >= deadline) break;
    await sleep(intervalMs);
  } while (Date.now() < deadline);
  return { ok: false, status: last.status, attempts };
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

/** 探测本机可执行二进制是否存在（`--version` 退出码 0 即视为可用；ENOENT 由 spawnSync 归为非零）。 */
function probeBinExists(bin) {
  if (!bin) return false;
  return sh(bin, ['--version']).code === 0;
}

/**
 * 解析 SDK driver 的 Python 解释器（B30-I38：`DSH_PYTHON` → `python3` → `python` → 都没有）。
 * 探测顺序与候选清单见 `resolvePythonBin`；不硬编 `python3`。
 */
function resolvePython() {
  return resolvePythonBin(process.env, probeBinExists);
}

/** 列桥容器内 `/tmp/dsh-patches/*.yml` 产物（按 mtime 倒序）；docker 不可用时 `available=false`。 */
function listBridgePatchProducts() {
  if (!dockerAvailable()) return { available: false, products: [], error: '本机无 docker CLI' };
  const r = sh('docker', ['exec', cfg.bridgeContainer, 'sh', '-c', 'ls -t /tmp/dsh-patches/*.yml 2>/dev/null']);
  const products = r.stdout.trim().split(/\r?\n/).filter(Boolean);
  return { available: true, products, code: r.code, stderr: r.stderr.trim() };
}

/** 读桥容器日志（stdout + stderr 合一），供 07 核对预设命中 / mount 状态文本。 */
function readBridgeLogs() {
  if (!dockerAvailable()) return { available: false, text: '', error: '本机无 docker CLI' };
  const r = sh('docker', ['logs', cfg.bridgeContainer]);
  return { available: true, text: `${r.stdout}\n${r.stderr}`, code: r.code };
}

function readSummaryJson(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function printPlan(cmd, args) {
  console.log(`  $ ${cmd} ${args.join(' ')}`);
}

const cfg = readConfig(parseArgv(process.argv.slice(2)), process.env);
const dryRun = cfg.mode !== 'run';

/** 探测仓内 HEAD 短 sha（前 7 位）；无 `.git` / git 不可用时返回空串，suffix 回落 `local`。 */
function detectHeadShortSha() {
  const gitDir = path.join(HERE, '..', '..', '..', '.git');
  if (!existsSync(gitDir)) return '';
  const probe = sh('git', ['rev-parse', '--short=7', 'HEAD']);
  return probe.code === 0 ? probe.stdout.trim() : '';
}

// dry-run 不拉起任何子进程：此模式下不取 git sha，suffix 按 env / local 解析。
const headSha = dryRun ? '' : detectHeadShortSha();
cfg.agentSuffixResolved = resolveAgentSuffix({ suffix: cfg.agentSuffix, imageTag: cfg.imageTag, headSha });
cfg.agentName = resolveAgentName({ override: cfg.agentNameOverride, prefix: 'e2e-agent-b30', suffix: cfg.agentSuffixResolved });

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

// 03 建服务账号 / 预设（B30-I35 幂等：先按同名探测，存在复用 agentId，不存在才创建）
step('03-agent-create', '建服务账号：同名复用（AGENT_REUSED），否则创建（AGENT_CREATED）', async () => {
  // 平台契约（`agents.controller.ts` `parseAgentListQuery`）只认 `orgId` / `status` / `limit` / `cursor`，
  // **不支持 `?name=`**；故按 `orgId` 取回列表后在内存按 `name` 精确匹配，不臆造查询参数。
  const lsArgs = [...cfg.cliArgs, 'agent', 'ls', '--org', cfg.org, '--json', '--base-url', cfg.baseUrl];
  const createArgs = [...cfg.cliArgs, 'agent', 'create', '--name', cfg.agentName, '--org', cfg.org,
    '--from', cfg.fromTemplate, '--json', '--base-url', cfg.baseUrl];
  if (dryRun) {
    printPlan(cfg.cliBin, lsArgs);
    printPlan(cfg.cliBin, createArgs);
    return { status: 'PLANNED', detail: `dry-run：先 ls 同名探测，存在复用、不存在创建；agentName=${cfg.agentName} suffix=${cfg.agentSuffixResolved}` };
  }
  const ls = sh(cfg.cliBin, lsArgs);
  if (ls.code !== 0) {
    return { status: 'FAIL', detail: `agent ls 同名探测退出码 ${ls.code}；${ls.stderr.trim().slice(-300)}` };
  }
  const listPayload = extractJson(ls.stdout);
  const existing = pickAgentByName(listPayload?.items, cfg.agentName);
  if (existing) {
    ctx.agentId = existing.agentId;
    if (!ctx.agentId) {
      return { status: 'FAIL', detail: '同名复用命中条目，但响应里没有 agentId' };
    }
    return { status: 'PASS', detail: `AGENT_REUSED=${ctx.agentId}；name=${cfg.agentName} 已存在，跳过创建（presetId 待 03b 详情回读）` };
  }
  const run = sh(cfg.cliBin, createArgs);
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
  return { status: 'PASS', detail: `AGENT_CREATED=${ctx.agentId}；presetId 待 03b 详情回读` };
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
step('04-plugin-set', '`dsh plugin set` 回写 MCP 条目（`@deepseek-ai/dsh-mcp-client`，serverName=mcp-kb）', async () => {
  // I26 判据 1：预设显式声明 mcp-client 条目——serverName=mcp-kb，url 指向演示端点 8300/mcp。
  // B30-I38：transport 写运行时 schema 接受的值（stdio / streamable-http），不再写废弃的 `http`。
  const config = [`serverName=${cfg.pluginName}`, `transport=${cfg.mcpTransport}`, `url=${cfg.mcpUrl}`];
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
  return {
    status: 'PASS',
    detail: `插件 ${cfg.pluginName}（${cfg.pluginPackage}）已回写到预设 ${ctx.presetId}；serverName=${cfg.pluginName} url=${cfg.mcpUrl}`,
  };
});

// 04b 回声 provider 插件条目：模板预设不带回声脚本，必须由预设显式声明，
// 否则渲染产物里没有 llm-echo.mjs 行（dump 自检该标记不可能绿）。
step('04b-plugin-echo', '`dsh plugin set` 回写回声插件条目（local-echo，绝对路径 llm-echo.mjs）', async () => {
  const config = ['mode=echo'];
  const args = [...cfg.cliArgs, 'plugin', 'set', ctx.presetId || '<preset-id>', cfg.echoPluginName,
    '--package', cfg.echoPluginPath, ...config];
  if (dryRun) {
    printPlan(cfg.cliBin, args);
    return { status: 'PLANNED', detail: 'dry-run：不调平台 PUT；回声脚本行由预设声明后才进 - insert:' };
  }
  if (!ctx.presetId) {
    return { status: 'FAIL', detail: '03b 未回读到绑定预设（presetId 缺失），无法回写回声插件；不伪造回写结果' };
  }
  const run = sh(cfg.cliBin, args);
  if (run.code !== 0) {
    return { status: 'FAIL', detail: `回声插件 plugin set 退出码 ${run.code}；${run.stderr.trim().slice(-300)}` };
  }
  return {
    status: 'PASS',
    detail: `回声插件 ${cfg.echoPluginName}（${cfg.echoPluginPath}）已回写到预设 ${ctx.presetId}；config.mode=echo`,
  };
});

// 05 restart-required 重启池键进程
step('05-restart-pool', 'restart-required：按池键重启常驻进程（非热生效）', async () => {
  if (cfg.composeSkip) {
    return { status: 'SKIP', detail: 'compose 编排已跳过；进程重启在既有栈内由桥 restarter 口径承担，外部脚本不重复操作' };
  }
  const composeArgs = ['compose', '-f', cfg.composeFile, '-p', cfg.composeProject];
  // B30-I35：重启后有界轮询 /healthz（200ms 间隔、30s 上限）；真机实测 restart→200 约 778ms，
  // 单次必竞态。超时仍 FAIL（判据不放宽），只把「探一次」改成「轮询到 200 或上限」。
  const HEALTH_POLL_INTERVAL_MS = 200;
  const HEALTH_POLL_TIMEOUT_MS = 30000;
  if (dryRun) {
    printPlan('docker', [...composeArgs, 'restart', 'engine-bridge']);
    printPlan('curl', [`-fsS --retry-connrefused --retry 150 --retry-delay 0 ${cfg.bridgeUrl}/healthz（脚本内 200ms 间隔 / 30s 上限轮询）`]);
    return { status: 'PLANNED', detail: 'dry-run：不重启进程' };
  }
  const restart = sh('docker', [...composeArgs, 'restart', 'engine-bridge']);
  if (restart.code !== 0) {
    return { status: 'FAIL', detail: `bridge 重启退出码 ${restart.code}；${restart.stderr.trim().slice(-300)}` };
  }
  const health = await pollHealth(`${cfg.bridgeUrl}/healthz`, {
    intervalMs: HEALTH_POLL_INTERVAL_MS,
    timeoutMs: HEALTH_POLL_TIMEOUT_MS,
    perRequestTimeoutMs: cfg.timeoutMs,
  });
  if (!health.ok) {
    return { status: 'FAIL', detail: `重启后 bridge 健康探测 30s 上限内非 200：最后状态码 ${health.status}（共探测 ${health.attempts} 次）` };
  }
  return {
    status: 'PASS',
    detail: `bridge 已重启；轮询 ${health.attempts} 次后 /healthz 200（间隔 ${HEALTH_POLL_INTERVAL_MS}ms / 上限 ${HEALTH_POLL_TIMEOUT_MS}ms）。池键 (profile, modelRoute) 常驻进程下次 acquire 冷启动读新 patch。`
      + ' 进程内 restarter 回执 restarted/not-in-pool 属桥内部观测面，外部脚本不可见；not-in-pool 不旁路拉起（I10 口径）。',
  };
});

// 06 MCP probe（必经；未拿到工具整体 FAIL）
step('06-mcp-probe', 'MCP probe：直连 MCP 服务列工具（三态判据见 probe 脚本头注）', async () => {
  // probe 自身 CLI 标签用 `http` 指 Streamable HTTP 连接；预设条目里写的是 schema 名
  // `streamable-http`，这里只做探针侧标签映射，不改写预设配置。
  const probeTransport = cfg.mcpTransport === 'streamable-http' ? 'http' : cfg.mcpTransport;
  const probeArgs = ['--service', cfg.mcpName, '--transport', probeTransport];
  if (probeTransport === 'http' && cfg.mcpUrl) probeArgs.push('--url', cfg.mcpUrl);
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

step('07-round-1', 'SDK 第一轮：打开会话跑一轮，校验事件收尾 / patch 产物 / 桥预设日志', async () => {
  const out = path.join(cfg.workDir, 'round1.json');
  const args = driverArgs('run', ['--message', ROUND1_MESSAGE, '--out', out]);
  if (dryRun) {
    printPlan('python', args);
    return { status: 'PLANNED', detail: 'dry-run：不跑 turn' };
  }

  // B30-I38：驱动二进制经 resolvePythonBin 探测（DSH_PYTHON → python3 → python）；
  // 都没有直接 FAIL（NO_PYTHON），detail 写清探测过的候选，不硬编 python3。
  const py = resolvePython();
  if (py.bin === '') {
    return {
      status: 'FAIL',
      code: CHECK_CODE.NO_PYTHON,
      detail: `找不到可用 Python 解释器；探测候选：${py.probed.join(' / ')}。可经 DSH_PYTHON 显式指定 driver 解释器路径`,
    };
  }
  const run = sh(py.bin, args);
  if (run.code !== 0) {
    return { status: 'FAIL', detail: `第一轮 driver（${py.source}=${py.bin}）退出码 ${run.code}；${run.stderr.trim().slice(-300)}` };
  }
  const summary = extractJson(run.stdout);
  if (!summary) return { status: 'FAIL', detail: 'driver 输出解析不到汇总 JSON' };
  ctx.round1 = summary;
  ctx.sessionId = String(summary.sessionId || '');

  const problems = [];

  // 判据 1：事件数 > 0、类型全在白名单、出现收尾事件（final / stream.done / turn/end，
  // 按驱动真实产出类型判定，不臆造类型名）。
  if (!(summary.eventCount > 0)) problems.push('事件数为 0');
  if ((summary.unknownTypes || []).length > 0) problems.push(`未知事件类型：${summary.unknownTypes.join(',')}`);
  const end = detectRoundEnd(summary);
  if (!end.ok) problems.push('缺少收尾事件 final / stream.done / turn/end');

  // 判据 2：桥侧渲染产物目录能列出至少一份 `/tmp/dsh-patches/*.yml`（取不到 FAIL，
  // 码沿用 dump 家族 DUMP_PATCH_DIR_MISSING；detail 写清来源与错误）。
  const listing = listBridgePatchProducts();
  const patch = classifyPatchListing(listing.products);
  if (!listing.available) {
    problems.push({ code: CHECK_CODE.DUMP_PATCH_DIR_MISSING, message: `patch 产物清单不可取：${listing.error}` });
  } else if (!patch.ok) {
    problems.push({
      code: CHECK_CODE.DUMP_PATCH_DIR_MISSING,
      message: `桥容器 ${cfg.bridgeContainer} /tmp/dsh-patches 列不出 *.yml 产物${listing.stderr ? `；${listing.stderr.slice(-200)}` : ''}`,
    });
  }

  // 判据 3：桥日志命中预设链路（via=agent / via=direct / mount=skipped reason=platform-id）。
  // I42 口径：`agt_`/`ps_` 平台标识跳过引擎 mount、只走 patch 渲染，因此 **mount 成功不再是判据**；
  // 桥返回的 mount 状态文本只在 detail 如实带出，mount 失败不影响 07 判定。
  const logs = readBridgeLogs();
  let logMatch = { ok: false, match: null, line: null, mountLines: [] };
  if (!logs.available) {
    problems.push({ code: CHECK_CODE.BRIDGE_PRESET_LOG_MISSING, message: `桥日志不可取：${logs.error}` });
  } else {
    logMatch = matchBridgePresetLog(logs.text);
    if (!logMatch.ok) {
      problems.push({
        code: CHECK_CODE.BRIDGE_PRESET_LOG_MISSING,
        message: '桥日志未命中预设链路（via=agent / via=direct / mount=skipped reason=platform-id 均未见）',
      });
    }
  }

  if (problems.length > 0) {
    const first = problems.find((p) => typeof p === 'object');
    return {
      status: 'FAIL',
      code: first ? first.code : undefined,
      detail: problems.map((p) => (typeof p === 'object' ? p.message : p)).join('；'),
    };
  }

  const mountText = logMatch.mountLines.length > 0 ? `；mount 状态文本：${logMatch.mountLines.join(' | ')}` : '';
  return {
    status: 'PASS',
    detail: `事件 ${summary.eventCount} 条；类型 ${JSON.stringify(summary.typeCounts)}；收尾=${end.endMarker}`
      + `；产物=${patch.products[0]}（共 ${patch.products.length} 份）；桥日志命中=${logMatch.match}${mountText}`,
  };
});

// ───────────────────────────── I26′ 事件流 / 回放断言 ─────────────────────────────

/** 桥 replay 接口读回会话事件（DSH_EVENT_STORE=nats 时读侧经 JetStream 消费者回放，不是桥对外 NDJSON）。 */
async function readEventsFromBridge(sessionId) {
  const headers = cfg.internalToken ? { 'x-internal-token': cfg.internalToken } : {};
  const res = await httpGet(`${cfg.bridgeUrl}/v1/sessions/${encodeURIComponent(sessionId)}/events`, cfg.timeoutMs, headers);
  if (!res.ok) {
    return { source: 'bridge-events', events: [], httpStatus: res.status, error: `HTTP ${res.status}: ${res.body.trim().slice(-200)}` };
  }
  const payload = extractJson(res.body);
  if (payload && Array.isArray(payload.events)) {
    return { source: 'bridge-events', events: payload.events, httpStatus: res.status, error: '' };
  }
  // 兼容 NDJSON 响应。
  const events = [];
  for (const line of res.body.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    try { events.push(JSON.parse(text)); } catch { /* 跳过非 JSON 行 */ }
  }
  return { source: 'bridge-events', events, httpStatus: res.status, error: events.length === 0 ? '响应解析不到事件' : '' };
}

/** 探测本机 / 容器内是否有 `nats` CLI；有则可读 stream 级消息数。 */
function detectNatsCli() {
  const host = sh('nats', ['--version']);
  if (host.code === 0) return { available: true, mode: 'host' };
  const inContainer = sh('docker', ['exec', cfg.natsContainer, 'nats', '--version']);
  if (inContainer.code === 0) return { available: true, mode: 'docker' };
  return { available: false, mode: 'none' };
}

/** 读 stream 级消息总数；CLI 不可用时返回 null（消息数以桥 replay 读回为准，并在回执标注）。 */
function readStreamMessages() {
  const cli = detectNatsCli();
  if (!cli.available) return { cli: false, streamMessages: null };
  const args = cli.mode === 'host'
    ? ['nats', 'stream', 'info', cfg.eventStream]
    : ['docker', 'exec', cfg.natsContainer, 'nats', 'stream', 'info', cfg.eventStream];
  const run = sh(args[0], args.slice(1));
  if (run.code !== 0) {
    return { cli: true, streamMessages: null, error: run.stderr.trim().slice(-200) || run.stdout.trim().slice(-200) };
  }
  const match = run.stdout.match(/(?:Messages|messages)\s*:\s*(\d+)/);
  return { cli: true, streamMessages: match ? Number(match[1]) : null };
}

// 07b 会话事件流落盘断言（I26′ 判据 5）
step('event-stream', '会话事件流落盘断言：DSH_SESSIONS 流 >0 且可取到本会话事件', async () => {
  const sessionId = cfg.overrideSessionId || ctx.sessionId;
  if (dryRun) {
    printPlan('curl', [`${cfg.bridgeUrl}/v1/sessions/<session-id>/events`]);
    return { status: 'PLANNED', detail: 'dry-run：不读事件流' };
  }
  if (!sessionId) {
    return { status: 'FAIL', code: CHECK_CODE.EVENT_STREAM_EMPTY, detail: '无会话 ID：07 未拿到 sessionId，且未给 --session-id；不伪造落盘结论' };
  }
  const stream = readStreamMessages();
  const replay = await readEventsFromBridge(sessionId);
  const matching = replay.events.filter((e) => e.sessionId === sessionId);

  if (replay.events.length === 0 || matching.length === 0) {
    const why = replay.error || `HTTP ${replay.httpStatus}`;
    return {
      status: 'FAIL',
      code: CHECK_CODE.EVENT_STREAM_EMPTY,
      detail: `流内取不到 sessionId=${sessionId} 的事件（${why}）；streamMessages=${stream.streamMessages ?? 'n/a'}`,
    };
  }
  return {
    status: 'PASS',
    detail: `source=${replay.source} events=${replay.events.length} matched=${matching.length} streamMessages=${stream.streamMessages ?? 'n/a'}`,
  };
});

// 07c 回放断言（I26′ 判据 6）
step('replay-assert', '回放断言：sessionId 一致、seq 连续无洞、回放含本轮 turn/end', async () => {
  const sessionId = cfg.overrideSessionId || ctx.sessionId;
  if (dryRun) {
    printPlan('curl', [`${cfg.bridgeUrl}/v1/sessions/<session-id>/events?afterSequence=-1`]);
    return { status: 'PLANNED', detail: 'dry-run：不做回放断言' };
  }
  if (!sessionId) {
    return { status: 'FAIL', code: CHECK_CODE.EVENT_STREAM_EMPTY, detail: '无会话 ID：无法做回放断言；不伪造回放结论' };
  }
  const replay = await readEventsFromBridge(sessionId);
  if (replay.events.length === 0) {
    return {
      status: 'FAIL',
      code: CHECK_CODE.EVENT_STREAM_EMPTY,
      detail: `回放为空（${replay.error || `HTTP ${replay.httpStatus}`}），无法校验 seq 连续性与收尾标记`,
    };
  }
  const analysis = analyzeReplay(replay.events, sessionId);
  if (!analysis.ok) {
    const first = analysis.problems[0];
    return { status: 'FAIL', code: first.code, detail: analysis.problems.map((p) => p.message).join('；') };
  }
  const range = analysis.seqRange;
  return {
    status: 'PASS',
    detail: `sessionId 一致；seq ${range.first}..${range.last}（${range.count} 条，连续无洞）；末条 type=${String(analysis.lastEvent?.type ?? '?')}；收尾标记=${analysis.endMarker}`,
  };
});

// 08 第二轮续接（B30-I43：history 计数严格 = 第一轮 + 2；不再断言回带第一轮标记词）
step('08-round-2-resume', '同一会话续接第二轮，断言 history 计数 = 第一轮 + 2', async () => {
  const out = path.join(cfg.workDir, 'round2.json');
  const args = driverArgs('resume', ['--session-id', ctx.sessionId || '<session-id>', '--message', ROUND2_MESSAGE, '--out', out]);
  if (dryRun) {
    printPlan('python', args);
    return { status: 'PLANNED', detail: 'dry-run：不跑续接 turn' };
  }
  if (!ctx.sessionId) {
    return { status: 'SKIP', detail: '第一轮未拿到 sessionId，无法续接；不伪造上下文结论' };
  }
  // B30-I38：与 07 同一套 Python 探测顺序（DSH_PYTHON → python3 → python）。
  const py = resolvePython();
  if (py.bin === '') {
    return {
      status: 'FAIL',
      code: CHECK_CODE.NO_PYTHON,
      detail: `续接轮找不到可用 Python 解释器；探测候选：${py.probed.join(' / ')}。可经 DSH_PYTHON 显式指定`,
    };
  }
  const run = sh(py.bin, args);
  if (run.code !== 0) {
    return { status: 'FAIL', detail: `第二轮 driver（${py.source}=${py.bin}）退出码 ${run.code}；${run.stderr.trim().slice(-300)}` };
  }
  const summary = extractJson(run.stdout);
  if (!summary) return { status: 'FAIL', detail: 'driver 输出解析不到汇总 JSON' };
  ctx.round2 = summary;

  // history 计数：第一轮取 driver 汇总；汇总缺失时回读落盘的轮次 JSON。
  const round1File = readSummaryJson(path.join(cfg.workDir, 'round1.json'));
  const round2File = readSummaryJson(out);
  const history1 = ctx.round1?.historyCount ?? historyCountFromSummary(round1File);

  // B30-I43：第二轮 history 计数从本轮 finalText 正则取 `history=<n>`；
  // 取不到（finalText 无 history 标记）报独立码 HISTORY_MARKER_UNPARSEABLE，
  // 与「取到了但没涨到 +2」的 HISTORY_NOT_INCREMENTED 分开，不混报。
  const history2Text = String(summary.finalText || round2File?.finalText || '');
  const history2 = parseHistoryCount(history2Text);

  const problems = [];
  if (history1 === null || history1 === undefined) {
    problems.push({ code: CHECK_CODE.HISTORY_MISSING, message: '第一轮取不到 history=<n> 计数（回声帧未带 history 标记）' });
  }
  if (history2 === null) {
    problems.push({ code: CHECK_CODE.HISTORY_MARKER_UNPARSEABLE, message: '第二轮 finalText 解析不到 history=<n> 计数（回声帧未带 history 标记）' });
  }
  if (problems.length === 0 && Number(history2) !== Number(history1) + 2) {
    problems.push({
      code: CHECK_CODE.HISTORY_NOT_INCREMENTED,
      message: `history 未按 +2 递增：round1=${history1} round2=${history2}（要求 history2 === history1 + 2）`,
    });
  }

  // B30-I43：已删除「第二轮回复回带第一轮标记词」判据（原 MARKER_MISSING）。
  // 依据：`packages/engine-bridge/driver/llm-echo.mjs:41-51,76` 按契约只回声最后一条
  // 真实 user 输入（`lastRealUserInput` 尾向前取最后一条 role=user 且非 `<system-reminder>`），
  // 第二轮回复文本只回带第二轮 user 消息本身，**永远不可能**含第一轮下发的标记词；
  // 用标记词回带判上下文延续，在回声契约下必然 FAIL，属判据选错证据，不是续接失败。
  // 上下文延续改由 history 计数严格 +2 佐证：第二轮 messages = 第一轮 messages +
  // 第一轮 assistant 回复 + 第二轮 user 消息，消息总数恰好多 2。

  if (problems.length > 0) {
    return { status: 'FAIL', code: problems[0].code, detail: problems.map((p) => p.message).join('；') };
  }
  return {
    status: 'PASS',
    detail: `history1=${history1} history2=${history2}（history2 === history1 + 2）；续接上下文由 history 计数 +2 佐证`,
  };
});

// ───────────────────────────── dump-config 四标记自检（I26 判据 2） ─────────────────────────────

function dockerAvailable() {
  return sh('docker', ['--version']).code === 0;
}

/**
 * 解析要喂给闭包 dump 的渲染产物。
 * @returns {Promise<{source: string, text: string, hostPath: string, containerPath: string}>}
 */
async function resolvePatchProduct() {
  // 1) 显式指定的产物文件（本机路径）。
  if (cfg.patchFile) {
    if (!existsSync(cfg.patchFile)) {
      return { source: 'patch-file', missingDir: cfg.patchFile, text: '', hostPath: '', containerPath: '' };
    }
    const text = readFileSync(cfg.patchFile, 'utf8');
    const containerPath = `/tmp/dsh-e2e/${path.basename(cfg.patchFile)}`;
    return { source: 'patch-file', text, hostPath: cfg.patchFile, containerPath };
  }
  // 2) 桥侧渲染产物目录（DSH_PATCH_DIR，容器内）；取最新一份。
  if (!dryRun && dockerAvailable()) {
    const list = sh('docker', ['exec', cfg.bridgeContainer, 'sh', '-c',
      "ls -t /tmp/dsh-patches/*.yml 2>/dev/null | head -1"]);
    const containerPath = list.stdout.trim().split(/\r?\n/)[0] || '';
    if (!containerPath) {
      return { source: 'bridge-patch-dir', missingDir: '/tmp/dsh-patches', text: '', hostPath: '', containerPath: '' };
    }
    const cat = sh('docker', ['exec', cfg.bridgeContainer, 'cat', containerPath]);
    if (cat.code === 0) {
      return { source: 'bridge-patch-dir', text: cat.stdout, hostPath: '', containerPath };
    }
  }
  // 3) 兜底：按 I25 形状合成（仅验证 dump 自检机制；不冒充真机渲染结果）。
  const text = buildExpectedPatchYaml({ pluginName: cfg.pluginName, mcpUrl: cfg.mcpUrl });
  const hostPath = path.join(cfg.workDir, 'e2e-product.yml');
  if (!dryRun) {
    mkdirSync(cfg.workDir, { recursive: true });
    writeFileSync(hostPath, text, 'utf8');
  }
  return { source: 'synthetic-fixture', text, hostPath, containerPath: '/tmp/dsh-e2e/e2e-product.yml' };
}

/** 破坏验证：把指定标记对应的产物段注释掉，模拟该插件未渲染进产物。 */
function markBrokenVariant(text, missingMark) {
  if (missingMark === 'dsh-mcp-client') {
    return text.split(/\r?\n/)
      .map((line) => (/mcp-kb|dsh-mcp-client|serverName|streamable-http|127\.0\.0\.1:8300/.test(line) ? `# ${line}` : line))
      .join('\n');
  }
  return text.split(/\r?\n/)
    .map((line) => (line.includes(missingMark) ? `# ${line}` : line))
    .join('\n');
}

/** 在桥容器内跑闭包 `--dump-config`；返回 dump 输出与调用形态。 */
function runDumpConfig(product) {
  if (!dockerAvailable()) {
    return { invoked: 'unavailable', code: 1, stdout: '', stderr: '本机无 docker，且未配置本地闭包路径；dump 自检只能在真机栈内跑' };
  }
  // 宿主侧产物先拷进容器；桥侧目录产物已在容器内。cp 失败单独归类为「产物投递目录缺失」，
  // 不与「执行手段不可用」混报（B30-I35 失败码拆分）。
  if (product.hostPath) {
    const cp = sh('docker', ['cp', product.hostPath, `${cfg.bridgeContainer}:${product.containerPath}`]);
    if (cp.code !== 0) {
      return { invoked: 'cp-failed', code: cp.code, stdout: '', stderr: `docker cp 失败：${cp.stderr.trim().slice(-200)}` };
    }
  }
  const inner = [
    `DSH_HOME=${cfg.dumpHome}`, 'node', '/app/runtime/dsh/lib/bin.js',
    '--profile', 'sdk', '--patch', product.containerPath, '--dump-config',
  ].join(' ');
  const run = sh('docker', ['exec', cfg.bridgeContainer, 'sh', '-c', inner]);
  return { invoked: 'docker-exec', code: run.code, stdout: run.stdout, stderr: run.stderr };
}

step('dump-selfcheck', 'dump-config 四标记自检：渲染产物喂闭包 dump，grep 四标记（缺一即 FAIL）', async () => {
  if (dryRun) {
    printPlan('docker', ['exec', cfg.bridgeContainer, 'sh', '-c',
      `DSH_HOME=${cfg.dumpHome} node /app/runtime/dsh/lib/bin.js --profile sdk --patch <产物> --dump-config`]);
    return { status: 'PLANNED', detail: 'dry-run：不跑闭包 dump' };
  }
  const product = await resolvePatchProduct();
  // 产物目录 / 文件不存在：独立码 `DUMP_PATCH_DIR_MISSING`，不与「目录在但缺标记」混报。
  if (product.missingDir) {
    return {
      status: 'FAIL',
      code: CHECK_CODE.DUMP_PATCH_DIR_MISSING,
      detail: `产物目录 / 文件不存在：${product.missingDir}（source=${product.source}）`,
    };
  }
  const productText = cfg.selfcheckMissingMark
    ? markBrokenVariant(product.text, cfg.selfcheckMissingMark)
    : product.text;

  // 破坏验证模式下，变体先落盘再喂 dump（注释段不进闭包 patch）。
  let feed = product;
  if (cfg.selfcheckMissingMark) {
    const brokenHost = path.join(cfg.workDir, 'e2e-product-broken.yml');
    mkdirSync(cfg.workDir, { recursive: true });
    writeFileSync(brokenHost, productText, 'utf8');
    feed = { source: `broken-variant(${cfg.selfcheckMissingMark})`, text: productText, hostPath: brokenHost, containerPath: '/tmp/dsh-e2e/e2e-product-broken.yml' };
  }

  const dump = runDumpConfig(feed);
  if (dump.invoked === 'unavailable') {
    return { status: 'FAIL', code: CHECK_CODE.DUMP_CHECK_UNAVAILABLE, detail: dump.stderr };
  }
  if (dump.invoked === 'cp-failed') {
    return {
      status: 'FAIL',
      code: CHECK_CODE.DUMP_PATCH_DIR_MISSING,
      detail: `产物投递失败（容器内产物目录缺失）：${dump.stderr}`,
    };
  }
  const result = checkDumpMarks(dump.stdout);
  const hitLines = result.hits.map((h) => `[${h.mark}] ${h.line}`);
  const detail = [`source=${feed.source} invoked=${dump.invoked} dumpExit=${dump.code}`, ...hitLines].join('\n');

  const stageCode = classifyDumpStage({
    dockerAvailable: true,
    productSourceMissing: false,
    cpFailed: false,
    missingMarks: result.missing,
  });
  if (stageCode === CHECK_CODE.DUMP_MARK_MISSING) {
    return {
      status: 'FAIL',
      code: stageCode,
      detail: `${detail}\n缺失标记：${result.missing.join(', ')}`,
    };
  }
  return { status: 'PASS', detail };
});

// ───────────────────────────── 执行与汇总 ─────────────────────────────

/** `--only` 过滤：逗号分隔步骤 id；缺省跑全部。 */
function selectedSteps() {
  const only = new Set(String(parseArgv(process.argv.slice(2)).only || '')
    .split(',').map((s) => s.trim()).filter(Boolean));
  if (only.size === 0) return steps;
  return steps.filter((s) => only.has(s.id));
}

/** 纯函数干跑自检：不连真机，复核断言库口径（破坏用例必须判红）。 */
function runSelfTest() {
  const cases = [];
  const record = (name, ok, detail = '') => {
    cases.push({ name, ok, detail });
    console.log(`SELFTEST case=${name} ${ok ? 'PASS' : 'FAIL'}${detail ? ` · ${detail}` : ''}`);
  };

  const goodDump = [
    'bundle: @deepseek-ai/dsh-sdk-jsonrpc-server',
    'name: "@deepseek-ai/dsh-mcp-client"',
    'name: "/app/runtime/dsh/plugins/llm-echo.mjs"',
    '- id: "agent-preset-registry"',
  ].join('\n');
  const good = checkDumpMarks(goodDump);
  record('dump-marks-all-hit', good.ok && good.missing.length === 0);

  const brokenDump = goodDump.replace(/dsh-mcp-client[^\n]*/, '(removed)');
  const broken = checkDumpMarks(brokenDump);
  record('dump-marks-missing-is-red', !broken.ok && broken.missing.includes('dsh-mcp-client'),
    `missing=${broken.missing.join(',')}`);

  // B30-I35：agent 名解析 / 同名复用 / dump 失败阶段归类（纯函数级，不连真机）。
  record('agent-suffix-explicit-wins',
    resolveAgentSuffix({ suffix: 'xyz', imageTag: 'b30-d1fda7b', headSha: 'deadbeef' }) === 'xyz');
  record('agent-suffix-from-image-tag',
    resolveAgentSuffix({ suffix: '', imageTag: 'b30-d1fda7b', headSha: '' }) === 'd1fda7b');
  record('agent-suffix-tag-no-prefix',
    resolveAgentSuffix({ suffix: '', imageTag: 'abc123456', headSha: '' }) === 'abc1234');
  record('agent-suffix-from-head-sha',
    resolveAgentSuffix({ suffix: '', imageTag: '', headSha: 'a1b2c3d' }) === 'a1b2c3d');
  record('agent-suffix-fallback-local',
    resolveAgentSuffix({ suffix: '', imageTag: '', headSha: '' }) === 'local');
  record('agent-name-override-wins',
    resolveAgentName({ override: 'custom-name', prefix: 'e2e-agent-b30', suffix: 'local' }) === 'custom-name');
  record('agent-name-default-composed',
    resolveAgentName({ override: '', prefix: 'e2e-agent-b30', suffix: 'd1fda7b' }) === 'e2e-agent-b30-d1fda7b');

  const lsItems = [
    { agentId: 'agt_aaa', name: 'e2e-agent-b30-d1fda7b' },
    { agentId: 'agt_bbb', name: 'other-agent' },
  ];
  const reuseHit = pickAgentByName(lsItems, 'e2e-agent-b30-d1fda7b');
  record('agent-reuse-pick-hit', reuseHit !== null && reuseHit.agentId === 'agt_aaa');
  record('agent-reuse-pick-miss', pickAgentByName(lsItems, 'nope') === null);

  record('dump-stage-dir-missing',
    classifyDumpStage({ dockerAvailable: true, productSourceMissing: true, cpFailed: false, missingMarks: [] })
      === CHECK_CODE.DUMP_PATCH_DIR_MISSING);
  record('dump-stage-cp-failed-is-dir-missing',
    classifyDumpStage({ dockerAvailable: true, productSourceMissing: false, cpFailed: true, missingMarks: [] })
      === CHECK_CODE.DUMP_PATCH_DIR_MISSING);
  record('dump-stage-mark-missing',
    classifyDumpStage({ dockerAvailable: true, productSourceMissing: false, cpFailed: false, missingMarks: ['llm-echo.mjs'] })
      === CHECK_CODE.DUMP_MARK_MISSING);
  record('dump-stage-unavailable',
    classifyDumpStage({ dockerAvailable: false, productSourceMissing: false, cpFailed: false, missingMarks: [] })
      === CHECK_CODE.DUMP_CHECK_UNAVAILABLE);
  record('dump-stage-ok',
    classifyDumpStage({ dockerAvailable: true, productSourceMissing: false, cpFailed: false, missingMarks: [] }) === 'OK');

  record('history-parse', parseHistoryCount('[dsh-echo] history=5 echo: hi') === 5);
  record('history-from-summary', historyCountFromSummary({ finalText: '[dsh-echo] history=7' }) === 7);

  const mkEvent = (sequence, type, sessionId, extra = {}) => ({
    eventId: `evt_${sequence}`, sessionId, runId: 'run-1', type, sequence, payload: {}, ...extra,
  });
  const okEvents = [
    mkEvent(0, 'run.started', 's-1'),
    mkEvent(1, 'text.delta', 's-1'),
    mkEvent(2, 'run.finished', 's-1', { payload: { outcome: 'finished' } }),
  ];
  const okReplay = analyzeReplay(okEvents, 's-1');
  record('replay-contiguous-ok', okReplay.ok && okReplay.endMarker !== null, `seq=${JSON.stringify(okReplay.seqRange)}`);

  const gapEvents = [mkEvent(0, 'run.started', 's-1'), mkEvent(2, 'run.finished', 's-1')];
  const gapReplay = analyzeReplay(gapEvents, 's-1');
  record('replay-gap-is-red', !gapReplay.ok && gapReplay.problems.some((p) => p.code === CHECK_CODE.SESSION_SEQ_GAP));

  const emptyReplay = analyzeReplay([], 's-1');
  record('replay-empty-is-red', !emptyReplay.ok && emptyReplay.problems[0].code === CHECK_CODE.EVENT_STREAM_EMPTY);

  // ── B30-I38：Python 二进制探测 / transport 枚举 / 07 断言分类（纯函数级，不连真机） ──

  record('python-bin-env-explicit-wins', (() => {
    const r = resolvePythonBin({ DSH_PYTHON: '/opt/py/bin/python' }, () => false);
    return r.bin === '/opt/py/bin/python' && r.source === 'env';
  })());
  record('python-bin-python3-probe', (() => {
    const r = resolvePythonBin({}, (b) => b === 'python3');
    return r.bin === 'python3' && r.source === 'python3';
  })());
  record('python-bin-python-fallback', (() => {
    const r = resolvePythonBin({}, (b) => b === 'python');
    return r.bin === 'python' && r.source === 'python';
  })());
  record('python-bin-none-lists-candidates', (() => {
    const r = resolvePythonBin({}, () => false);
    return r.bin === '' && r.source === 'none' && r.probed.includes('python3') && r.probed.includes('python');
  })());

  record('transport-accept-stdio', validateMcpTransport('stdio').ok === true);
  record('transport-accept-streamable-http', validateMcpTransport('streamable-http').ok === true);
  record('transport-rejects-http-with-hint', (() => {
    const r = validateMcpTransport('http');
    return !r.ok && /streamable-http/.test(r.message);
  })());
  record('transport-rejects-unknown', !validateMcpTransport('websocket').ok);

  record('round-end-final-hit', detectRoundEnd({ typeCounts: { text: 3, final: 1 } }).ok);
  record('round-end-stream-done-hit', detectRoundEnd({ typeCounts: { text: 2, 'stream.done': 1 } }).ok);
  record('round-end-turn-end-hit', detectRoundEnd({ typeCounts: { text: 1, 'turn/end': 1 } }).ok);
  record('round-end-missing-is-red', !detectRoundEnd({ typeCounts: { text: 3 } }).ok);

  record('patch-listing-hit', classifyPatchListing(['/tmp/dsh-patches/ps_a.yml', '/tmp/dsh-patches/ps_b.yml']).ok);
  record('patch-listing-empty-is-red', !classifyPatchListing([]).ok);

  record('bridge-log-via-agent-hit', matchBridgePresetLog('[bridge-preset] 预设解析命中 via=agent agentId=agt_x presetId=ps_y').ok);
  record('bridge-log-via-direct-hit', matchBridgePresetLog('[bridge-preset] 预设解析命中 via=direct presetId=ps_y').ok);
  record('bridge-log-mount-skipped-hit', matchBridgePresetLog('[bridge-preset] mount=skipped reason=platform-id value=agt_x').ok);
  record('bridge-log-miss-is-red', !matchBridgePresetLog('[bridge-preset] 别的日志行').ok);
  record('bridge-log-miss-carries-mount-status', (() => {
    const r = matchBridgePresetLog('{"agentPreset":{"mounted":false,"status":"failed","detail":"Unknown agent preset: ps_x"}}');
    return !r.ok && r.mountLines.length > 0 && /mounted["=:]*false/.test(r.mountLines[0]);
  })());
  record('bridge-log-hit-still-carries-mount-status', (() => {
    const r = matchBridgePresetLog('[bridge-preset] 预设解析命中 via=agent agentId=agt_x presetId=ps_y\n{"agentPreset":{"mounted":true,"status":"mounted"}}');
    return r.ok && r.mountLines.length > 0;
  })());

  const allOk = cases.every((c) => c.ok);
  console.log(allOk ? 'SELFTEST=OK' : 'SELFTEST=FAIL');
  process.exit(allOk ? EXIT_OK : 1);
}

async function main() {
  if (cfg.mode !== 'dry-run' && cfg.mode !== 'run') {
    console.error(`未知模式 \`${cfg.mode}\`（只支持 dry-run / run）`);
    process.exit(EXIT_USAGE);
  }
  if (parseArgv(process.argv.slice(2))['self-test']) {
    runSelfTest();
    return;
  }
  if (!dryRun) {
    mkdirSync(cfg.workDir, { recursive: true });
  }

  console.log(`[e2e] 模式=${cfg.mode} 平台=${cfg.baseUrl} 桥=${cfg.bridgeUrl} 回声provider=${cfg.echoProvider}`);
  console.log('[e2e] ────────────────────────────────────────────────────────');

  const active = selectedSteps();
  const results = [];
  for (const s of active) {
    let res;
    try {
      res = await s.fn();
    } catch (error) {
      res = { status: 'FAIL', detail: `步骤未捕获异常：${String(error && error.message || error)}` };
    }
    results.push({ id: s.id, title: s.title, ...res });
    console.log(`${s.id}  ${res.status.padEnd(7)} ${s.title}`);
    if (res.code) console.log(`        ↳ code=${res.code}`);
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
