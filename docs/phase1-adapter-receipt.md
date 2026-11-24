# Phase 1 任务2 + 任务5 完成回执

- 日期：2026-11-22
- 仓库根：`D:\DoubaoRepo\DSH产品化重构`
- 覆盖工作线：引擎适配器线（任务2）+ 审计骨架（任务5）
- 未触碰：`packages/portal/**`、`packages/scheduler/**`、`packages/engine-bridge/**`、`scripts/k8s/**`、`deploy/**`；`D:\DoubaoRepo\DSH产品化\dsh-api` 只读参考

## 一、完成项（对照任务要求）

### 任务2 引擎适配器

| 要求 | 状态 | 落点 |
|---|---|---|
| session.open / close / stream（Nest service + 内部 REST `/internal/sessions...`），sessionId/engineRef 按契约，close 幂等 | 完成 | `packages/platform-core/src/session/`（service / controller / module） |
| dsh-bridge.adapter：POST `/v1/sessions`、POST `/v1/sessions/{sid}/turns`(NDJSON)、DELETE `/v1/sessions/{sid}`；逐行解析；原生事件归一为 `EngineEvent`；心跳 / idleTimeout / 断流 / 无 final 错误；tool.call/tool.result 两模式透传 | 完成 | `packages/platform-core/src/engine/dsh-bridge.adapter.ts`；归一在 `packages/shared/src/engine/bridge-events.ts` |
| resolver：`static`（baseUrl）/ `scheduler`（`/v1/allocate` 取 engineUrl，close 时 `/v1/release`，`X-Scheduler-Token`） | 完成 | `packages/platform-core/src/engine/resolver.ts`；调度审计包装 `resolver-audit.ts` |
| allocate 带 `userId`（无则省略）；429 `POOL_QUEUE_FULL` 映射 `retryAfterSeconds` 为可读 `EngineError(POOL_QUEUE_FULL, retryable)`，不无限重试 | 完成 | `resolver.ts` resolve 429 分支；`errors.ts` 增 `POOL_QUEUE_FULL` 码与 `retryAfterSeconds` 字段；`resolver.test.ts` 429 用例 |
| 忙锁：turn 开始 `markBusy(true)`、结束（成功/失败/断开）`markBusy(false)`，失败降级不阻断正文流；审计记 `scheduler.busy` | 完成 | `resolver.ts` markBusy；`dsh-bridge.adapter.ts` streamTurn finally；`resolver-audit.ts`；adapter/resolver 单测 |
| 双 `session.opened` 单 turn 内去重（首条 id 与 engineRef 一致） | 完成 | `bridge-events.ts` `openedEmitted` 状态；`bridge-events.test.ts` 去重用例 |
| 模式切换 `engine.adapter: mock \| dsh-bridge` 全走配置、代码零改动；本地默认 mock；facade SSE 行为与 Phase 0 一致 | 完成 | `engine.module.ts` 工厂；`config/base.yaml` engine 段；冒烟证据 16 帧 / `[DONE]` |
| 单测：fake 桥覆盖正常流 / 工具 / 续接 / 超时 / 异常退出 / 断流 / 忙锁；resolver 两模式 + 429 + busy 各一组；不联网 | 完成 | `dsh-bridge.adapter.test.ts`（12 例）、`resolver.test.ts`（11 例，含审计包装 3 例）、`bridge-events.test.ts`（11 例） |

### 任务5 审计骨架

| 要求 | 状态 | 落点 |
|---|---|---|
| PG 迁移 SQL（audit_events 全列 + ts/actor/action 索引）+ 迁移脚本；连接串走配置/环境变量，不写死 | 完成 | `src/audit/migrations/001_audit_events.sql`、`schema.ts`、`migrate.ts`；配置 `audit.pg.url` |
| AuditService（连接池写入/查询，失败降级不阻断）+ 拦截器/中间件，覆盖 facade 请求、session 生命周期、调度调用 | 完成 | `audit.service.ts`、`audit.interceptor.ts`；session 生命周期在 `SessionService` 记录；调度调用由 `AuditingResolver` 记 `scheduler.allocate` / `scheduler.release`（成败 + 耗时 + sessionId） |
| `POST /internal/audit/events`（X-Audit-Token）；`GET /admin/audit/events`（时间/actor/action 过滤 + 分页） | 完成 | `audit.controller.ts`；鉴权 token 走 `audit.ingestToken` / `audit.adminToken` |
| LibreChat 日志归并：接收端 + 对接方式文档；不改源码，若需改记录边界位置 | 完成 | 接收端已实现；对接说明 `docs/engine-adapter-phase1.md` §6 |
| 测试：AuditService fake pool（不引重依赖）、鉴权、过滤分页 | 完成 | `audit.service.test.ts`（4 例）、`audit.controller.test.ts`（5 例） |

