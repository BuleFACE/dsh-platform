import path from 'node:path';
import { loadConfig, resolveConfigDir, resolveEnvName } from './config/loader.js';
import { createK8sClient } from './k8s/factory.js';
import { StateStore } from './store/state-store.js';
import { AuditLog } from './audit/audit-log.js';
import { PoolService } from './pool/pool-service.js';
import { createServer } from './http/server.js';

async function bootstrap(): Promise<void> {
  // 未捕获异常/未处理 Promise 拒绝必须打到 stderr，避免容器日志为空、只看到被探针杀掉。
  process.on('uncaughtException', (err) => {
    console.error('[fatal] uncaughtException:', err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[fatal] unhandledRejection:', reason);
  });

  const config = loadConfig({
    configDir: resolveConfigDir(),
    env: resolveEnvName(),
    envVars: process.env,
  });

  const k8s = createK8sClient(config.k8s);
  const store = new StateStore(config.k8s.statePath);
  store.load();
  const auditPath = path.join(path.dirname(config.k8s.statePath), 'audit.log');
  const audit = new AuditLog(auditPath);
  const pool = new PoolService({ config, k8s, store, audit });

  // 关键顺序：先把 HTTP 监听起来，再做首次对账。
  // 若把 reconcile（多次串行 k8s API 调用）放在 listen 之前 await，启动期端口未监听，
  // liveness/readiness 会 connection refused，连续失败后被 kubelet 杀掉（exit 137）。
  const server = createServer({ config, pool, audit });
  await new Promise<void>((resolve) => server.listen(config.server.port, config.server.host, resolve));
  console.log(
    `scheduler listening ${config.server.host}:${config.server.port} env=${config.app.env} ` +
      `pool=${config.warmPool.min}/${config.warmPool.max}/${config.warmPool.size}`,
  );

  // 首次对账异步执行，失败不致命（集群/API 抖动），由 reconcile 定时器周期重试。
  void pool.reconcile().catch((err) => console.error('initial reconcile failed, will retry on timer:', err));

  const reconcileTimer = setInterval(() => {
    void pool.reconcile().catch((err) => console.error('reconcile failed', err));
  }, config.k8s.reconcileIntervalSeconds * 1000);
  const probeTimer = setInterval(() => {
    void pool.probeAll().catch((err) => console.error('probe failed', err));
  }, config.k8s.probeIntervalSeconds * 1000);
  const reapTimer = setInterval(() => pool.reapIdle(), 30_000);

  const shutdown = (): void => {
    clearInterval(reconcileTimer);
    clearInterval(probeTimer);
    clearInterval(reapTimer);
    store.persist();
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

bootstrap().catch((err) => {
  console.error('bootstrap failed:', err);
  process.exit(1);
});
