-- B35-I05：audit_events 补组织维度 org_id。
-- 连接串来自配置 audit.pg.url / 环境变量 DSH__AUDIT__PG__URL，不在本文件写死。
-- 幂等：可重复执行（ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS）。
--
-- 口径（R1 设计 :172 记录审计缺 trace_id/org_id/decision/prev_hash；本条只补 org_id）：
-- 1. `org_id` **可空**：既有历史行没有组织归属，留 NULL，**不回填**、不写占位假值；
-- 2. **不建外键**到 `org_node`：历史数据可能无对应组织节点，建外键会在存量行上校验失败；
-- 3. 审计表按 ts 月分区（见 001），ALTER 在父表上执行，PG 递归到各分区，分区无需逐个改；
-- 4. 写入侧 `audit.service.ts` 每次 INSERT 显式给 org_id：**只认入参 `AuditEventInput.orgId`**，
--    不从 payload / 配置 / actor 反推组织（与 `auth.controller` 的 ORG_AMBIGUOUS / ORG_MISMATCH
--    同一口径：不替调用方猜组织）；调用方没给就写 NULL，不写占位假值。
--
-- 回滚见 002_audit_org_id.down.sql。
--
-- 同步锚点（双向）：`migrations/schema.ts` 的 `AUDIT_EVENTS_DDL` 已并入本文件的
-- `org_id TEXT` 与其索引（运行时建表走那份常量，不读本文件）。两处列类型/可空性必须逐字一致，
-- 改这里就同步改 schema.ts，否则新部署与老库升级会分叉。

ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS org_id TEXT;

COMMENT ON COLUMN audit_events.org_id IS
  '组织节点 id（可空；历史行留空不回填；不建外键到 org_node，历史数据可能无对应组织）';

CREATE INDEX IF NOT EXISTS idx_audit_events_org_id ON audit_events (org_id);
