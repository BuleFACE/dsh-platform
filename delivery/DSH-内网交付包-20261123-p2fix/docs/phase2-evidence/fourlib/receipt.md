# BLK-4 / BLK-5 修复回执（四库 + 网关线，Phase 2 段 2「含金量 B」）

日期：2026-11-23　执行环境：本地 Win11 + Node v24.11.0（`D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe`），
真 PG 在测试 VM `192.168.66.10` 临时容器，跑完即删。未执行 git commit / push。

## 1. 状态总览

| 阻断项 | 状态 | 结论 |
|---|---|---|
| BLK-4 四库按主体归属隔离（u2+p1/a1 越界可读） | **已修复** | 组装侧 + 写入侧归属断言双侧拦截；PG 归属表主键 / 外键 / CHECK 兜底；PG 实现 `strict=true`，未登记主体也拒绝；真 PG 集成与真实 Nest 装配探针均通过 |
| BLK-5 mnemon 召回不按 ctx 复核 scope | **已修复** | 端口层按 ctx 白名单复核，越界命中丢弃并审计；后端 scope 标签视为不可信输入 |
| IMP-5 真 PG provider | **已落地** | `PgFourLibProvider`，全部 SQL 参数化且带 `resource_type + scope + scope_id` 谓词 |
| IMP-6 归属模型下沉 | **已落地** | 两张归属表 + 外键；组装 / 写入两侧断言 |
| IMP-7 写 / 删按 ctx 派生作用域 | **部分落地** | 新增 guarded 写入入口 `upsertFor(ctx, input)`；provider 原始 `upsert` 保留给内存 mock / 本地形态，写路径收敛留后续线段 |
| IMP-8 mem0 检索对齐 | **部分落地** | `project_id` 入 search 请求体；后端 `search` 结果聚合进 recall；mem0 凭证 / 全量字段对齐留后续 |

## 2. 根因

### BLK-4（评审 §3.1）
- 旧 `MemoryFourLibProvider.list/get` 仅按调用方传入的 `selector(scope, scopeId, key)` 过滤；
  `FourLibService.merge/resolveParams/render` 直接用 ctx 展开的层去查库，**不校验 ctx 主体与资源主体是否同属一个 principal**。
- 反例：u2 携带他人 `projectId=p1` / `assistantId=a1`，选择器直接命中 p1 / a1 资源，跨项目、跨用户可读。
- 旧实现只有内存 Map，无归属表、无行级约束，服务层也没有归属断言。

### BLK-5（评审 §3.2）
- `MnemonMemoryPort.recall` 把 `DshMnemonClient.recall` 返回的 hits **原样透出**，未按调用 ctx 复核 `scope/scopeId`。
- 后端（mnemon / mem0）自报的作用域标签被当作可信输入；越界命中既不丢弃也不留痕。

## 3. SQL / 归属模型

### 3.1 资源表（001，增量补平台层部分唯一索引）
`fourlib_resources`：`resource_type / scope / scope_id / key / value / label / payload(jsonb) / created_at / updated_at`。
- 唯一约束 `uq_fourlib_resource (resource_type, scope, scope_id, key)`；
- 平台层 `scope_id` 恒为 NULL，PostgreSQL 唯一索引中 NULL 视为互异，故补部分唯一索引
  `uq_fourlib_resource_platform (resource_type, scope, key) WHERE scope_id IS NULL`；
- CHECK：`resource_type` / `scope` 枚举、`platform ↔ scope_id IS NULL`；
- 查询谓词恒带 `resource_type=$1 AND scope=$2 AND scope_id IS NOT DISTINCT FROM $3`（get/delete 再带 `key=$4`），无全表扫描后内存过滤。

### 3.2 归属表（002，新增）
- `fourlib_assistant_ownership(assistant_id PK, owner_user_id NOT NULL CHECK (<>''), created_at)` —— assistant ∈ user；
- `fourlib_project_ownership(project_id PK, owner_user_id NOT NULL CHECK (<>''), assistant_id NULL, created_at)`
  —— project ∈ user，可挂 assistant；`assistant_id` 外键
  `fk_fourlib_project_assistant → fourlib_assistant_ownership(assistant_id) ON DELETE SET NULL`；
- 索引 `idx_fourlib_project_owner(owner_user_id)`。

### 3.3 断言双侧
- 组装侧 `assertContextOwnership(ctx, registry)`：merge / resolveParams / render 前断言；
  assistant 已登记记录的 `owner_user_id` 必须等于 `ctx.userId`；project 满足 `owner_user_id === ctx.userId`
  或 `assistant_id === ctx.assistantId`；不满足抛 `FourLibOwnershipError`（错误码 `FOURLIB_NOT_OWNED`）。
