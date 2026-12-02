# 审计 PG 生产化说明（项 10）

- 状态：本地实现 + 单测通过 + 真 PG 迁移/分区/脱敏/保留复验通过（2026-11-23）
- 代码：`packages/platform-core/src/audit/{migrations/schema.ts,migrate.ts,prune.ts,audit.service.ts}`
- 目标：分区、保留、连接池、脱敏；非 local 缺关键键拒启。

## 1. 表结构

`audit_events` 按 `ts` 月分区，`PRIMARY KEY (id, ts)`；`audit_events_default` 兜底历史/异常时间戳。

- 新库：`node dist/audit/migrate.js` 自动建父表、default 分区与「上月/当月/未来两月」四个分区。
- 老库（原 `BIGSERIAL PRIMARY KEY` 非分区表）：**不能原地 `CREATE TABLE IF NOT EXISTS` 升级**；需维护窗口按下面步骤迁移（避免启动路径锁表）：
  1. `pg_dump` 备份 `audit_events`；
  2. 重命名旧表 `audit_events_legacy`；
  3. 执行 `dist/audit/migrate.js` 建新分区表；
  4. `INSERT INTO audit_events SELECT * FROM audit_events_legacy`；
  5. 校验行数后删除 legacy（保留一个发布周期）。
- 分区预建只到未来两月；长期运行由运维定时执行 `migrate.js`（幂等）或按 `docs/audit-pg-production.md` 加 cron。

## 2. 保留策略

- 配置 `audit.pg.retentionDays`（默认 0 = 不清理；生产建议 30/90）。
- 运维入口：`node dist/audit/prune.js`（读取 config/overlay + `DSH__AUDIT__PG__RETENTIONDAYS`）。
- SQL：`DELETE FROM audit_events WHERE ts < now() - make_interval(days => $1) RETURNING id`，只删旧分区行。
- 定时建议：K8s CronJob 每日一次；清理前确认备份/合规保留要求。

## 3. 连接池

- `audit.pg.poolMax` 已有；连接串 `audit.pg.url` 只从 config/`DSH__AUDIT__PG__URL` 注入。
- `audit.pg.enabled=false` 时不加载 `pg` 包，审计降级为 no-op（写入失败只 warn，不阻断主流程）。

## 4. 脱敏

- 写入前递归脱敏 `payload`（最多 4 层，键名大小写不敏感），默认键：
  `authorization / token / apiKey / apiSecret / secret / password / accessKey / secretKey`。
- 配置 `audit.pg.redactKeys` 可增删；脱敏值固定 `[REDACTED]`，超深对象 `[TRUNCATED]`。
- 不改调用方对象；payload 原始内容不落库。

## 5. 非 local 配置自检（fail-closed）

`config.loader.ts` 在 `app.env != local` 时逐个断言：

| 键 | 环境变量 | 缺失行为 |
|---|---|---|
| `facade.apiKey` | `DSH__FACADE__APIKEY` | 拒启 |
| `engine.schedulerToken` | `DSH__ENGINE__SCHEDULERTOKEN` | 拒启（本次新增） |
| `archive.internalToken` | `DSH__ARCHIVE__INTERNALTOKEN` | 拒启 |
| `mcp.fragment.hmacSecret` | `DSH__MCP__FRAGMENT__HMACSECRET` | 拒启 |
| `fourlib.pg.url` | `DSH__FOURLIB__PG__URL` | 拒启（本次新增） |

local 环境允许空值但启动日志逐条 WARN；test 基线用占位值，真实值只走环境变量。

## 6. 本地验收

```powershell
cd D:\DoubaoRepo\DSHAgent
$env:TEMP='D:\DoubaoRepo\DSHAgent\.tmp\vitest-tmp'
& 'D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe' node_modules\vitest\vitest.mjs run `
  packages/platform-core/src/audit/audit.service.test.ts `
  packages/platform-core/src/config/config.loader.test.ts --root packages/platform-core
```

证据：`.tmp/item10/audit-and-config.log`（本轮生成）；真 PG 证据 `_probe/phase2/local-scope/item10/audit-real-pg.log`。

真 PG 复验（测试 VM `192.168.66.10`，临时 postgres:16-alpine，跑完删容器）：

```powershell
python scripts\audit\pg-audit-item10-vm.py
```

结果：`AUDIT_PG_CHECK ... "ok":true`；`audit_events` 为 partitioned table，分区 `202610/202611/202612/202701 + default`；`authorization/password/token` 落库为 `[REDACTED]`；40 天旧行 prune 1 行、剩 0；查询分页 total=1。脚本会启动/清理 `dsh-audit-pg-tmp`，只占 VM 端口 55433，不碰其他命名空间。

## 7. 到内网只改

- `DSH__AUDIT__PG__URL` / `DSH__AUDIT__PG__ENABLED` / `DSH__AUDIT__PG__POOLMAX`
- `DSH__AUDIT__PG__RETENTIONDAYS` / `DSH__AUDIT__PG__PARTITIONBYMONTH`
- `DSH__AUDIT__PG__REDACTKEYS`（逗号数组按 config 解析约定）
- 不改代码、不改 Deployment 结构；老库迁移属一次性维护窗口操作。
