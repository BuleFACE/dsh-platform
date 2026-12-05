/**
 * B30-I20 · MCP 演示端点（Streamable HTTP，node 内置模块零三方依赖）。
 *
 * ⚠⚠ **演示占位，不是 MCP 本体** ⚠⚠
 *   - 本服务只为 B30 演示 / e2e 06 步提供一个「能连上、能列出工具、能调通」的真端点，
 *     证明预设 patch 里 insert 的 dsh-mcp-client 行 → probe 这条链路通；
 *   - **不做鉴权、不做审计、不做工具授权 / 配额 / 会话管理**；生产 MCP 接入归后续批次，
 *     不得把本文件当成平台 MCP 服务端实现复用。
 *
 * 协议口径：MCP Streamable HTTP（stateless JSON-RPC 2.0 over POST），端点路径 `/mcp`。
 * 探针 `scripts/b30/e2e/mcp-probe.mjs` 跑 `initialize` 握手 → `tools/list`；本服务同时
 * 实现 `tools/call`，供单测与手工演示真实调通两个工具。
 *
 * 两个演示工具（刻意选无外部依赖、可立刻演示的纯计算）：
 *   - `echo`：回显入参文本，返回结构化结果 `{ text, echo, length }`；
 *   - `add`：两数相加，返回结构化结果 `{ a, b, sum }`。
 *
 * 网络口径：默认绑 `127.0.0.1`（本机手工探测）；compose 形态下经环境变量改绑容器内
 * `0.0.0.0`，只在 `dsh-net` 内部可达，宿主侧只回环映射（见 docker-compose.yml 注释），
 * 不对外网 / 局域网公网监听。
 *
 * 运行：
 *   node server.mjs                      # 127.0.0.1:8300/mcp
 *   DEMO_MCP_HOST=0.0.0.0 DEMO_MCP_PORT=9000 node server.mjs
 */

import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** 服务元信息（initialize 握手回包的 serverInfo）。 */
const SERVER_INFO = { name: 'dsh-mcp-demo', version: '0.1.0' };
/** 协议版本与探针 `mcp-probe.mjs` 握手口径对齐。 */
const PROTOCOL_VERSION = '2024-11-05';
/** 请求体上限：演示端点不接大报文，超限直接拒（防静默吞内存）。 */
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * 工具表：name / description / inputSchema / handler。
 * handler 收 arguments 对象，返回结构化结果；抛 `ToolCallError` 记为工具侧错误结果。
 */
const TOOLS = [
  {
    name: 'echo',
    description: '演示工具：原样回显传入文本，并附文本长度。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要回显的文本' },
      },
      required: ['text'],
    },
    handler(args) {
      const text = typeof args.text === 'string' ? args.text : '';
      return { text, echo: text, length: text.length };
    },
  },
  {
    name: 'add',
    description: '演示工具：两个数字相加，返回和。',
    inputSchema: {
      type: 'object',
      properties: {
        a: { type: 'number', description: '加数 a' },
        b: { type: 'number', description: '加数 b' },
      },
      required: ['a', 'b'],
    },
    handler(args) {
      const a = Number(args.a);
      const b = Number(args.b);
      if (!Number.isFinite(a) || !Number.isFinite(b)) {
        throw new ToolCallError('a / b 必须是有限数字');
      }
      return { a, b, sum: a + b };
    },
  },
];

/** 工具调用侧错误：回包 `isError: true`，不抛成传输层故障。 */
class ToolCallError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolCallError';
  }
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error };
}

/** 派发一条 JSON-RPC 请求，返回待回包对象；通知类（无 id）返回 null。 */
function dispatch(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return jsonRpcError(null, -32600, '请求体不是 JSON-RPC 对象');
  }
  const { id, method, params } = message;
  if (typeof method !== 'string' || method === '') {
    return jsonRpcError(id, -32600, '缺少 method');
  }

  // 通知（无 id）：MCP 约定不回 JSON-RPC 响应，HTTP 层回 202 空体。
  if (id === undefined || id === null) {
    return null;
  }

  switch (method) {
    case 'initialize':
      return jsonRpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    case 'tools/list':
      return jsonRpcResult(id, {
        tools: TOOLS.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      });
    case 'tools/call': {
      const name = params && typeof params.name === 'string' ? params.name : '';
      const tool = TOOLS.find((item) => item.name === name);
      if (!tool) {
        return jsonRpcError(id, -32602, `未知工具：${name || '(空)'}`, { available: TOOLS.map((t) => t.name) });
      }
      const args = (params && params.arguments && typeof params.arguments === 'object'
        ? params.arguments
        : {});
      try {
        const structuredContent = tool.handler(args);
        return jsonRpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
          structuredContent,
          isError: false,
        });
      } catch (error) {
        const detail = error instanceof ToolCallError ? error.message : String(error && error.message || error);
        return jsonRpcResult(id, {
          content: [{ type: 'text', text: `工具调用失败：${detail}` }],
          structuredContent: { error: detail },
          isError: true,
        });
      }
    }
    default:
      return jsonRpcError(id, -32601, `方法未实现：${method}`);
  }
}

/** 读请求体（带大小上限）；超限 / 非合法 JSON 抛错。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体超过 1MiB 上限'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw === '') return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * 创建演示 MCP 服务（不监听）；handler 可单测直连注入。
 * @returns {import('node:http').Server}
 */
export function createDemoServer() {
  return http.createServer(async (req, res) => {
    const pathname = (req.url || '').split('?')[0];

    if (req.method !== 'POST' || pathname !== '/mcp') {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'not-found' }));
      return;
    }

    let message;
    try {
      message = await readBody(req);
    } catch (error) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(jsonRpcError(null, -32700, String(error && error.message || error))));
      return;
    }

    const reply = dispatch(message);

    if (reply === null) {
      // 通知：202 Accepted，无响应体。
      res.writeHead(202, { 'content-type': 'application/json; charset=utf-8' });
      res.end();
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(reply));
  });
}

/**
 * 起服务并回传句柄；测试用 port=0 拿临时端口。
 * @param {{ host?: string, port?: number }} [options]
 */
export function startDemoServer(options = {}) {
  const host = options.host || process.env.DEMO_MCP_HOST || '127.0.0.1';
  const port = Number(options.port || process.env.DEMO_MCP_PORT || 8300);
  const server = createDemoServer();
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({
        server,
        host: address.address,
        port: address.port,
        url: `http://${address.address}:${address.port}/mcp`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

// 直接 `node server.mjs` 运行时才监听；被 import 时不起服务（便于单测）。
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startDemoServer()
    .then(({ url, host, port }) => {
      // 演示占位服务：日志只打监听地址，不打印任何凭据 / 业务报文。
      console.log(`[mcp-demo] 演示占位 MCP 端点（不是本体）：${url}  bind=${host}:${port}`);
    })
    .catch((error) => {
      console.error(`[mcp-demo] 启动失败：${String(error && error.message || error)}`);
      process.exit(1);
    });
}
