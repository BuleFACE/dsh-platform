/**
 * B30-I20 · `server.mjs` 纯逻辑 + 本机起服单测（node:test，零三方依赖）。
 *
 * 覆盖口径：
 *   - `initialize` 握手回包合法（serverInfo / protocolVersion）；
 *   - `tools/list` 恰好列出两个演示工具，名字与 inputSchema 齐全；
 *   - 两个工具各自能调通、返回结构化结果（echo 回显 / add 求和）；
 *   - 非法入参 / 未知工具走工具错误或 JSON-RPC 错误通道，不崩进程；
 *   - 通知（无 id）回 202；未知路径 404。
 *
 * 运行：`node --test deploy/compose/mcp-demo/server.test.mjs`
 *
 * 注意：被测服务是**演示占位，不是 MCP 本体**；本文件只验证演示链路，不代表生产 MCP 契约。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { startDemoServer } from './server.mjs';

async function post(url, message) {
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(message),
  });
  const text = await resp.text();
  let body = null;
  if (text !== '') {
    try { body = JSON.parse(text); } catch { body = null; }
  }
  return { status: resp.status, body, text };
}

test('initialize：握手回包带 serverInfo 与协议版本', async () => {
  const { url, close } = await startDemoServer({ port: 0 });
  try {
    const { status, body } = await post(url, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    });
    assert.equal(status, 200);
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.id, 1);
    assert.equal(body.result.serverInfo.name, 'dsh-mcp-demo');
    assert.equal(body.result.protocolVersion, '2024-11-05');
  } finally {
    await close();
  }
});

test('tools/list：恰好列出 echo 与 add 两个工具，inputSchema 齐全', async () => {
  const { url, close } = await startDemoServer({ port: 0 });
  try {
    const { body } = await post(url, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.ok(body.result && Array.isArray(body.result.tools));
    const tools = body.result.tools;
    assert.equal(tools.length, 2);
    assert.deepEqual(tools.map((t) => t.name).sort(), ['add', 'echo']);
    for (const tool of tools) {
      assert.equal(typeof tool.description, 'string');
      assert.equal(tool.inputSchema.type, 'object');
      assert.ok(Array.isArray(tool.inputSchema.required));
    }
  } finally {
    await close();
  }
});

test('tools/call echo：回显入参并返回结构化结果', async () => {
  const { url, close } = await startDemoServer({ port: 0 });
  try {
    const { body } = await post(url, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'echo', arguments: { text: 'hello-dsh' } },
    });
    assert.equal(body.result.isError, false);
    assert.deepEqual(body.result.structuredContent, { text: 'hello-dsh', echo: 'hello-dsh', length: 9 });
    const textPayload = JSON.parse(body.result.content[0].text);
    assert.equal(textPayload.echo, 'hello-dsh');
  } finally {
    await close();
  }
});

test('tools/call add：两数相加返回结构化求和结果', async () => {
  const { url, close } = await startDemoServer({ port: 0 });
  try {
    const { body } = await post(url, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'add', arguments: { a: 2, b: 3 } },
    });
    assert.equal(body.result.isError, false);
    assert.deepEqual(body.result.structuredContent, { a: 2, b: 3, sum: 5 });
  } finally {
    await close();
  }
});

test('tools/call add：非数字入参走工具错误结果，不崩进程', async () => {
  const { url, close } = await startDemoServer({ port: 0 });
  try {
    const { body } = await post(url, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'add', arguments: { a: 'x', b: 3 } },
    });
    assert.equal(body.result.isError, true);
    assert.match(body.result.structuredContent.error, /有限数字/);
  } finally {
    await close();
  }
});

test('tools/call 未知工具：回 JSON-RPC 方法/参数错误', async () => {
  const { url, close } = await startDemoServer({ port: 0 });
  try {
    const { body } = await post(url, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'no-such-tool', arguments: {} },
    });
    assert.ok(body.error);
    assert.equal(body.error.code, -32602);
  } finally {
    await close();
  }
});

test('通知（notifications/initialized）：回 202，无 JSON-RPC 响应体', async () => {
  const { url, close } = await startDemoServer({ port: 0 });
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(resp.status, 202);
    assert.equal(await resp.text(), '');
  } finally {
    await close();
  }
});

test('未知路径：404', async () => {
  const { server, close } = await startDemoServer({ port: 0 });
  try {
    const address = server.address();
    const resp = await fetch(`http://${address.address}:${address.port}/other`);
    assert.equal(resp.status, 404);
  } finally {
    await close();
  }
});
