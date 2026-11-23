/**
 * 审计表迁移脚本（幂等）：node dist/audit/migrate.js
 * 连接串走配置 audit.pg.url / 环境变量 DSH__AUDIT__PG__URL，不写死。
 */
import { createConfig } from '../config/config.module.js';
import { createPgPool } from './pg-pool.js';
import { AUDIT_EVENTS_DDL } from './migrations/schema.js';

async function main(): Promise<void> {
  const cfg = createConfig();
  if (!cfg.audit.pg.enabled) {
    console.log('audit.pg.enabled=false，跳过审计表迁移');
    return;
  }
  const pool = createPgPool(cfg.audit.pg.url, cfg.audit.pg.poolMax);
  try {
    await pool.query(AUDIT_EVENTS_DDL);
    console.log('audit_events 迁移完成（表 + ts/actor/action 索引，幂等）');
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  console.error('审计表迁移失败：', error);
  process.exit(1);
});
