#!/usr/bin/env node
/**
 * B30-I28b（issue #143）· 主动链真机冒烟脚本（可复跑；node 内置模块零三方依赖）。
 *
 * 四步验收口径（issue #143）：
 *   01-post-event    POST /v1/events 投一条组织事件（org-a，最小合法信封）；
 *   02-stream-lookup  ORG_EVENTS 流里查到对应 event_id；
 *   03-wake-log       wake_log 表到终态（ok / failed / dead；不得停在 running），带超时轮询；
 *   04-session-turns 管家会话内至少一条 user 轮 + 一条 assistant 轮。
 *
 * 鉴权 / 凭据纪律（硬口径）：
 *   - 事件注入：`DSH__EVENTS__TOKEN`（兼容 `DSH_EVENTS_TOKEN`），`Authorization: Bearer <token>`；
 *   - 桥内部令牌：`DSH__ARCHIVE__INTERNALTOKEN`（兼容回落 `DSH_INTERNAL_TOKEN`，回落即打 deprecation 警告），`X-Internal-Token`；
 *   - C7 读口令牌：`BUTLER_SMOKE_C7_TOKEN` → `DSH__C7__INTERNALTOKEN`（VM `.env` 名）→ `DSH_INTERNAL_TOKEN`
 *     （兼容旧调用；回落 `DSH_INTERNAL_TOKEN` 即打 deprecation 警告）；04 步会话读口只认本槽；
 *   - 脚本只从环境变量 / 本地凭据读值，日志与回执一律打 `***`，不回显任何令牌、secret、clientSecret；
 *   - 失败必须带可判读原因：HTTP 码 / 上游错误码 / 表里实际 outcome；不许吞错。
 *
 * 两种模式：
 *   `--dry-run`（缺省）：只做参数与配置校验，打印将要执行的步骤序列，不发网络请求、不起子进程；
 *   `--run`（或 `BUTLER_SMOKE_MODE=run`）：对真实栈执行四步。
 *
 * 旧镜像口径：tag `b30-dcdc6f3` 不含 I28a 装配代码（无 `butler/ports/*`、`wake_log` 表未建），
 * 四步必然在 02/03 收口；这是预期基线，不是脚本缺陷。脚本面向「新镜像起来后一条命令复跑」设计。
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const EXIT_OK = 0;
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;

/** wake_log 终态集合（代码口径：ok / failed / dead；issue 行文里的 done 对应 ok）。 */
const TERMINAL_OUTCOMES = new Set(['ok', 'failed', 'dead']);
const STREAM_NAME = 'ORG_EVENTS';

// ───────────────────────────── 参数 / 环境解析 ─────────────────────────────

