set -u
IMG=crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com/dsh-agent/engine-bridge-test:b30-fdbd8b0

cat > /tmp/i10v/fake-mcp.mjs <<'FAKE'
import http from 'node:http';
import { appendFileSync } from 'node:fs';
const LOG = '/recv/requests.log';
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const auth = req.headers['authorization'] ?? '(none)';
    appendFileSync(LOG, `${new Date().toISOString()} ${req.method} ${req.url} Authorization=${auth}\n`);
    appendFileSync(LOG, `body=${body}\n`);
    let rpc = null;
    try { rpc = JSON.parse(body); } catch {}
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('MCP-Protocol-Version', '2025-03-26');
    if (rpc && rpc.method === 'initialize') {
      res.writeHead(200);
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake-mcp', version: '0.0.1' } } }));
    } else if (rpc && rpc.method === 'tools/list') {
      res.writeHead(200);
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [] } }));
    } else if (rpc && rpc.method === 'notifications/initialized') {
      res.writeHead(202); res.end();
    } else {
      res.writeHead(200);
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc?.id ?? null, result: { tools: [] } }));
    }
  });
});
server.listen(8899, '127.0.0.1', () => console.error('[fake-mcp] listening 127.0.0.1:8899'));
FAKE

echo "== boot seg2 (credential materialized, fake MCP endpoint) =="
docker run --rm \
  -v /tmp/i10v/home2:/h \
  -v dsh-b30_runtime-bundle:/app/runtime/dsh:ro \
  -v /tmp/i10v/recv:/recv \
  -v /tmp/i10v/fake-mcp.mjs:/fake-mcp.mjs:ro \
  -e DSH_HOME=/h \
  --entrypoint sh $IMG -c 'node /fake-mcp.mjs & FPID=$!; sleep 0.6; (sleep 12) | timeout 15 node /app/runtime/dsh/lib/bin.js --profile sdk > /recv/seg2.out 2>&1; RC=$?; kill $FPID 2>/dev/null; echo EXIT=$RC; echo "=== boot output ==="; cat /recv/seg2.out; echo "=== endpoint capture ==="; cat /recv/requests.log 2>&1'
