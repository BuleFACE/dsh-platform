/**
 * 审计表迁移脚本（幂等）：node dist/audit/migrate.js
 * 连接串走配置 audit.pg.url / 环境变量 DSH__AUDIT__PG__URL，不写死。
 */
import { createConfig } from '../config/config.module.js';
import { createPgPool } from './pg-pool.js';
import { AUDIT_EVENTS_DDL, partitionDdl } from './migrations/schema.js';

async function main(): Promise<void> {
  const cfg = createConfig();
  if (!cfg.audit.pg.enabled) {
    console.log('audit.pg.enabled=false，跳过审计表迁移');
    return;
  }
  const pool = createPgPool(cfg.audit.pg.url, cfg.audit.pg.poolMax);
  try {
    await pool.query(AUDIT_EVENTS_DDL);
    // 预建上月 + 当月 + 未来两月分区，避免全部落 default 导致保留清理失效。
    const base = new Date();
    for (const offset of [-1, 0, 1, 2]) {
      const month = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + offset, 1));
      await pool.query(partitionDdl(month));
    }
    console.log('audit_events 迁移完成（ts 月分区 + default + ts/actor/action 索引，幂等）');
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  console.error('审计表迁移失败：', error);
  process.exit(1);
});