function parseArgv(argv) {
  const opts = {};
  const valueFlags = new Set([
    'base-url', 'org', 'nats-url', 'nats-url-internal', 'nats-container',
    'platform-container', 'pg-container', 'pg-url', 'wait-ms', 'poll-ms', 'timeout-ms',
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

/**
 * 按优先级链取令牌：返回 `{ value, source }`；`source` 是实际命中的变量名（用于 dry-run / 回执
 * 标明取到哪一槽，**不打印值**）；未命中则 `source=null`。
 */
function pickToken(env, chain) {
  for (const name of chain) {
    const raw = env[name];
    if (raw !== undefined && String(raw).trim() !== '') {
      return { value: String(raw).trim(), source: name };
    }
  }
  return { value: '', source: null };
}

function readConfig(opts, env) {
  const num = (raw, fallback) => {
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 ? n : fallback;
  };
  // 桥内部令牌（archive / 内部会话面）与 C7 读口令牌（04 步 agui/events）两槽分离，互不兜底。
  const bridge = pickToken(env, ['DSH__ARCHIVE__INTERNALTOKEN', 'DSH_INTERNAL_TOKEN']);
  const c7 = pickToken(env, ['BUTLER_SMOKE_C7_TOKEN', 'DSH__C7__INTERNALTOKEN', 'DSH_INTERNAL_TOKEN']);
  const deprecationWarnings = [];
  if (bridge.source === 'DSH_INTERNAL_TOKEN') {
    deprecationWarnings.push('桥内部令牌走旧口径 DSH_INTERNAL_TOKEN；建议改注 DSH__ARCHIVE__INTERNALTOKEN（B31-I11 起两令牌分离）');
  }
  if (c7.source === 'DSH_INTERNAL_TOKEN') {
    deprecationWarnings.push('C7 读口令牌走旧口径 DSH_INTERNAL_TOKEN；建议改注 BUTLER_SMOKE_C7_TOKEN / DSH__C7__INTERNALTOKEN（B31-I11 起两令牌分离）');
  }
  return {
    mode: opts.mode || (opts['dry-run'] ? 'dry-run' : opts.run ? 'run' : env.BUTLER_SMOKE_MODE || 'dry-run'),
    baseUrl: (opts['base-url'] || env.DSH_BASE_URL || 'http://127.0.0.1:3100').replace(/\/+$/, ''),
    org: opts.org || env.DSH_ORG || 'org-a',
    eventsToken: env.DSH__EVENTS__TOKEN || env.DSH_EVENTS_TOKEN || '',
    internalToken: bridge.value,
    internalTokenSource: bridge.source,
    c7Token: c7.value,
    c7TokenSource: c7.source,
    deprecationWarnings,
    natsUrl: opts['nats-url'] || env.DSH_NATS_URL || 'nats://127.0.0.1:4222',
    // 容器内回环 NATS 地址：宿主侧 CLI 用 natsUrl，平台容器内 fallback 探针用内网服务名。
    natsUrlInternal: opts['nats-url-internal'] || env.BUTLER_NATS_URL_INTERNAL || 'nats://dsh-nats:4222',
    natsContainer: env.DSH_NATS_CONTAINER || 'dsh-nats',
    platformContainer: env.DSH_PLATFORM_CONTAINER || 'dsh-platform-core',
    pgContainer: env.DSH_PG_CONTAINER || 'dsh-postgres',
    pgUrl: env.DSH_PG_URL || env.DSH__SESSION__PG__URL || '',
    waitMs: num(env.BUTLER_SMOKE_WAIT_MS, 120_000),
    pollMs: num(env.BUTLER_SMOKE_POLL_MS, 3_000),
    timeoutMs: num(env.BUTLER_SMOKE_TIMEOUT_MS, 30_000),
  };
}

// ───────────────────────────── 小工具 ─────────────────────────────

/** 令牌脱敏：任何日志 / 报错里都只留 `***`。 */
const mask = () => '***';

function httpRequest(method, url, { headers = {}, body, timeoutMs } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = fetch(url, { method, headers, body, signal: controller.signal });
    return res.then(async (response) => {
      const text = await response.text();
      let json = null;
      try {
        json = text === '' ? null : JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: response.status, text, json };
    });
  } catch (error) {
    const aborted = error?.name === 'AbortError';
    return Promise.resolve({
      status: 0,
      text: '',
      json: null,
      error: aborted ? `TIMEOUT_AFTER_${String(timeoutMs)}MS` : String(error?.message ?? error),
    });
  } finally {
    clearTimeout(timer);
  }
}

function runCmd(args, { input } = {}) {
  const r = spawnSync(args[0], args.slice(1), { input, encoding: 'utf-8', timeout: 60_000 });
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function dockerAvailable() {
  const r = runCmd(['docker', '--version']);
  return r.code === 0;
}

/** 事件 id 安全字符集（ULID）；用于拼 SQL / 命令行前的形状校验。 */
function safeEventId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9]+$/.test(id);
}

/** 报错文本取首条非空行：末段截断会把真正的 ReferenceError / 模块名截掉，reason 只留可判读第一行。 */
function firstLine(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)[0] ?? '';
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ───────────────────────────── 结果登记 ─────────────────────────────

const tally = { passed: 0, failed: 0, skipped: 0 };
const details = [];

function record(step, result, detail) {
  const line = `STEP=${step} RESULT=${result} detail=${detail}`;
  console.log(line);
  details.push({ step, result, detail });
  if (result === 'PASS') tally.passed += 1;
  else if (result === 'FAIL') tally.failed += 1;
  else tally.skipped += 1;
}

// ───────────────────────────── 02 步：流查找通道 ─────────────────────────────

/** 通道 1：宿主 nats CLI。 */
function hostNatsCliAvailable() {
  return runCmd(['nats', '--version']).code === 0;
}

/** 通道 2：NATS 容器内 nats CLI。 */
function containerNatsCliAvailable(cfg) {
  if (!dockerAvailable()) return false;
  return runCmd(['docker', 'exec', cfg.natsContainer, 'nats', '--version']).code === 0;
}

/** 通道 3：platform-core 容器内自带 nats 包（bundled client 探针）。 */
async function lookupViaBundledClient(cfg, eventId) {
  if (!dockerAvailable()) return { ok: false, reason: 'DOCKER_UNAVAILABLE' };
  const probeDir = mkdtempSync(path.join(os.tmpdir(), 'i28b-nats-probe-'));
  const probeLocal = path.join(probeDir, 'probe.mjs');
  writeFileSync(probeLocal, BUNDLED_PROBE_JS, 'utf-8');
  const probeRemote = '/tmp/i28b-nats-probe.mjs';
  const cp = runCmd(['docker', 'cp', probeLocal, `${cfg.platformContainer}:${probeRemote}`]);
  if (cp.code !== 0) {
    rmSync(probeDir, { recursive: true, force: true });
    return { ok: false, reason: `DOCKER_CP_FAIL:${firstLine(cp.stderr) || firstLine(cp.stdout)}` };
  }
  try {
    const r = runCmd(['docker', 'exec', cfg.platformContainer, 'node', probeRemote, eventId, cfg.natsUrlInternal]);
    if (r.code !== 0) {
      return { ok: false, reason: `PROBE_EXIT_${String(r.code)}:${firstLine(r.stderr) || firstLine(r.stdout)}` };
    }
    let parsed = null;
    try {
      parsed = JSON.parse(r.stdout.trim());
    } catch {
      return { ok: false, reason: 'PROBE_BAD_JSON' };
    }
    if (parsed && parsed.found === true) return { ok: true, subject: parsed.subject ?? '' };
    return { ok: false, reason: parsed?.error ?? 'EVENT_NOT_IN_STREAM' };
  } finally {
    runCmd(['docker', 'exec', cfg.platformContainer, 'rm', '-f', probeRemote]);
    rmSync(probeDir, { recursive: true, force: true });
  }
}

/**
 * 容器内探针源码（ESM，`.mjs` 由 node 直接执行）：连本机 NATS，拉取 ORG_EVENTS 最近消息，
 * 按 event_id 比对。
 *
 * 2.29.3 客户端口径（构建 #15 真机实证）：
 *   - `jetstream()` 上没有 `consumers.create` / `streams.info`，流与消费者元信息一律走
 *     `connection.jetstreamManager()`（`manager.streams.info` / `manager.consumers.add`）；
 *   - `consumer.fetch()` 在这版返回的批次不可靠地暴露为 async iterable，逐条用
 *     `consumer.next({ expires })` 取更稳；
 *   - nats 包是 CJS 形态，ESM 探针内经 `createRequire` 取 `/app/node_modules/nats`。
 */
const BUNDLED_PROBE_JS = `
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { connect } = require('/app/node_modules/nats');

const eventId = process.argv[2];
const servers = process.argv[3];
const STREAM_NAME = ${JSON.stringify(STREAM_NAME)};

(async () => {
  let nc;
  try {
    nc = await connect({ servers, timeout: 5000, waitOnFirstConnect: false, maxReconnectAttempts: 1 });
    const manager = await nc.jetstreamManager();
    await manager.streams.info(STREAM_NAME);
    const js = nc.jetstream();
    const info = await manager.consumers.add(STREAM_NAME, {
      filter_subject: '>',
      ack_policy: 'explicit',
      max_deliver: 1,
      inactive_threshold: 60_000 * 1_000_000,
    });
    const consumer = await js.consumers.get(STREAM_NAME, info.name);
    let found = false;
    let subject = '';
    for (let i = 0; i < 300 && !found; i += 1) {
      const msg = await consumer.next({ expires: 4000 });
      if (msg === null) break;
      try {
        const j = JSON.parse(new TextDecoder().decode(msg.data));
        if (j.event_id === eventId) { found = true; subject = msg.subject; break; }
      } catch (_) { /* 非 JSON 帧跳过 */ }
      msg.ack();
    }
    console.log(JSON.stringify({ found, subject }));
    await nc.close();
  } catch (e) {
    console.log(JSON.stringify({ found: false, error: String((e && e.message) || e) }));
    process.exit(3);
  }
})();
`;

async function lookupInStream(cfg, eventId) {
  // 通道 1：宿主 CLI
  if (hostNatsCliAvailable()) {
    const r = runCmd(['nats', 'stream', 'view', STREAM_NAME]);
    if (r.code === 0 && r.stdout.includes(eventId)) return { ok: true, channel: 'host-nats-cli' };
    return { ok: false, channel: 'host-nats-cli', reason: 'EVENT_NOT_IN_STREAM' };
  }
  // 通道 2：容器内 CLI
  if (containerNatsCliAvailable(cfg)) {
    const r = runCmd(['docker', 'exec', cfg.natsContainer, 'nats', 'stream', 'view', STREAM_NAME]);
    if (r.code === 0 && r.stdout.includes(eventId)) return { ok: true, channel: 'container-nats-cli' };
    return { ok: false, channel: 'container-nats-cli', reason: 'EVENT_NOT_IN_STREAM' };
  }
  // 通道 3：bundled client 探针
  const bundled = await lookupViaBundledClient(cfg, eventId);
  return bundled.ok
    ? { ok: true, channel: 'bundled-nats-client' }
    : { ok: false, channel: 'bundled-nats-client', reason: bundled.reason };
}

// ───────────────────────────── 03 步：wake_log 查询 ─────────────────────────────

function queryWakeLog(cfg, eventId) {
  if (!dockerAvailable()) return { error: 'DOCKER_UNAVAILABLE' };
  const sql =
    `SELECT wake_id, outcome, session_id, started_at, ended_at FROM wake_log ` +
    `WHERE trigger_event_id = '${eventId}' ORDER BY started_at ASC, wake_id ASC`;
  const r = runCmd(['docker', 'exec', cfg.pgContainer, 'psql', cfg.pgUrl, '-t', '-A', '-F|', '-c', sql]);
  if (r.code !== 0) {
    const err = r.stderr || r.stdout;
    if (/relation .*wake_log.* does not exist|UndefinedTable/.test(err)) {
      return { error: 'WAKE_LOG_TABLE_MISSING', detail: firstLine(err) };
    }
    return { error: 'PSQL_FAIL', detail: firstLine(err) };
  }
  const rows = r.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [wakeId, outcome, sessionId, startedAt, endedAt] = line.split('|');
      return { wakeId, outcome, sessionId: sessionId || null, startedAt, endedAt };
    });
  return { rows };
}