### 校验结果

- `pnpm lint` / `pnpm test` / `pnpm build`：边界包全绿；测试 desktop 2、engine-bridge 7、scheduler 21、shared 23、platform-core 46，共 99 例，边界包 lint 退出码 0，build Done（输出见 `_probe/phase1/adapter/test-results.txt`）。`packages/dsh-plugin-agent-memory` 为另一线并发 WIP，lint/test 有失败，不计入本线 tally。
- 唯一新增依赖：`pg`（`@dsh/platform-core` dependencies）

## 二、证据绝对路径

目录：`D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\`

| 证据 | 路径 |
|---|---|
| 单测 / lint / build 输出 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\test-results.txt` |
| mock facade SSE 原始帧 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\mock-facade-sse.out` |
| 模型清单 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\mock-models.json` |
| 内部会话 open | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\internal-session-open.json` |
| 内部 turn NDJSON | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\internal-session-turn.ndjson` |
| fake 桥正常流 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\fake-bridge-normal.ndjson` |
| fake 桥工具调用 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\fake-bridge-tools.ndjson` |
| fake 桥异常退出 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\fake-bridge-abnormal.ndjson` |
| 断流（非法 NDJSON） | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\fake-bridge-broken.txt` |
| 空闲超时 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\fake-bridge-timeout.txt` |
| 桥请求记录 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\fake-bridge-requests.json` |
| scheduler resolver 请求 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\resolver-scheduler-requests.json` |
| 场景汇总 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\probe-summary.json` |
| 冒烟汇总 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\smoke-summary.json` |
| 审计接收 / 查询响应（parent 目录，早期降级路径） | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\audit-ingest.json`、`audit-query.json` |
| 探针脚本 | `bridge_probe.mjs`、`smoke_http.mjs`、`vm_pg_*.py`（同目录） |
| E2E 集成证据 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\adapter\integration\`：`open-fresh.json`、`scheduler-status-*.json`（baseline/baseline2/after-open/after-turn1/after-turn2/after-close/final/final3）、`turn1.ndjson`、`turn2.ndjson`、`facade-sse.out`、`facade-sse-summary.json`、`audit-pg-query.txt`、`audit-pg-setup.txt`、`audit-ingest.json`、`audit-query-session.json`、`audit-query-allocate.json`、`raw-verify-*`、各探针脚本 |

设计文档：`D:\DoubaoRepo\DSH产品化重构\docs\engine-adapter-phase1.md`

## 三、未完成项 / 遗留阻塞

1. **凭据注入（本轮已恢复，留档）**：前轮 `dsh-engine-secret` 缺失导致 `MISSING_CREDENTIAL`；本轮暖池滚动重建后正文与工具事件真实出现。Secret 注入链路由引擎部署线维护，本轮未改 `deploy/**` / 镜像。
2. **夹具分发缺口（镜像/部署侧，未修）**：重建后 8/8 Pod 均无 `/tmp/x.txt`，allocate 落点不可控时工具结果 not found；夹具应内置进镜像或由初始化下发。工具循环/SSE 形状/续接粘滞验收不受影响。
3. **审计 PG 实测（本轮已完成）**：VM amd64 主机无 `qemu-aarch64` binfmt，既有 arm64 PG 镜像 `exec format error`，Docker Hub 不可达；经 daocloud 源拉 amd64 `postgres:16-alpine` 起临时库完成 migrate → 写入 → 按 sessionId/action 查出全链路。临时容器 `dsh-p1-pg` 验收后清理；未动其它部署。内存 fake pool 单测仍覆盖降级/过滤/分页路径。
4. **桥跨重启磁盘续接未实证**：本轮完成同进程内同 sessionId 两轮续接（粘滞同 Pod，模型引用上一轮结果）；桥重启后内存登记丢失，跨重启磁盘续接待后续补验。
5. **双 `session.opened` 去重（已实现）**：shared 归一状态加 `openedEmitted`，单 turn 内 `bridge.session` 与原生 `session` 仅首条出站（首条 id 与 engineRef 一致），第二条 suppressed；已补两条事件→一条 opened、首条 id 不被覆盖的单测。会话级是否只发一次 opened 待门面消费约定确认。
6. **camelCase 配置键的环境变量覆盖**：loader 按小写单词匹配，`schedulerToken` / `ingestToken` / `adminToken` 建议走 overlay yaml 注入；如需 `DSH__` 覆盖，后续在 loader 补键名归一。
7. **审计 payload 脱敏**：服务端不存消息正文；门户归并事件字段清洗规则待集成阶段定。

## 四、集成对接说明

### 4.1 起 mock 模式（本地 / 联调默认）

```bash
pnpm -F @dsh/shared build && pnpm -F @dsh/platform-core build
DSH_ENV=local node packages/platform-core/dist/main.js
# facade: http://127.0.0.1:3100/v1（models / chat/completions）
# 内部:  /internal/sessions... ；审计: /internal/audit/events、/admin/audit/events
```

`config/local.yaml` 已置 `engine.adapter: mock`，不依赖任何外部进程。

### 4.2 起 dsh-bridge + static（直连引擎 Pod / fake 桥）

覆盖层：

```yaml
engine:
  adapter: dsh-bridge
  resolver: static
  baseUrl: http://<bridge-host>:8100
```

### 4.3 起 dsh-bridge + scheduler（对接暖池调度器）

```yaml
engine:
  adapter: dsh-bridge
  resolver: scheduler
  schedulerUrl: http://<scheduler-host>:8200
  schedulerToken: "<token>"
```

- 会话打开：resolver `allocate` → 取 `engineUrl` → 桥 `POST /v1/sessions`；
- 会话关闭：桥 `DELETE /v1/sessions/{sid}` → resolver `release`；
- 调度器未就绪期间，可用 `bridge_probe.mjs` 内联 fake 桥 + fake 调度器做联调。

### 4.4 审计启用

```yaml
audit:
  pg:
    enabled: true
    url: postgres://<user>:<password>@<host>:5432/dsh
    poolMax: 5
  ingestToken: "<X-Audit-Token>"
  adminToken: "<X-Admin-Token>"
```

首次部署先执行 `node dist/audit/migrate.js` 建表（幂等）。LibreChat 归并日志 POST 到 `/internal/audit/events`，契约见 `engine-adapter-phase1.md` §6。

### 4.5 验收对照

- ① 本地 mock facade SSE：16 帧、`delta.content` / `delta.tool_calls` / `finish_reason`(tool_calls→stop) / `[DONE]`，与 Phase 0 一致（`mock-facade-sse.out`）。
- ② 真实模式 fake 桥自动化证据：正常 / 工具 / 续接 / 超时 / 异常退出 / 断流六场景（`fake-bridge-*` + 单测）。
- ③ 事件归一无损：thinking / text / tool_call / tool_result / final / error 全覆盖（`bridge-events.test.ts`、`fake-bridge-normal.ndjson`、`fake-bridge-tools.ndjson`）。
- ④ 按 sessionId/action 查链路：service 单测覆盖过滤分页（`audit.service.test.ts`）；本轮真实 PG 已实测——allocate/open/turn×2/release/close 落库，按 sessionId 查 7 条、叠加 action 查 1 条（`integration/audit-pg-query.txt`、`audit-query-session.json`、`audit-query-allocate.json`）。
- ⑤ 配置切换不改代码：adapter / resolver 正交，工厂按配置装配（`engine.module.ts`）。

## 五、真实链路 E2E 集成验证（2026-11-22，VM 暖池）

### 5.1 环境与命令

- 调度器：`http://192.168.66.10:30820`（NodePort→8200），头 `X-Scheduler-Token`（值见 `config/test.yaml`，不入文档）；引擎池 8/8 就绪，allocate 返回 `engineUrl=http://192.168.66.10:<nodePort>`。
- 配置：`DSH_ENV=test`，`config/test.yaml` engine 段 `adapter: dsh-bridge` / `resolver: scheduler`；代码零改动。
- 启动：`pnpm -F @dsh/shared build && pnpm -F @dsh/platform-core build`；`DSH_ENV=test DSH__SERVER__PORT=3199 DSH__AUDIT__PG__ENABLED=true DSH__AUDIT__PG__URL=postgres://postgres:<PG_PASSWORD>@192.168.66.10:55432/dsh node packages/platform-core/dist/main.js`（PG 环境变量仅本地测试态，不入生产配置）。
- 探针：`_probe/phase1/adapter/integration/` 下 `e2e_lib.mjs`（open/turn/close/status）、`facade_probe.mjs`（门户 SSE）、`audit_probe.mjs`（审计接收/查询）、`raw_verify.mjs`（直连调度器+桥协议对照）、`raw_no_id.mjs`（省略 id 对照）、`vm_ssh.py`（VM 只读核查）。
- 审计库：VM 临时 `postgres:16-alpine`（amd64，容器 `dsh-p1-pg`，宿主 `55432`，库 `dsh`）；`node packages/platform-core/dist/audit/migrate.js` 幂等建表后再跑探针；容器验收后已清理。
- 时间线：下列成功 E2E 跑在调度器健康窗口；验收后 VM DiskPressure 引发调度器 CrashLoopBackOff，故障期未做新的链路重试断言，观察项与调用形态反馈见 §5.4，恢复复核快照 `integration/scheduler-status-final3.json`。本轮适配器改动后只读复核 `/healthz` 返回 `ready=8/max=8`、30820 可达；完整终验 E2E（含 busy 登记、续接粘滞、release）仍待调度线稳定通知后复跑（任务 #15）。

### 5.2 验证结果（健康窗口通过；调度器故障期后终验复跑待恢复通知）

| 验收点 | 结果 | 证据 |
|---|---|---|
| allocate 到暖池实例 | 通过：内部会话 `s-brrvek62 → warmpool-557c7cb749-pm5fk`，engineUrl `http://192.168.66.10:30938`；facade 会话 `s-ee9pqvtq → p4ntd:31154` | `integration/open-fresh.json`、`scheduler-status-after-open.json`、`audit-pg-query.txt` |
| 两轮 turn 粘滞同 Pod | 通过：turn1 / turn2 后 `/v1/status` 映射均为 `pm5fk`；turn2 正文正确引用上一轮 read/bash 结果，磁盘会话续接生效 | `scheduler-status-after-turn1.json`、`scheduler-status-after-turn2.json`、`turn2.ndjson` |
| close 后 release | 通过：close 204，after-close/final `sessions=0`，pool 仍 8/8；PG 落 `scheduler.release` + `session.close` | `scheduler-status-after-close.json`、`scheduler-status-final.json`、`audit-pg-query.txt` |
| 桥 NDJSON 归一 | 通过：turn1 11 事件 `opened×2 → thinking → tool.call(read) → tool.result(ok=false) → thinking → tool.call(bash) → tool.result(ok=true) → thinking → text → done(tool_calls)`；turn2 5 事件 `opened×2 → thinking → text → done(stop)`，usage 回填 | `turn1.ndjson`、`turn2.ndjson` |
| 门户 facade SSE | 通过：12 帧；`delta.content` 真实增量、`delta.tool_calls`（read/bash，id/name/arguments 齐全）、`finish_reason=null×9→tool_calls→stop`、`[DONE]`；无 error 帧；usage 155/89/6188 | `facade-sse.out`、`facade-sse-summary.json` |
| 审计 PG 写入与查询 | 通过：临时 amd64 PG（`dsh-p1-pg`/55432/库 `dsh`）migrate 建表；allocate/open/turn×2/release/close 全落库；按 sessionId 查 7 条，按 sessionId+`scheduler.allocate` 查 1 条；归并接收 `accepted=1` | `audit-pg-query.txt`、`audit-query-session.json`、`audit-query-allocate.json`、`audit-ingest.json` |
| 正文 / 工具调用真实事件 | **通过**：本轮凭据已恢复，正文中文增量与 read/bash 工具调用、工具结果均经桥 NDJSON 回流并归一；夹具 `/tmp/x.txt` 未内置，工具结果为 not found（见 §三.2） | `facade-sse.out`、`turn1.ndjson` |

### 5.3 本轮适配器线改动（相对上一交付）

- `dsh-bridge.adapter.ts`：新建会话 open body 不带 `sessionId`（对齐桥“已知 id 才走续接”语义），仅外部显式指定 id 时透传；补单测 1 例。
- `bridge-events.ts`：`status.turn_end.reason.error` 根因归一为 `error` 事件，避免进度元信息吞掉引擎错误；补单测 1 例。
- `resolver.ts` / `errors.ts`：allocate body 带 `userId`；429 `POOL_QUEUE_FULL` 解析 `retryAfterSeconds`，抛 `EngineError(POOL_QUEUE_FULL, retryable, retryAfterSeconds)`；resolver 接口加 `markBusy(sessionId, busy, ttlSeconds?)`，static 空操作，scheduler POST `/v1/sessions/{sid}/busy`，404 降级。
- `dsh-bridge.adapter.ts`：streamTurn 开始置 `busy=true`，外层 finally 覆盖成功 / fetch 失败 / HTTP 非 2xx / 断流全部退出路径置 `busy=false`；忙锁异常 catch 降级，不阻断正文流；补断连仍释放忙锁单测 1 例。
- `resolver-audit.ts`：忙锁回调记 `scheduler.busy`（成败 + 耗时 + payload.busy）。
- `bridge-events.ts`：`openedEmitted` 单 turn 去重双 opened；补去重单测 1 例。
- `facade/openai.ts`：error 帧 `error` 对象在 `retryAfterSeconds` 正有限时附带 `retry_after`；补单测 1 例（`POOL_QUEUE_FULL` → `code` + `retry_after=30`）。
- `facade/openai.ts` + `config.loader.ts` + `facade.controller.ts`：新增 `facade.toolCallMode: passthrough | suppress`（默认 passthrough）。suppress 不外显 `delta.tool_calls`、抑制 `tool.result` 空帧、`finish_reason` 归一 `stop`，工具引擎内部照常执行；可选 `annotateSuppressedTools` 末尾轻量提示。`config/test.yaml` 门户环境设 suppress，local 保持 passthrough。补单测：suppress 无 tool_calls 帧 / content 完整 / finish=stop / `[DONE]`，passthrough 既有用例不回退；配置默认/overlay/非法值 3 例。

### 5.4 如实记录的对端缺陷与观察项（未改对应代码）

- 夹具分发：暖池重建后 0/8 Pod 内置 `/tmp/x.txt`，落点不可控时工具结果 not found（§三.2）；属镜像/初始化下发侧，本轮未改 `deploy/**` / 镜像。
- 桥语义：显式新 id 按续接处理、无磁盘会话即报 `session does not exist`；平台侧已按契约规避（新建省略 id），桥侧是否应在 open 时预建磁盘会话由镜像线评估。
- 元信息冗余：双 `session.opened` 已在归一层单 turn 去重（§三.5）；会话级 opened 频次待门面消费约定确认。
- 调度器健壮性观察：VM DiskPressure 期间首次 reconcile 阻塞在 listen 之前，liveness 1s 超时杀重启（exit 137），Evicted Pod 堆积 4000+；GC stale Failed Pod + 压力解除后自动恢复 8/8。只读核对放大因素：k8s client 请求无超时、list 未按 phase 过滤、`ensurePodService` 逐 Pod 列 Service（N+1）、初始 reconcile 应异步化不拖住 listen。未改 `packages/scheduler/**`。
- 次要字段：`tool.result.name` 桥侧未回传、归一后留空；facade HTTP 审计行未挂平台内部 sessionId。
- 适配器调用形态反馈：allocate 每次 open 1 次、release 每次 close 1 次，busy 每次 turn 开始/结束各 1 次（`busy:true`/`busy:false`），无轮询/重试/心跳；facade 短会话成对 allocate+release；release/busy 404 幂等、失败降级不阻断主流程。泄漏窗口：allocate 后桥 `/v1/sessions` 创建失败时句柄未登记、不会触发 close/release，实例只能等调度器 TTL 兜底，建议调度线确认 TTL 策略。
- 门户工具调用边界（LibreChat 侧行为，未改其源码）：门户把 custom endpoint 响应里的 `tool_calls` 当本地工具调用，拿工具名查自己的 `ToolService.js` 工具表；引擎内部工具（`bash`/`read`）不在表内即报 `Tool "bash" not found` 并重试。适配器侧以 `facade.toolCallMode=suppress` 规避：门户环境不外显 tool_calls，工具在引擎侧闭环；API/Agent 直连仍用 passthrough。
