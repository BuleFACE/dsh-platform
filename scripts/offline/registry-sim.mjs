/**
 * 离线内部源仿真（verdaccio 协议仿真，零依赖）。
 *
 * 用途：本地复现「内网 verdaccio 镜像源」行为，供 pnpm/npm 离线安装演练。
 * 真实内网部署用 verdaccio 5.x，本仿真仅实现 pnpm install 所需的最小读路径：
 *   - GET /<encoded-package-name>  包元数据 packument
 *   - GET /tarballs/<file>         tarball 字节
 *
 * 启动：node scripts/offline/registry-sim.mjs
 * 端口：REGISTRY_SIM_PORT（默认 4873，与 verdaccio 默认端口一致）
 *
 * 注意：本服务不联网；只服务 vendor/ 内置离线包。生产内网包清单由 verdaccio 存储目录对齐。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const PORT = Number(process.env.REGISTRY_SIM_PORT ?? 4873);
const HOST = process.env.REGISTRY_SIM_HOST ?? '127.0.0.1';

/** 离线包清单：包名 → vendor tgz。内网 verdaccio 上架清单与此对齐。 */
const PACKAGES = [
  {
    name: '@oleg_tarasov/sheetjs-ce',
    version: '0.20.3',
    file: path.join(repoRoot, 'vendor', 'sheetjs-ce-0.20.3.tgz'),
  },
];

function digest(buf, algo) {
  return createHash(algo).update(buf).digest(algo === 'sha512' ? 'base64' : 'hex');
}

const metadata = new Map();
for (const pkg of PACKAGES) {
  const buf = fs.readFileSync(pkg.file);
  metadata.set(pkg.name, {
    name: pkg.name,
    'dist-tags': { latest: pkg.version },
    versions: {
      [pkg.version]: {
        name: pkg.name,
        version: pkg.version,
        license: 'Apache-2.0',
        dist: {
          tarball: `http://${HOST}:${PORT}/tarballs/${path.basename(pkg.file)}`,
          integrity: `sha512-${digest(buf, 'sha512')}`,
          shasum: digest(buf, 'sha1'),
        },
      },
    },
    time: { [pkg.version]: new Date().toISOString() },
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);

  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, packages: PACKAGES.map((p) => p.name) }));
    return;
  }

  if (url.pathname.startsWith('/tarballs/')) {
    const file = path.basename(url.pathname);
    const pkg = PACKAGES.find((p) => path.basename(p.file) === file);
    if (!pkg) {
      res.writeHead(404);
      res.end('tarball not found');
      return;
    }
    const buf = fs.readFileSync(pkg.file);
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(buf.length),
    });
    res.end(buf);
    return;
  }

  const requestedName = decodeURIComponent(url.pathname.slice(1));
  const packument = metadata.get(requestedName);
  if (packument) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(packument));
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'package not found' }));
});

server.listen(PORT, HOST, () => {
  console.log(`REGISTRY_SIM_READY ${JSON.stringify({ host: HOST, port: PORT, packages: [...metadata.keys()] })}`);
});

function shutdown() {
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
