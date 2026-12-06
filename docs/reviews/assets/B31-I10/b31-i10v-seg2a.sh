set -u
IMG=crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com/dsh-agent/engine-bridge-test:b30-fdbd8b0
rm -rf /tmp/i10v/home2 /tmp/i10v/recv/seg2*.out /tmp/i10v/recv/requests.log
mkdir -p /tmp/i10v/home2/profiles/sdk/plugins /tmp/i10v/recv
cp -a /tmp/i10v/profiles-src/sdk/. /tmp/i10v/home2/profiles/sdk/

cat > /tmp/i10v/home2/profiles/sdk/plugins/probe-mcp.mjs <<'PLUGIN'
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

cat > /tmp/i10v/home2/profiles/sdk/cordis.patch.yml <<'YAML'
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

chmod -R 777 /tmp/i10v/home2

echo "== materialize (DSH_ECHO_CREDENTIAL=s3cr3t-echo-123) =="
docker run --rm \
  -v /tmp/i10v/home2:/h \
  -v dsh-b30_runtime-bundle:/app/runtime/dsh:ro \
  -e DSH_ECHO_CREDENTIAL=s3cr3t-echo-123 \
  -e NODE_PATH=/app/runtime/dsh/node_modules \
  --entrypoint sh $IMG -c 'node -e "import(\"/app/dist/credentials-materialize.js\").then(m=>console.log(JSON.stringify(m.materializeEchoCredential({presetHome:\"/h\"}))))"'

echo "== file stat =="
stat -c '%a %U:%G %n' /tmp/i10v/home2/.credentials.yaml
echo "== file content =="
cat /tmp/i10v/home2/.credentials.yaml
echo "== hex =="
od -An -tx1 /tmp/i10v/home2/.credentials.yaml