- 写入侧 `assertWriteOwnership(ctx, input, registry)`：`upsertFor` 落库前断言目标作用域主体与 ctx 一致且归属成立。
- 未登记主体的口径（合流后修正）：`PgOwnershipRegistry.strict = true`，PG 路径下未登记 assistant/project
  在组装侧与写入侧一律抛 `FOURLIB_NOT_OWNED`，不允许用“未登记”绕过隔离；`MemoryOwnershipRegistry.strict = false`
  仅本地/mock 放行未纳管对象。`config/prod.yaml` 固定 `fourlib.pg.enabled=true` 且 `url` 留空，由
  `DSH__FOURLIB__PG__URL` 注入，缺失则启动失败（禁止生产回落内存 provider）。

### 3.4 真 PG 连接串（脱敏）
```
postgres://dsh:******@192.168.66.10:55432/dsh_e2e
```
临时容器 `dsh-e2e-pg-tmp`（镜像复用 VM 本地 `postgres:16-alpine`，未拉取新镜像），测试结束已 `docker rm -f`。
地址 / 端口 / 凭据不写死在代码：配置键 `fourlib.pg.{enabled,url,poolMax}`，
env 覆盖 `DSH__FOURLIB__PG__ENABLED` / `DSH__FOURLIB__PG__URL`。

## 4. 改动清单（file:line）

### 新增
| 文件 | 作用 |
|---|---|
| `packages/platform-core/src/fourlib/ownership.ts:34` | `FourLibOwnershipError`（code `FOURLIB_NOT_OWNED`）；`:64` `assertContextOwnership`；`:115` `assertWriteOwnership`；`:179` `MemoryOwnershipRegistry` |
| `packages/platform-core/src/fourlib/pg-pool.ts:11` | `PgPoolLike` 最小抽象；`:17` 惰性加载 `pg` 建池 |
| `packages/platform-core/src/fourlib/pg-provider.ts:32` | `PgFourLibProvider`：`:35` upsert（先 UPDATE 再 INSERT，保留 createdAt）；`:82` list；`:98` get；`:114` delete，全部参数化 + 作用域谓词 |
| `packages/platform-core/src/fourlib/pg-ownership.ts:14` | `PgOwnershipRegistry`：`:17` registerAssistant；`:26` registerProject；`:37` findAssistant；`:46` findProject |
| `packages/platform-core/src/fourlib/migrate.ts` | 迁移 runner 入口：`node dist/fourlib/migrate.js`，执行 001 + 002 幂等 DDL |
| `packages/platform-core/src/fourlib/migrations/002_fourlib_ownership.up.sql` | 两张归属表 + 主键 / CHECK / 外键 / 索引 |
| `packages/platform-core/src/fourlib/migrations/002_fourlib_ownership.down.sql` | 回滚：先 project 表后 assistant 表 |
| `packages/platform-core/src/gateway/audit-sink.ts:10` | `GatewayAuditRecord` / `GatewayAuditSink` / no-op 实现 |
| `packages/platform-core/src/gateway/gateway.module.ts:96` | `GatewayModule`：PG/内存 provider 与注册表按 `fourlib.pg.enabled` 装配；`:84` 产出 `FOURLIB_GATEWAY` |
| `packages/platform-core/src/fourlib/ownership.test.ts` | 归属组装 / 写入断言单测 5 例 |
| `packages/platform-core/src/gateway/memory/mnemon-scope-guard.test.ts` | BLK-5 端口复核单测 4 例（含 u1 命中在 u2 ctx 为空 + 审计） |
| `packages/platform-core/src/fourlib/fourlib.pg.integration.test.ts` | 真 PG 集成 5 例，`DSH_E2E_PG_URL` 缺失即 skip |
| `scripts/fourlib/pg-e2e-vm.py` | VM 临时 PG → 本地跑集成测试 → 清理，一键路径 |
| `scripts/fourlib/pg-migrate-vm.py` | VM 临时 PG → 跑 `migrate.js` → 核对表结构 → 清理 |

