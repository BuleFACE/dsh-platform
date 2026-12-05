#!/usr/bin/env node
/**
 * B30-I15 · MCP 服务探针（独立可单跑，node 内置模块零依赖）。
 *
 * 背景（草案 §8 风险 10）：`mcp-manager` 的 `failOnStartupError` 默认 false——MCP 服务
 * 地址写错 / 连不上时进程照常启动，只是“零工具”，表现为 agent 说它不会，而不是报错。
 * 本探针是唯一照妖镜：直连目标 MCP 服务，跑完 `initialize` 握手再 `tools/list`，
 * 打印服务名 / transport / 连接态 / 工具总数 / 全部工具名，并按三态分别给退出码。
 *
 * 三态判据（e2e 主脚本只认退出码，字样同时打印在 stdout）：
 *   ① CONNECT_FAIL  连不上 / 启动失败 / 初始化握手非 2xx / 超时 …… 退出码 1
 *   ② ZERO_TOOLS    连上了、`tools/list` 正常返回，但工具数为 0 …… 退出码 2
 *   ③ OK            连上且工具数 > 0 …… 退出码 0
 *   （CONFIG_ERROR  参数 / 配置自相矛盾，退出码 3——探针自身用法错误，不算远端问题）
 *
 * 用法（stdio transport）：
 *   node mcp-probe.mjs --service kb-mcp --transport stdio --command npx --arg some-mcp-server
 *
 * 用法（http transport，Streamable HTTP）：
 *   node mcp-probe.mjs --service kb-mcp --transport http --url http://127.0.0.1:8300/mcp
 *
 * 环境变量兜底（命令行参数优先）：
 *   DSH_MCP_NAME / DSH_MCP_TRANSPORT / DSH_MCP_URL / DSH_MCP_COMMAND /
 *   DSH_MCP_ARGS（逗号分隔）/ DSH_MCP_HEADER（竖线分隔 Key=Value）/ DSH_MCP_TIMEOUT
 */

import { spawn } from 'node:child_process';

const PROBE_CLIENT_INFO = {
  name: 'dsh-b30-e2e-probe',
  version: '1.0.0',
};

const EXIT = { OK: 0, ZERO_TOOLS: 2, CONNECT_FAIL: 1, CONFIG_ERROR: 3 };

function parseArgv(argv) {
  const opts = { arg: [], header: [] };
  const valueFlags = new Set(['service', 'transport', 'url', 'command', 'arg', 'header', 'timeout']);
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
    if (value !== undefined) {
      if (key === 'arg' || key === 'header') opts[key].push(value);
      else opts[key] = value;
    } else if (valueFlags.has(key)) {
      const next = argv[i + 1];
      if (next !== undefined) {
        if (key === 'arg' || key === 'header') opts[key].push(next);
        else opts[key] = next;
        i += 1;
      } else {
        opts[key] = true;
      }
    } else {
      opts[key] = true;
    }
  }
  return opts;
}

function readConfig(opts, env) {
  const transport = String(opts.transport || env.DSH_MCP_TRANSPORT || 'http').toLowerCase();
  const headers = opts.header.length > 0
    ? opts.header
    : String(env.DSH_MCP_HEADER || '').split('|').map((s) => s.trim()).filter(Boolean);
  return {
    service: String(opts.service || env.DSH_MCP_NAME || 'mcp-probe-target'),
    transport,
    url: String(opts.url || env.DSH_MCP_URL || ''),
    command: String(opts.command || env.DSH_MCP_COMMAND || ''),
    args: opts.arg.length > 0
      ? opts.arg
      : String(env.DSH_MCP_ARGS || '').split(',').map((s) => s.trim()).filter(Boolean),
    headers,
    timeoutMs: Number(opts.timeout || env.DSH_MCP_TIMEOUT || 10000),
  };
}

function validateConfig(cfg) {
  if (cfg.transport !== 'stdio' && cfg.transport !== 'http') {
    return `未知 transport \`${cfg.transport}\`（只支持 stdio / http）`;
  }
  if (cfg.transport === 'http' && cfg.url === '') {
    return 'http transport 必须给 --url（或 $DSH_MCP_URL）';
  }
  if (cfg.transport === 'stdio' && cfg.command === '') {
    return 'stdio transport 必须给 --command（或 $DSH_MCP_COMMAND）';
  }
  if (!Number.isFinite(cfg.timeoutMs) || cfg.timeoutMs <= 0) {
    return `timeout 非法：${cfg.timeoutMs}`;
  }
  return null;
}

