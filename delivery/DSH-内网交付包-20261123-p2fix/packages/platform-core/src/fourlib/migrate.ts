/**
 * 四库表迁移脚本（幂等）：node dist/fourlib/migrate.js
 *
 * 连接串走配置 fourlib.pg.url / 环境变量 DSH__FOURLIB__PG__URL，不写死。
 * 顺序：001 fourlib_resources → 002 fourlib_ownership（assistant / project 归属表）。
 */
import { createConfig } from '../config/config.module.js';
import { createFourLibPgPool } from './pg-pool.js';
import { FOURLIB_OWNERSHIP_DDL, FOURLIB_RESOURCES_DDL } from './migrations/schema.js';

async function main(): Promise<void> {
  const cfg = createConfig();
  if (!cfg.fourlib.pg.enabled) {
    console.log('fourlib.pg.enabled=false，跳过四库表迁移');
    return;
  }
  const pool = createFourLibPgPool(cfg.fourlib.pg.url, cfg.fourlib.pg.poolMax);
  try {
    await pool.query(FOURLIB_RESOURCES_DDL);
    console.log('fourlib_resources 迁移完成（表 + 索引 + CHECK / 唯一约束，幂等）');
    await pool.query(FOURLIB_OWNERSHIP_DDL);
    console.log('fourlib_assistant_ownership / fourlib_project_ownership 迁移完成（主键 + 外键 + 索引，幂等）');
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  console.error('四库表迁移失败：', error);
  process.exit(1);
});
