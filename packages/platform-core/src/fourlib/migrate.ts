/**
 * 四库表迁移脚本（幂等）：node dist/fourlib/migrate.js
 *
 * 连接串走配置 fourlib.pg.url / 环境变量 DSH__FOURLIB__PG__URL，不写死。
 * 顺序：001 fourlib_resources → 002 fourlib_ownership（assistant / project 归属表）
 *       → 003 org_id（B35-I08：三表补列 + 三个租户索引）
 *       → 004 org 唯一键（B35-I10：唯一性把 org_id 算进去）。
 *
 * 003 / 004 为什么必须在 migrate 里跑（I08 接线模式，I10 沿用）：
 * 它们都是纯增量 DDL，因此
 * - 新库：001/002 建表（不含 org_id）之后由 003 补上列与索引、004 换掉唯一键；
 * - 既有库：001/002 的 `CREATE TABLE IF NOT EXISTS` 空转，003 只补缺的列与索引，004 只换唯一键。
 * 两种库重复执行都安全。若某一份只以 .sql 文件形式存在、不进本脚本，
 * 走 `node dist/fourlib/migrate.js` 的部署会缺列或缺租户维度唯一键——前者是 audit 踩过的坑，
 * 后者会让跨组织写同 key 直接 23505。
 *
 * 004 必须在 001 之后（要 DROP 001 建的两个唯一键、要读 001 的表）且在 003 之后（索引表达式引用 org_id 列）。
 */
import { createConfig } from '../config/config.module.js';
import { createFourLibPgPool } from './pg-pool.js';
import {
  FOURLIB_ORG_ID_DDL,
  FOURLIB_ORG_UNIQUE_DDL,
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
    await pool.query(FOURLIB_ORG_UNIQUE_DDL);
    console.log('fourlib_resources 租户维度唯一索引迁移完成（uq_fourlib_resource_org，幂等）');
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  console.error('四库表迁移失败：', error);
  process.exit(1);
});
