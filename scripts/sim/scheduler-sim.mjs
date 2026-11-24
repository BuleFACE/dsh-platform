/**
 * 调度器本地仿真：真实 scheduler HTTP + MockK8s（不起 Kubernetes）。
 * 用途：`pnpm sim` 全链里给 platform-core 一个可 allocate 的 scheduler。
 */
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const root = join(process.cwd());
const simTmp = join(root, '.tmp/sim/tmp');
mkdirSync(simTmp, { recursive: true });
process.env.TEMP = simTmp;
process.env.TMP = simTmp;
const { makeConfig, MockK8s, seedPool } = require(join(root, 'packages/scheduler/dist/test-helpers.js'));
const { PoolService } = require(join(root, 'packages/scheduler/dist/pool/pool-service.js'));
const { StateStore } = require(join(root, 'packages/scheduler/dist/store/state-store.js'));
const { AuditLog } = require(join(root, 'packages/scheduler/dist/audit/audit-log.js'));
const { RestoreLatch } = require(join(root, 'packages/scheduler/dist/archive/restore-latch.js'));
const { createServer } = require(join(root, 'packages/scheduler/dist/http/server.js'));

const port = Number(process.env.SIM_SCHEDULER_PORT ?? 8201);
const statePath = join(root, '.tmp/sim/scheduler/state.json');
mkdirSync(dirname(statePath), { recursive: true });
const config = makeConfig({
  server: { host: '127.0.0.1', port },
  token: process.env.SIM_SCHEDULER_TOKEN ?? 'sim-scheduler-token',
  warmPool: { min: 2, max: 8, size: 2 },
});
config.k8s.statePath = statePath;

const store = new StateStore(statePath);
store.load();
const audit = new AuditLog(join(dirname(statePath), 'audit.log'));
const latch = new RestoreLatch({ persistence: store, onPersist: () => store.persist() });
const mock = new MockK8s();
const pool = new PoolService({ config, k8s: mock, store, audit, latch });

const pods = Array.from({ length: 8 }, (_, index) => ({
  name: `warmpool-${index}`,
  nodeName: 'sim-node',
  podIP: `10.42.0.${10 + index}`,
  ready: true,
  phase: 'Running',
  labels: { app: 'warmpool' },
  annotations: { 'dsh/revision': 'phase1-v1' },
  deletionTimestamp: null,
}));
await seedPool(pool, mock, pods);

const server = createServer({ config, pool, audit });
await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
console.log(`SCHEDULER_SIM_READY ${JSON.stringify({ port, instances: store.listInstances().length })}`);

const shutdown = () => server.close(() => process.exit(0));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
