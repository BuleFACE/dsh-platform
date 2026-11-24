/**
 * MCPHub 本地仿真：只覆盖全链需要的健康检查与工具目录。
 * 真实 MCPHub 对接属 B 类；平台到内网通过配置指向真实网关。
 */
import { createServer } from 'node:http';

const PORT = Number(process.env.SIM_MCPHUB_PORT ?? 4320);
const TOKEN = process.env.SIM_MCPHUB_TOKEN ?? 'sim-mcp-token';
const stats = { tools: 0, verify: 0 };

function send(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

const tools = [
  { name: 'search', description: '搜索知识库', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
  { name: 'read', description: '读取文档', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
  { name: 'upload', description: '上传文档（越权用例）', inputSchema: { type: 'object' } },
];

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`);
  if (url.pathname === '/healthz') {
    send(res, 200, { ok: true, service: 'mcphub-sim' });
    return;
  }
  if (url.pathname === '/stats') {
    send(res, 200, stats);
    return;
  }
  if (url.pathname === '/v1/tools') {
    stats.tools += 1;
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      send(res, 401, { error: { code: 'UNAUTHORIZED', message: 'token 缺失或错误' } });
      return;
    }
    send(res, 200, { tools });
    return;
  }
  if (url.pathname === '/v1/token/verify') {
    stats.verify += 1;
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      send(res, 401, { error: { code: 'UNAUTHORIZED', message: 'token 缺失或错误' } });
      return;
    }
    send(res, 200, { valid: true, tools: ['search', 'read'] });
    return;
  }
  send(res, 404, { error: { code: 'NOT_FOUND', message: '未知仿真路由' } });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`MCPHUB_SIM_READY ${JSON.stringify({ port: PORT })}`);
});

const shutdown = () => server.close(() => process.exit(0));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