function baseHeaders() {
  return {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
}

function jsonRpc(id, method, params) {
  return { jsonrpc: '2.0', id, method, params };
}

/** 从 MCP Streamable HTTP 响应体里解出 JSON-RPC 消息：兼容 SSE（`event:`/`data:`）与裸 JSON。 */
function parseResponseBody(text) {
  const body = String(text || '').trim();
  if (body === '') return null;
  const dataLines = body.split(/\r?\n/).filter((line) => line.startsWith('data:'));
  if (dataLines.length > 0) {
    const joined = dataLines.map((line) => line.slice(5).trim()).join('\n');
    try {
      return JSON.parse(joined);
    } catch {
      return null;
    }
  }
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function classifyTools(message) {
  if (!message || typeof message !== 'object') {
    return { kind: 'connect-fail', error: '响应不是 JSON-RPC 对象' };
  }
  if (message.error) {
    return { kind: 'connect-fail', error: `RPC 错误：${JSON.stringify(message.error)}` };
  }
  const tools = message.result && Array.isArray(message.result.tools) ? message.result.tools : [];
  const names = tools.map((tool) => String(tool && tool.name ? tool.name : '')).filter(Boolean);
  if (names.length === 0) return { kind: 'zero-tools', tools: [] };
  return { kind: 'ok', tools: names };
}

// ───────────────────────────── stdio transport ─────────────────────────────

function probeStdio(cfg) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cfg.command, cfg.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: process.env,
        windowsHide: true,
      });
    } catch (error) {
      resolve({ kind: 'connect-fail', error: `拉起子进程失败：${String(error && error.message || error)}` });
      return;
    }

    const waiters = [];
    let buffer = '';
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* 进程已退出 */ }
      resolve(outcome);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line === '') continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        const waiterIndex = waiters.findIndex((w) => w.id === message.id);
        if (waiterIndex >= 0) {
          const waiter = waiters[waiterIndex];
          waiters.splice(waiterIndex, 1);
          waiter.resolve(message);
        }
      }
    });
    child.stderr.on('data', () => { /* stderr 归引擎日志，探针不解释 */ });
    child.on('error', (error) => finish({ kind: 'connect-fail', error: `子进程错误：${String(error && error.message || error)}` }));
    child.on('exit', (code) => finish({ kind: 'connect-fail', error: `子进程提前退出 code=${code}` }));

    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const waitFor = (id) => new Promise((resolveMsg) => waiters.push({ id, resolve: resolveMsg }));

    send(jsonRpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: PROBE_CLIENT_INFO,
    }));

    waitFor(1).then(() => {
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send(jsonRpc(2, 'tools/list', {}));
      return waitFor(2);
    }).then((message) => finish(classifyTools(message)))
      .catch((error) => finish({ kind: 'connect-fail', error: `stdio 协议异常：${String(error)}` }));
  });
}

// ───────────────────────────── http transport ─────────────────────────────

async function probeHttp(cfg) {
  const initResp = await fetch(cfg.url, {
    method: 'POST',
    headers: baseHeaders(),
    body: JSON.stringify(jsonRpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: PROBE_CLIENT_INFO,
    })),
  }).catch((error) => ({ __networkError: error }));

  if (initResp.__networkError) {
    return { kind: 'connect-fail', error: `连接失败：${String(initResp.__networkError && initResp.__networkError.message || initResp.__networkError)}` };
  }
  if (!initResp.ok) {
    return { kind: 'connect-fail', error: `initialize 响应 HTTP ${initResp.status}` };
  }
  const initText = await initResp.text();
  parseResponseBody(initText); // 握手响应只做可读性校验，不挑字段

  const listResp = await fetch(cfg.url, {
    method: 'POST',
    headers: baseHeaders(),
    body: JSON.stringify(jsonRpc(2, 'tools/list', {})),
  }).catch((error) => ({ __networkError: error }));

  if (listResp.__networkError) {
    return { kind: 'connect-fail', error: `tools/list 连接失败：${String(listResp.__networkError && listResp.__networkError.message || listResp.__networkError)}` };
  }
  if (!listResp.ok) {
    return { kind: 'connect-fail', error: `tools/list 响应 HTTP ${listResp.status}` };
  }
  const listText = await listResp.text();
  return classifyTools(parseResponseBody(listText));
}

// ───────────────────────────── 入口 ─────────────────────────────

function printUsage() {
  console.log('Usage: node mcp-probe.mjs [options]');
  console.log('  --service <名>        服务名（默认 $DSH_MCP_NAME）');
  console.log('  --transport <t>      stdio | http（默认 http）');
  console.log('  --url <地址>         http transport 的 MCP 端点 URL');
  console.log('  --command <命令>     stdio transport 的可执行命令');
  console.log('  --arg <a>            stdio 参数，可重复');
  console.log('  --header <K=V>       http 头，可重复');
  console.log('  --timeout <ms>       超时毫秒（默认 10000）');
}

async function main() {
  const opts = parseArgv(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    process.exit(EXIT.OK);
  }

  const cfg = readConfig(opts, process.env);
  const configError = validateConfig(cfg);
  if (configError) {
    console.error(`[mcp-probe] CONFIG_ERROR: ${configError}`);
    process.exit(EXIT.CONFIG_ERROR);
  }

  console.log(`[mcp-probe] service=${cfg.service} transport=${cfg.transport}`);

  let outcome;
  try {
    outcome = await Promise.race([
      cfg.transport === 'stdio' ? probeStdio(cfg) : probeHttp(cfg),
      new Promise((resolve) => {
        setTimeout(() => resolve({ kind: 'connect-fail', error: `超时 ${cfg.timeoutMs}ms` }), cfg.timeoutMs);
      }),
    ]);
  } catch (error) {
    outcome = { kind: 'connect-fail', error: `探针未捕获异常：${String(error && error.message || error)}` };
  }

  if (outcome.kind === 'ok') {
    console.log(`[mcp-probe] state=connected`);
    console.log(`[mcp-probe] toolCount=${outcome.tools.length}`);
    console.log(`[mcp-probe] tools=${outcome.tools.join(', ')}`);
    console.log('[mcp-probe] RESULT=OK');
    process.exit(EXIT.OK);
  }
  if (outcome.kind === 'zero-tools') {
    console.log('[mcp-probe] state=connected');
    console.log('[mcp-probe] toolCount=0');
    console.log('[mcp-probe] tools=(none)');
    console.log('[mcp-probe] RESULT=ZERO_TOOLS');
    process.exit(EXIT.ZERO_TOOLS);
  }
  console.log('[mcp-probe] state=connect-fail');
  console.log(`[mcp-probe] detail=${outcome.error}`);
  console.log('[mcp-probe] RESULT=CONNECT_FAIL');
  process.exit(EXIT.CONNECT_FAIL);
}

main().catch((error) => {
  console.error(`[mcp-probe] 未捕获异常：${String(error && error.message || error)}`);
  process.exit(EXIT.CONNECT_FAIL);
});