### 修改
| 文件 | 行 | 改动 |
|---|---|---|
| `packages/platform-core/src/fourlib/fourlib.service.ts:23` | 构造可选注入 `ownership`；`:39` `upsertFor` 写入侧断言；`:71` 组装侧断言 |
| `packages/platform-core/src/fourlib/migrations/schema.ts:6` | 内嵌 001 DDL 补平台层部分唯一索引；`:44` 新增 `FOURLIB_OWNERSHIP_DDL` / down |
| `packages/platform-core/src/fourlib/migrations/001_fourlib_resources.up.sql` | 补 `uq_fourlib_resource_platform` 部分唯一索引 |
| `packages/platform-core/src/fourlib/migrations/001_fourlib_resources.down.sql` | 回滚补删该索引 |
| `packages/platform-core/src/gateway/memory/mnemon-memory-port.ts:15` | `isHitInScope` 白名单；`:43` recall 越界丢弃 + 审计 sink 留痕 |
| `packages/platform-core/src/gateway/memory/mnemon-client.ts:71` | recall 聚合各后端 `search` 命中 |
| `packages/platform-core/src/gateway/memory/mem0-provider.ts:54` | search 请求体补 `project_id` |
| `packages/platform-core/src/gateway/ports.ts:22` | 契约注明后端 scope 标签不可信，端口层必须复核 |
| `packages/platform-core/src/gateway/gateway.ts:12` | `GatewayOptions` 增可选 `auditSink` |
| `packages/platform-core/src/config/config.loader.ts:42` | `fourlib.pg` 配置键；`:280` 解析；`:462` 输出 |
| `config/base.yaml` / `config/local.yaml` / `config/test.yaml` | 三层叠加 `fourlib.pg` 块，默认 `enabled: false`，无硬编码凭据 |
| `packages/platform-core/src/app.module.ts:8,13` | 合流后已注册 `GatewayModule` + `McpModule`（本线只注册前者，后者由 MCP 线合流加入） |
| `packages/platform-core/src/gateway/demo-flow.test.ts` | 按 BLK-8 新 canonical 补 `nonce/expiresAt/principal`，HMAC 重签并注入 `FileNonceStore`；未放宽 MCP 校验 |
| `packages/platform-core/src/fourlib/fourlib.validation.test.ts` | `import.meta.url` → `__dirname`（CJS 类型错误收口） |

## 5. 红绿证据

### 5.1 红（修复前基线，`red.log`）
探针：`probe-red.cjs`（dist 真实服务调用，未改业务代码）。
```
[BLK-4/P1] u2+p1 可见 keys=["kb-p1"]
[BLK-4/P2] u2+a1 可见 keys=["rule-a1"]
[BLK-5/P4] u2 召回 hits=[{"key":"m-leak",...,"scope":"user","scopeId":"u1",...}]
```
u2 读到他人项目知识 / 助手规则；u1 私有记忆在 u2 ctx 原样透出。

### 5.2 绿（修复后，`green.log`）
探针：`probe-green.cjs`（服务层 + 端口层 + Nest 启动装配三段）。
```
[BLK-4/P1] 拒绝 code=FOURLIB_NOT_OWNED reason=project p1 不属于用户 u2 / 助手 (无)
[BLK-4/P2] 拒绝 code=FOURLIB_NOT_OWNED reason=assistant a1 不属于用户 u2
[BLK-4/P1] u1+p1 可见 keys=["kb-p1"]
[BLK-4/P2] u1+a1 可见 keys=["rule-a1"]
[BLK-5/P4] u2 召回 hits=[]
[BLK-5/P4] 审计 rejected 记录=[{"action":"fourlib.memory.recall.rejected","scope":"user","resourceId":"u1"}]
[GATEWAY] 网关已装配：memory.recall=array, knowledge.list=array
[GATEWAY] memory hits=[] knowledge keys=[]
[DONE] 绿路全部通过
```

### 5.3 真 PG 集成（`pg-e2e-final2.log`）
`DSH_E2E_PG_URL` 注入 VM 临时库，`fourlib.pg.integration.test.ts` **6 passed**：
跨用户 / 跨项目谓词隔离；u2+p1/a1 组装被拒（`FourLibOwnershipError`）；u1 可见；唯一键覆盖保留 createdAt；
project 挂未登记 assistant 被外键拒绝；delete 按完整身份谓词删除；**strict：u1 携带未登记 p9/a9 组装与写入均被拒**。

