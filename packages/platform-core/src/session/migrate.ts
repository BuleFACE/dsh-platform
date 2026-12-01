/**
 * 序4 · session_binding / org_membership 迁移脚本（幂等）。
 *
 *   DSH__SESSION__PG__URL=postgres://user@host:port/db node dist/session/migrate.js
 *
 * 连接串走环境变量 DSH__SESSION__PG__URL（不写死）；未设置时跳过。
 * 与 fourlib/migrate.ts 不同：本脚本自包含、不依赖 config 模块，便于在 portable PG 上独立实跑。
 * 顺序：001 session_binding → 002 org_membership。DDL 权威在 migrations/schema.ts，
 * 同目录 .sql 资源对与其保持同步（约定见 schema.ts 头注）。
 */
import { createSessionPgPool } from './session-binding.js';
import { ORG_MEMBERSHIP_DDL, SESSION_BINDING_DDL } from './migrations/schema.js';

async function main(): Promise<void> {
  const url = process.env.DSH__SESSION__PG__URL?.trim();
  if (!url) {
    console.log('DSH__SESSION__PG__URL 未设置，跳过 session 表迁移');
    return;
  }
  const rawPoolMax = Number(process.env.DSH__SESSION__PG__POOLMAX ?? '5');
  const poolMax = Number.isFinite(rawPoolMax) && rawPoolMax > 0 ? rawPoolMax : 5;
  const pool = createSessionPgPool(url, poolMax);
  try {
    await pool.query(SESSION_BINDING_DDL);
    console.log('session_binding 迁移完成（表 + 索引 + 状态机/单 token CHECK，幂等）');
    await pool.query(ORG_MEMBERSHIP_DDL);
    console.log('org_membership 迁移完成（复合主键 + role CHECK + 索引，幂等）');
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  console.error('session 表迁移失败：', error);
  process.exit(1);
});