// ───────────────────────────── 主流程 ─────────────────────────────

async function step01PostEvent(cfg) {
  const body = {
    org_id: cfg.org,
    domain: 'business',
    type: 'business.butler-smoke',
    subject_ref: 'butler-smoke-i28b',
  };
  const res = await httpRequest('POST', `${cfg.baseUrl}/v1/events`, {
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.eventsToken}` },
    body: JSON.stringify(body),
    timeoutMs: cfg.timeoutMs,
  });
  if (res.status === 0) {
    record('01-post-event', 'FAIL', `NETWORK_ERROR:${res.error}`);
    return null;
  }
  if (res.status !== 201 && res.status !== 200) {
    const code = res.json?.error?.code ?? 'HTTP_' + String(res.status);
    const msg = res.json?.error?.message ?? res.text.slice(0, 120);
    record('01-post-event', 'FAIL', `HTTP ${String(res.status)} code=${code} message=${msg}`);
    return null;
  }
  const eventId = res.json?.eventId;
  if (!safeEventId(eventId)) {
    record('01-post-event', 'FAIL', `响应缺 event_id（形状非法）：body=${res.text.slice(0, 120)}`);
    return null;
  }
  record('01-post-event', 'PASS', `event_id=${eventId} http=${String(res.status)}${res.json?.duplicate ? ' duplicate=true' : ''}`);
  return eventId;
}

async function step02StreamLookup(cfg, eventId) {
  const lookup = await lookupInStream(cfg, eventId);
  if (lookup.ok) {
    record('02-stream-lookup', 'PASS', `event_id=${eventId} channel=${lookup.channel}${lookup.subject ? ` subject=${lookup.subject}` : ''}`);
    return true;
  }
  if (lookup.reason === 'DOCKER_UNAVAILABLE' || lookup.reason === 'DOCKER_CP_FAIL') {
    record('02-stream-lookup', 'SKIP', `流查找通道不可用：${lookup.reason}`);
    return false;
  }
  record('02-stream-lookup', 'FAIL', `流内未查到 event_id=${eventId} channel=${lookup.channel ?? '-'} reason=${lookup.reason ?? 'EVENT_NOT_IN_STREAM'}`);
  return false;
}

/** `started_at`（PG timestamptz / ISO 串）到现在的整秒数；解析不出返回 null。 */
function elapsedSeconds(startedAt) {
  const t = Date.parse(startedAt);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.round((Date.now() - t) / 1000));
}

/** 终态失败 detail：带行数、耗时（started_at 至今秒数）与定位字段。 */
function terminalFailDetail(rows, latest) {
  const elapsed = elapsedSeconds(latest.startedAt);
  const elapsedText = elapsed === null ? 'elapsed=?' : `elapsed=${String(elapsed)}s`;
  return `rows=${String(rows.length)} ${elapsedText} wake_id=${latest.wakeId} session_id=${latest.sessionId ?? '-'} started_at=${latest.startedAt}`;
}

async function step03WakeLog(cfg, eventId) {
  const deadline = Date.now() + cfg.waitMs;
  let lastRows = [];
  let queryError = null;
  // 轮询到终态：`ok` 才算成功；`failed` / `dead` 是终态失败；`running` 继续等到超时上限。
  for (;;) {
    const q = queryWakeLog(cfg, eventId);
    if (q.error) {
      queryError = q;
      if (q.error === 'WAKE_LOG_TABLE_MISSING') {
        record('03-wake-log', 'FAIL', `wake_log 表不存在（旧镜像未含 I28a 迁移）：${q.detail}`);
        return { terminal: false, sessionId: null };
      }
      // 瞬时库错：继续轮询到超时；原因留到超时收口时带出。
      if (Date.now() >= deadline) break;
      await sleep(cfg.pollMs);
      continue;
    }
    lastRows = q.rows;
    if (lastRows.length === 0) {
      if (Date.now() >= deadline) break;
      await sleep(cfg.pollMs);
      continue;
    }
    const latest = lastRows[lastRows.length - 1];
    if (!TERMINAL_OUTCOMES.has(latest.outcome)) {
      // 仍在 `running`（或其他非终态）：继续轮询到超时。
      if (Date.now() >= deadline) break;
      await sleep(cfg.pollMs);
      continue;
    }
    if (latest.outcome === 'ok') {
      record('03-wake-log', 'PASS', `outcome=ok wake_id=${latest.wakeId} session_id=${latest.sessionId ?? '-'} ended_at=${latest.endedAt ?? '-'}`);
      return { terminal: true, sessionId: latest.sessionId };
    }
    if (latest.outcome === 'failed') {
      record('03-wake-log', 'FAIL', `code=BUTLER_WAKE_FAILED outcome=failed ${terminalFailDetail(lastRows, latest)}`);
      return { terminal: true, sessionId: latest.sessionId };
    }
    record('03-wake-log', 'FAIL', `code=BUTLER_WAKE_DEAD outcome=dead ${terminalFailDetail(lastRows, latest)}`);
    return { terminal: true, sessionId: latest.sessionId };
  }

  if (lastRows.length === 0) {
    const errText = queryError ? ` 查询失败：${queryError.error} ${queryError.detail ?? ''}` : '';
    record('03-wake-log', 'FAIL', `超时 ${String(cfg.waitMs)}ms 内 wake_log 无 trigger_event_id=${eventId} 的记录（消费者未唤醒 / 未装配）${errText}`);
    return { terminal: false, sessionId: null };
  }
  const latest = lastRows[lastRows.length - 1];
  record('03-wake-log', 'FAIL', `停在非终态 outcome=${latest.outcome}（终态集 ok/failed/dead） ${terminalFailDetail(lastRows, latest)}`);
  return { terminal: false, sessionId: latest.sessionId };
}

async function step04SessionTurns(cfg, sessionId) {
  if (!sessionId) {
    record('04-session-turns', 'FAIL', 'wake_log 未回填 session_id，无法定位管家会话');
    return;
  }
  const res = await httpRequest('GET', `${cfg.baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/agui/events`, {
    headers: { 'x-internal-token': cfg.c7Token },
    timeoutMs: cfg.timeoutMs,
  });
  if (res.status === 0) {
    record('04-session-turns', 'FAIL', `NETWORK_ERROR:${res.error}`);
    return;
  }
  if (res.status === 401) {
    record(
      '04-session-turns',
      'FAIL',
      `HTTP 401 UNAUTHORIZED：C7 读口令牌不匹配（令牌未被 C7 会话读口接受；核对 BUTLER_SMOKE_C7_TOKEN / DSH__C7__INTERNALTOKEN 与平台 c7.internalToken 是否同值；当前取值槽=${cfg.c7TokenSource ?? '-'}）`,
    );
    return;
  }
  if (res.status === 404) {
    const code = res.json?.error?.code ?? 'NOT_FOUND';
    record('04-session-turns', 'FAIL', `HTTP 404 code=${code} session_id=${sessionId}`);
    return;
  }
  if (res.status >= 400) {
    const code = res.json?.error?.code ?? 'HTTP_' + String(res.status);
    const msg = res.json?.error?.message ?? res.text.slice(0, 120);
    record('04-session-turns', 'FAIL', `HTTP ${String(res.status)} code=${code} message=${msg}`);
    return;
  }
  const events = Array.isArray(res.json?.events) ? res.json.events : [];
  const roles = new Set();
  for (const ev of events) {
    if (ev && typeof ev.role === 'string' && ev.role) roles.add(ev.role);
  }
  const hasUser = roles.has('user');
  const hasAssistant = roles.has('assistant');
  if (hasUser && hasAssistant) {
    record('04-session-turns', 'PASS', `session_id=${sessionId} events=${String(events.length)} roles=${[...roles].join(',')}`);
    return;
  }
  const missing = [['user', hasUser], ['assistant', hasAssistant]].filter(([, ok]) => !ok).map(([r]) => r);
  record('04-session-turns', 'FAIL', `缺轮次角色：${missing.join(',')}（实际 roles=${[...roles].join(',') || '无'} events=${String(events.length)}） session_id=${sessionId}`);
}

function validateConfig(cfg) {
  const problems = [];
  if (!/^https?:\/\/.+/.test(cfg.baseUrl)) problems.push(`base-url 非法：${cfg.baseUrl}`);
  if (!cfg.eventsToken) problems.push('缺 DSH__EVENTS__TOKEN（事件注入 Bearer）');
  if (!cfg.internalToken) problems.push('缺 DSH__ARCHIVE__INTERNALTOKEN（桥内部令牌，X-Internal-Token；兼容回落 DSH_INTERNAL_TOKEN）');
  if (!cfg.c7Token) problems.push('缺 BUTLER_SMOKE_C7_TOKEN（C7 会话读口令牌，X-Internal-Token；兼容回落 DSH__C7__INTERNALTOKEN / DSH_INTERNAL_TOKEN）');
  if (!cfg.pgUrl) problems.push('缺 DSH__SESSION__PG__URL（wake_log 只读查询）');
  return problems;
}

async function main() {
  const opts = parseArgv(process.argv.slice(2));
  const cfg = readConfig(opts, process.env);
  const problems = validateConfig(cfg);

  for (const warning of cfg.deprecationWarnings) console.warn(`DEPRECATION: ${warning}`);

  if (opts.help || opts['help']) {
    printUsage();
    return EXIT_USAGE;
  }

  if (cfg.mode === 'dry-run') {
    if (problems.length > 0) {
      for (const p of problems) console.log(`CONFIG_PROBLEM: ${p}`);
      console.log('BUTLER_SMOKE_DRYRUN=CONFIG_FAIL');
      return EXIT_USAGE;
    }
    console.log('BUTLER_SMOKE_DRYRUN=OK planned=4');
    console.log(`  凭据槽位：events-token=*** bridge-internal=***(${cfg.internalTokenSource ?? '-'}) c7-read=***(${cfg.c7TokenSource ?? '-'})`);
    console.log(`  01 POST ${cfg.baseUrl}/v1/events (org=${cfg.org}, events-token=***)`);
    console.log(`  02 查 ${STREAM_NAME} 流（宿主/容器 nats CLI 落空时，由平台容器 bundled nats client 探针独立兜底）`);
    console.log(`  03 只读 SELECT wake_log（容器 ${cfg.pgContainer}，轮询到终态 ok/failed/dead，上限 ${String(cfg.waitMs)}ms）`);
    console.log(`  04 GET /v1/sessions/:sid/agui/events（X-Internal-Token=C7 读口令牌=***，取值槽=${cfg.c7TokenSource ?? '-'}）`);
    return EXIT_OK;
  }

  if (problems.length > 0) {
    for (const p of problems) console.log(`CONFIG_PROBLEM: ${p}`);
    console.log(`BUTLER_SMOKE=FAIL failed=${String(problems.length)}`);
    return EXIT_FAIL;
  }

  // 01 投事件
  const eventId = await step01PostEvent(cfg);
  if (!eventId) {
    printFinal();
    return EXIT_FAIL;
  }

  // 02 流内查找（不阻断 03：流通道不可用时仍可从库表侧判断）
  await step02StreamLookup(cfg, eventId);

  // 03 wake_log 终态
  const wake = await step03WakeLog(cfg, eventId);

  // 04 会话两轮
  await step04SessionTurns(cfg, wake.sessionId);

  printFinal();
  return tally.failed > 0 ? EXIT_FAIL : EXIT_OK;
}

function printFinal() {
  if (tally.failed === 0) {
    console.log(`BUTLER_SMOKE=OK passed=${String(tally.passed)} failed=0 skipped=${String(tally.skipped)}`);
  } else {
    console.log(`BUTLER_SMOKE=FAIL failed=${String(tally.failed)} passed=${String(tally.passed)} skipped=${String(tally.skipped)}`);
  }
}

function printUsage() {
  console.log(`用法:
  node scripts/b30/butler-smoke/butler-smoke.mjs [--dry-run|--run] [选项]

  选项（均可由同名环境变量覆盖）:
    --base-url <url>        platform-core 地址（默认 http://127.0.0.1:3100，DSH_BASE_URL）
    --org <org>            组织（默认 org-a，DSH_ORG）
    --nats-url <url>       宿主侧 NATS 地址（默认 nats://127.0.0.1:4222，DSH_NATS_URL）
    --nats-url-internal <url> 平台容器内探针用 NATS 地址（默认 nats://dsh-nats:4222）
    --wait-ms <ms>         03 步终态轮询上限（默认 120000，BUTLER_SMOKE_WAIT_MS）
    --poll-ms <ms>         轮询间隔（默认 3000，BUTLER_SMOKE_POLL_MS）
    --timeout-ms <ms>      单次 HTTP 超时（默认 30000，BUTLER_SMOKE_TIMEOUT_MS）

  凭据从环境变量读取，脚本不回显任何密钥值。

  凭据槽位（两令牌分离，互不兜底）:
    桥内部令牌   DSH__ARCHIVE__INTERNALTOKEN（兼容回落 DSH_INTERNAL_TOKEN，回落打 DEPRECATION 警告）
    C7 读口令牌  BUTLER_SMOKE_C7_TOKEN → DSH__C7__INTERNALTOKEN → DSH_INTERNAL_TOKEN（兼容回落，回落打 DEPRECATION 警告）`);
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`FATAL: ${String(error?.message ?? error)}`);
    console.log('BUTLER_SMOKE=FAIL failed=1');
    process.exit(EXIT_FAIL);
  });