### 5.5 真实 Nest 装配 + 真 PG（`pg-gateway-final.log`）
`python scripts/fourlib/pg-gateway-vm.py` 起临时 PG → `node dist/fourlib/migrate.js` →
`NestFactory.createApplicationContext(AppModule)` → `app.get(FOURLIB_GATEWAY)`：
```
[ASSEMBLE] AppModule 启动，FOURLIB_GATEWAY 已解析
[GATEWAY] u1+p1 可见 keys=["kb-pg-p1"]
[GATEWAY] memory.recall 返回数组=true len=0
[REJECT] 拒绝 ctx={"userId":"pg-u2","projectId":"pg-p1"} code=FOURLIB_NOT_OWNED ...
[REJECT] 拒绝 ctx={"userId":"pg-u2","assistantId":"pg-a1"} code=FOURLIB_NOT_OWNED ...
[REJECT] 拒绝 ctx={"userId":"pg-u1","projectId":"pg-p9"} code=FOURLIB_NOT_OWNED ...（未登记）
[DONE] 真实 nest 装配 + 真实 PG 归属隔离全部通过
```
`config/prod.yaml` 缺 PG URL 时启动失败：`fourlib.pg.enabled=true 但未注入 DSH__FOURLIB__PG__URL：生产禁止回落内存 provider（fail-closed）`。

### 5.4 迁移执行结果（`pg-migrate.log`）
`node dist/fourlib/migrate.js` 输出：
```
fourlib_resources 迁移完成（表 + 索引 + CHECK / 唯一约束，幂等）
fourlib_assistant_ownership / fourlib_project_ownership 迁移完成（主键 + 外键 + 索引，幂等）
```
`\d` 核对：3 张表；`uq_fourlib_resource`、`uq_fourlib_resource_platform`（部分索引）、
`fk_fourlib_project_assistant` 外键、`chk_fourlib_scope_id` 与两个枚举 CHECK 均落库。

## 6. 测试计数与跳过条件

### 6.1 本次范围（fourlib / gateway / config，Node24，本地无 PG）
- **78 passed / 5 skipped**（`vitest-final-local.txt`）；5 skipped 即真 PG 集成组。
- ESLint：改动面 0 error / 0 warning；`tsc -p tsconfig.build.json` 编译通过。

### 6.2 真 PG
- **6 passed**（`pg-e2e-final2.log`），临时容器用完已删；另跑真实 Nest 装配探针（`pg-gateway-final.log`）通过。

### 6.3 跳过条件与原因
- 集成测试读 `DSH_E2E_PG_URL`；**缺失时整组 `describe.skipIf(!pgUrl)`**，并 `console.warn` 明确原因：
  需要真实 PostgreSQL，内存 provider 单测不作为数据层隔离结论证据。
- 一键路径：`python scripts/fourlib/pg-e2e-vm.py`（起临时 PG → 跑测试 → 清理）；
  迁移验证：`python scripts/fourlib/pg-migrate-vm.py`。

### 6.4 全量 platform-core 复跑（合流后）
**231 passed / 7 skipped / 0 failed**（`platform-core-final3.txt`）；7 skipped = 真 PG 6 例（缺 `DSH_E2E_PG_URL`）+ MinIO 1 例（缺 `DSH_E2E_MINIO`）。archive / facade 原 8 个失败已由对应线段修复，合流后全绿。

## 7. 网关是否真实响应

- `GatewayModule` 已进 `AppModule`（`app.module.ts:13`），不再是骨架：模块工厂按配置真实构造
  PG/内存 provider、归属注册表、`FourLibService`、mnemon 客户端与 `FourLibGateway`。
- 绿探针 `NestFactory.create(AppModule)` 后 `app.get(FOURLIB_GATEWAY)` 解析成功，
  `memory.recall` / `knowledge.list` 均返回数组（`green.log:8-9`），网关真实响应。
- 审计 sink 由模块接 `AuditService`；未装配时降级 no-op，不阻断主通路。
- 合流后进一步用**真实 PG** 起 Nest ApplicationContext：`FOURLIB_GATEWAY` 解析成功，
  `knowledge.list` 返回 PG 数据、`memory.recall` 返回数组，三条越界反例均 `FOURLIB_NOT_OWNED`（`pg-gateway-final.log`）。

## 8. 范围与未做项

- 未改：session、facade、audit、archive、mcp、engine、scheduler、portal/librechat、dsh-plugin-agent-memory。
- MCP 模块合流后已由 MCP 线注册进 `AppModule`，本线未改 MCP 代码。
- 未 git commit / push（合流后由主控统一提交）。
- 后续线段：写/删全量按 ctx 派生作用域（IMP-7 收口）；mem0 凭证与全量字段对齐（IMP-8）；
  生产 PG 连接串由 prod overlay / 环境变量注入，代码内不含真实地址与凭据。
