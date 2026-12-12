/**
 * 四库表迁移脚本（幂等）：node dist/fourlib/migrate.js
 *
 * 连接串走配置 fourlib.pg.url / 环境变量 DSH__FOURLIB__PG__URL，不写死。
 * 顺序：001 fourlib_resources → 002 fourlib_ownership（assistant / project 归属表）
 *       → 003 org_id（B35-I08：三表补列 + 三个租户索引）。
 *
 * 003 为什么必须在 migrate 里跑（B35-I08 补齐的接线）：
 * 它是纯增量 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`，因此
 * - 新库：001/002 建表（不含 org_id）之后由 003 补上列与索引；
 * - 既有库：001/002 的 `CREATE TABLE IF NOT EXISTS` 空转，003 只补缺的列与索引。
 * 两种库重复执行都安全。若 003 只以 .sql 文件形式存在、不进本脚本，
 * 走 `node dist/fourlib/migrate.js` 的部署会缺 org_id 列——这正是 audit 曾经踩过的坑。
 */
import { createConfig } from '../config/config.module.js';
import { createFourLibPgPool } from './pg-pool.js';
import {
  FOURLIB_ORG_ID_DDL,
  FOURLIB_OWNERSHIP_DDL,
  FOURLIB_RESOURCES_DDL,
} from './migrations/schema.js';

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
    await pool.query(FOURLIB_ORG_ID_DDL);
    console.log('fourlib 三表 org_id 列与租户索引迁移完成（可空、无 DEFAULT、不回填，幂等）');
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  console.error('四库表迁移失败：', error);
  process.exit(1);
});
