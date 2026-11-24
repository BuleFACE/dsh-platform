/**
 * 审计保留清理（运维/定时任务 CLI 入口）：
 * 容器内 `node packages/platform-core/dist/audit/prune.js`（本地构建产物在 `dist/audit/prune.js`）。
 * 保留天数来自配置 audit.pg.retentionDays，可用 DSH__AUDIT__PG__RETENTIONDAYS 覆盖；0=不清理（no-op）。
 */
import { createConfig } from '../config/config.module.js';
import { AuditService } from './audit.service.js';
import { createPgPool } from './pg-pool.js';

async function main(): Promise<void> {
  const cfg = createConfig();
  if (!cfg.audit.pg.enabled) {
    console.log('audit.pg.enabled=false，跳过审计保留清理');
    return;
  }
  if (cfg.audit.pg.retentionDays <= 0) {
    console.log('audit.pg.retentionDays=0，跳过审计保留清理');
    return;
  }
  const pool = createPgPool(cfg.audit.pg.url, cfg.audit.pg.poolMax);
  try {
    const service = new AuditService(pool, cfg);
    const deleted = await service.prune();
    console.log(`audit_events 清理完成：${deleted} 行（保留 ${cfg.audit.pg.retentionDays} 天）`);
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  console.error('审计保留清理失败：', error);
  process.exit(1);
});
