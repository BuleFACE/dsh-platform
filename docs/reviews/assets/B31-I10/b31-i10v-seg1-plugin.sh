set -u
IMG=crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com/dsh-agent/engine-bridge-test:b30-fdbd8b0
rm -rf /tmp/i10v/home1 /tmp/i10v/recv/seg1*.out /tmp/i10v/recv/requests.log
mkdir -p /tmp/i10v/home1/profiles/sdk/plugins /tmp/i10v/recv
cp -a /tmp/i10v/profiles-src/sdk/. /tmp/i10v/home1/profiles/sdk/

cat > /tmp/i10v/home1/profiles/sdk/plugins/probe-mcp.mjs <<'PLUGIN'
import { Service } from 'file:///app/runtime/dsh/node_modules/@deepseek-ai/cordis/lib/index.js';

const TPL = 'file:///app/runtime/dsh/node_modules/@deepseek-ai/dsh-mcp-client/lib/types/templates.js';

export default class ProbeMcp {
  static inject = ['mcpManager', 'credentials'];
  constructor(ctx) { this.ctx = ctx; }
  async *[Service.init]() {
    const ctx = this.ctx;
    const timer = setTimeout(async () => {
      const mgr = ctx.get('mcpManager');
      const provider = ctx.get('credentials');
      const tpl = await import(TPL);
      console.error('[probe-mcp] list=' + JSON.stringify(mgr.list()));
      const credential = async (ref) => {
        const r = await provider.resolve(ref);
        return r === undefined ? undefined : r.value;
      };
      try {
        const resolved = await tpl.resolveTemplateString('Bearer ${credential:ECHO_TOKEN}', 'headers.Authorization', credential);
        console.error('[probe-mcp] resolve OK resolved=' + resolved);
      } catch (e) {
        console.error('[probe-mcp] resolve FAILED code=' + (e && e.code ? e.code : '<none>') + ' name=' + (e && e.name) + ' message=' + (e && e.message));
      }
      try {
        const result = await mgr.probe('echo');
        console.error('[probe-mcp] probe result=' + JSON.stringify(result));
      } catch (e) {
        console.error('[probe-mcp] probe THREW code=' + (e && e.code ? e.code : '<none>') + ' message=' + (e && e.message));
      }
    }, 2500);
    yield () => clearTimeout(timer);
  }
}
PLUGIN

cat > /tmp/i10v/home1/profiles/sdk/cordis.patch.yml <<'YAML'
- id: mcp-manager
  config:
    servers:
      echo:
        enabled: true
        transport: streamable-http
        url: http://127.0.0.1:8899/mcp
        headers:
          Authorization: 'Bearer ${credential:ECHO_TOKEN}'

- insert:
  - id: probe-mcp
    name: './plugins/probe-mcp.mjs'
YAML

chmod -R 777 /tmp/i10v/home1
echo "== home1 tree =="
find /tmp/i10v/home1 -type f | sort
echo "== boot seg1 (no .credentials.yaml) =="
docker run --rm \
  -v /tmp/i10v/home1:/h \
  -v dsh-b30_runtime-bundle:/app/runtime/dsh:ro \
  -v /tmp/i10v/recv:/recv \
  -e DSH_HOME=/h \
  --entrypoint sh $IMG -c '(sleep 12) | timeout 15 node /app/runtime/dsh/lib/bin.js --profile sdk > /recv/seg1.out 2>&1; echo EXIT=$?; echo "=== full output ==="; cat /recv/seg1.out'
