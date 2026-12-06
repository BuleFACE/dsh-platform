set -u
IMG=crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com/dsh-agent/engine-bridge-test:b30-fdbd8b0
rm -rf /tmp/i10v/home3 /tmp/i10v/recv/seg3*.out
mkdir -p /tmp/i10v/home3/profiles/sdk/plugins /tmp/i10v/recv
cp -a /tmp/i10v/profiles-src/sdk/. /tmp/i10v/home3/profiles/sdk/

cat > /tmp/i10v/home3/profiles/sdk/plugins/probe-mcp.mjs <<'PLUGIN'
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
    }, 2500);
    yield () => clearTimeout(timer);
  }
}
PLUGIN

cat > /tmp/i10v/home3/profiles/sdk/cordis.patch.yml <<'YAML'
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

chmod 777 /tmp/i10v/home3 /tmp/i10v/home3/profiles /tmp/i10v/home3/profiles/sdk /tmp/i10v/home3/profiles/sdk/plugins

echo "== materialize then widen to 0644 =="
docker run --rm \
  -v /tmp/i10v/home3:/h \
  -v dsh-b30_runtime-bundle:/app/runtime/dsh:ro \
  -e DSH_ECHO_CREDENTIAL=s3cr3t-echo-123 \
  -e NODE_PATH=/app/runtime/dsh/node_modules \
  --entrypoint sh $IMG -c 'node -e "import(\"/app/dist/credentials-materialize.js\").then(m=>console.log(JSON.stringify(m.materializeEchoCredential({presetHome:\"/h\"}))))"'
chmod 644 /tmp/i10v/home3/.credentials.yaml
stat -c '%a %n' /tmp/i10v/home3/.credentials.yaml
cat /tmp/i10v/home3/.credentials.yaml

echo "== boot seg3 (0644) =="
docker run --rm \
  -v /tmp/i10v/home3:/h \
  -v dsh-b30_runtime-bundle:/app/runtime/dsh:ro \
  -v /tmp/i10v/recv:/recv \
  -e DSH_HOME=/h \
  --entrypoint sh $IMG -c '(sleep 8) | timeout 12 node /app/runtime/dsh/lib/bin.js --profile sdk > /recv/seg3.out 2>&1; echo EXIT=$?; echo "=== full output ==="; cat /recv/seg3.out'
