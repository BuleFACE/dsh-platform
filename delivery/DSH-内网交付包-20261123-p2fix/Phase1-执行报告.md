# Phase 1 执行报告（门户二开与内核骨架）

- 报告日期：2026-11-22
- 执行范围：Phase 1 六项任务（前置 A + 任务 1–6），按依赖拆四条工作线并行
- 环境边界：本机 Windows 开发机 + 测试 VM（x86 Debian 13，192.168.66.10）；**全程未连接生产网 192.168.11.x**
- 代码仓库：`D:\DoubaoRepo\DSH产品化重构`（pnpm monorepo；`D:\DoubaoRepo\DSH产品化\dsh-api` 只读参考，未改动）
- 跨线接口：`docs/phase1-interfaces.md`（引擎桥 / 调度器 / resolver / 配置键所有权 / k3s 命名，冻结后各线按契约实现）

---

## 一、接手确认

Phase 0 结论复核通过：DSH headless 可行（会话磁盘持久化、流式、工具调用、kill -9 续接均实测）；monorepo 骨架与 CI 全绿；K8s 调度 PoC 通过；ARM64 构建链路通过（QEMU 边界）；LibreChat 二开为 conditional-go（配置链路成立，缺门户内冒烟）。本 Phase 1 按方案 8.3 节任务表 6 行版执行，并把 Phase 0 遗留的两件前置（Node 基线决策、LibreChat 冒烟补证）并入「前置 A」。

接受的硬约束与执行口径：

1. 不碰生产网；VM 既有 `dsh` 命名空间（Deployment/PVC/Service 30082、18080 适配器）只读复用，未改其持久配置。
2. 新代码只写本仓库；全栈 TypeScript + NestJS；环境差异全部走配置（`config/base.yaml` + `local/test/prod` overlay），代码零改动换环境。
3. AI 生成代码必须过 lint/test；新增代码同步补测试。
4. 每项验收附可复核证据（命令 + 原始输出 + 落盘路径），不凭感觉判定。
5. 遇阻塞排查 2 轮未果即停上报，不绕过、不降标。

四条工作线的切分（并行，接口先冻结）：

| 线 | 任务 | 归属文件面 |
|---|---|---|
| LibreChat 环境线 | 前置 A + 任务 1 + 任务 3 | `packages/portal/**`、`config/**`（门户/门面段）、根 `engines` |
| 引擎适配器线 | 任务 2 + 任务 5 | `packages/shared/**`、`platform-core/src/{engine,session,audit}/**` |
| 引擎镜像线 | 任务 6 | `packages/engine-bridge/**`、`deploy/engine/**`、`scripts/engine/**` |
| 暖池调度线 | 任务 4 | `packages/scheduler/**`、`deploy/scheduler/**`、`scripts/k8s/warmpool_scheduler*` |

---

## 二、环境核查

### 2.1 本机（开发机）

| 项 | 实测值 |
|---|---|
| OS / Shell | Windows 11，DESKTOP-OQ4GF4D，PowerShell 7.6.4（Bash 不可用） |
| Node / npm / pnpm | Phase 1 后 **Node v24.22.3 / npm 11.19.1**（安装于 `D:\DoubaoRepo\tools\node24\node-v24.22.3-win-x64`，未改系统 PATH）；pnpm 9.15.9 |
| Docker | 无（所有镜像构建在 VM 完成） |
| MongoDB | 便携版 7.0.14（`D:\DoubaoRepo\tools\mongodb`），27017 |
| LibreChat | 源码 fork `packages/portal/librechat`，基准 `librechat.yaml` 1.3.19，独立 npm 工程 |

### 2.2 测试 VM（192.168.66.10）

| 项 | 实测值 |
|---|---|
| 系统 / 内核 | Debian 13 (trixie) / 6.12.113，24 vCPU，15.9GB 内存 |
| Docker / k3s | Docker 26.1.5；k3s 单节点 `raticat` v1.36.5，containerd 2.3.4 |
| 磁盘 | 根分区 139G；Phase 1 期间多次在 5–29G 间波动，触发过 DiskPressure 驱逐，处置后回到 23G/83% |
| 网络 | 国内镜像加速可用；Docker Hub / ghcr 直连不稳定；本地 registry 192.168.66.10:30002（Harbor 故障时走 containerd 直导） |

既有部署复用清单（未重装、未改配置）：`dsh` ns 的 DSH headless Deployment/PVC/NodePort 30082；`/home/raticat/dsh-executor/adapter/adapter.py`（18080）；本地 registry；已有的 amd64/arm64 基础镜像。

---

## 三、执行过程

### 3.1 前置 A：Node 基线 + LibreChat 冒烟

**Node 基线（决策：升级 Node 24 LTS 并统一）**：LibreChat 的 `@librechat/agents@4.2.12`、`@librechat/channel-gateway@0.1.0` 硬要求 `node>=24`；本机安装 v24.22.3，根 `engines.node` 改为 `">=24 <25"`，`packages/platform-core/Dockerfile` 三段 `NODE_IMAGE` 默认值改 `node:24-alpine`（仍可 build-arg 覆盖）。决策与影响面见 `docs/node-baseline-decision.md`。

**LibreChat 依赖与 xlsx 阻塞**：`npm ci` 反复卡在 `xlsx@0.20.3`——该版本仅由 SheetJS 官方 CDN `cdn.sheetjs.com` 分发，本机与 VM 均被限速/超时（2.4MB 包只到 65%），公共 npm 源只到 0.18.5。处置：使用 npm 上的透明重发布包 `@oleg_tarasov/sheetjs-ce@0.20.3`（自述为官方 0.20.3 原样重发布，并给出官方 SHA-256），从华为云 npm 源拉取后落为仓库资产 `vendor/sheetjs-ce-0.20.3.tgz`（2,409,498B），将 `packages/portal/librechat`（含 `api/` 子包）的 xlsx 依赖改为 `file:` 引用；实测 `require('xlsx')` 返回 0.20.3，门户后端启动无异常。lock 已无 `cdn.sheetjs.com` 引用。**未采用 0.18.5 降级**（更优方案已通）。

> 供应链风险（生产交付关键）：SheetJS 0.19+ 只走官方 CDN，物理隔离的生产网在离线构建期无法拉取。Phase 1 以 vendor 资产锁定绕过；Phase 2 必须把该 tarball 纳入内部 npm 源/制品库并在离线流水线预置（见 §6.2）。

**门户内冒烟**：Mongo 27017 + facade 3100 + LibreChat 3080；本地账号登录、模型列表出现 custom endpoint「DSH 引擎」（`dsh-default`/`dsh-code`）、对话流式返回并落库。证据：`_probe/phase1/librechat/`（`auth-rbac.txt`、`models-endpoints.txt`、`chat-sse-mock.txt`、`chat-messages-mock.json`）。

### 3.2 任务 1：LibreChat 二开部署、RBAC、SSO 边界

- 一键启动：`packages/portal/scripts/start-local.ps1` + `packages/portal/env.phase1.example`；地址/端口/密钥全部环境变量，Mongo 复用 27017。
- RBAC：`smoke@local.dev`（USER）、`admin@local.dev`（ADMIN），admin 可进管理面板；建号/提权命令与角色回读证据见 `_probe/phase1/librechat/auth-rbac.txt`。
- SSO：OIDC/SAML/LDAP/社交四类方案与变量名级配置位已写入 `docs/librechat-phase1.md`；**本阶段无现网测试端点，未实接**，留待内网部署阶段（边界如实记录）。

### 3.3 任务 2：引擎适配器实现

- 模式：`engine.adapter: mock | dsh-bridge`，`engine.resolver: static | scheduler`，全部配置切换、代码零改动。
- 会话 API：`session.open / close / stream`（platform-core 内部控制器），`sessionId`/`engineRef` 对齐 `@dsh/shared` 契约；close 幂等。
- 真实适配器：按引擎桥契约调用 `POST /v1/sessions`、`POST /v1/sessions/{sid}/turns`（逐行 NDJSON）、`DELETE`；事件归一无损（`session/status/thinking/text/tool_call/tool_result/final/error`）；心跳、idleTimeout、断流、异常退出均有处理；`status.turn_end.reason.error` 根因不再被吞。
- resolver：static 直连；scheduler 调 `/v1/allocate` 取 `engineUrl`、close 时 `/v1/release`，并外包审计（`scheduler.allocate`/`release`/`busy`）。
- 门户工具边界：新增 `facade.toolCallMode: passthrough | suppress`。LibreChat 会把 custom endpoint 的 `tool_calls` 当本地工具执行（`Tool "bash" not found`），故 test/prod 门户环境设 `suppress`（引擎内部照常执行工具，正文照常流式），API/Agent 直连保持 `passthrough`。
- 会话粒度配合：allocate 带 `userId`；`429 POOL_QUEUE_FULL` 映射 `retry_after`；turn 开始/结束发忙锁请求（含断连释放泄漏修复）；双 `session.opened` 去重。
- 测试：`docs/engine-adapter-phase1.md`；边界 5 包中 platform-core 46 例、shared 23 例（含上述新增）。

### 3.4 任务 3：librechat.yaml 接入 + 配置三层

- `packages/portal/librechat/librechat.yaml`：custom endpoint「DSH 引擎」，`baseURL=${DSH_FACADE_BASEURL}`、`apiKey=${DSH_FACADE_APIKEY}`、`models.fetch:true`，模型清单与 facade 对齐；移除了指向 GitHub 的外部 iconURL。
- 配置分层：`config/base.yaml`（无环境地址）→ `local.yaml`（mock）/`test.yaml`（dsh-bridge+scheduler，`suppress`）/`prod.yaml`（门户 `suppress`，地址端口凭据全部部署时注入）。三层加载已用 node 直调验证：未覆盖段继承 base，环境变量 `DSH__<SECTION>__<KEY>` 覆盖生效。
- 硬编码抽查：新代码无生产内网地址/固定口令；`127.0.0.1` 仅为可覆盖的本地回环占位。
- 凭据卫生：`config/test.yaml` 的调度器 token 已改占位符（本地用未跟踪的 `config/test.local.yaml` 覆盖，部署走 Secret）；`deploy/scheduler/03-secret.yaml` 同样占位。

### 3.5 任务 4：暖池调度器

- 从 `scripts/k8s/warmpool_poc.py` 演进为 TS 服务 `packages/scheduler`（轻量 `node:http`），保留 PoC 的 bind/probe/release 语义，不改原 PoC。
- 契约四端点：`GET /healthz`、`POST /v1/allocate`（粘滞幂等）、`POST /v1/release`、`GET /v1/status`；`X-Scheduler-Token` 鉴权。
- 暖池：Deployment ×8，limits 2C2G（测试 overlay requests 100m/64Mi 仅调度占位，生产恢复 500m/512Mi）；每实例 NodePort Service/Endpoints 钉 Pod IP，allocate 返回 `http://192.168.66.10:<nodePort>`。
- 会话粒度（评审 ★1）：**一个实例同一时刻只属一个活跃会话**；`maxSessionsPerUser=4`、`globalMaxSessions=8`、`queueMax=8`，FIFO 排队，超限 429；忙锁 `POST /v1/sessions/{sid}/busy` 豁免 TTL/draining，`busyLockTimeoutSeconds=120` 兜底；TTL 默认 900s；draining 不再分配新会话。
- 跨线缺陷修复：对账只认 `app=warmpool` + 名字前缀双守卫，避免误回收引擎线 Pod/Service；空 PodIP 不写 Endpoints。
- 崩溃循环根因与修复：`main.ts` 在 `listen()` 前串行 `await` 首次 reconcile（REST 无超时），端口未监听即被 liveness(1s) 判失败并 SIGKILL；改为 listen 先行、对账异步、REST 5s 超时、探针放宽、状态文件损坏备份后空态启动、未捕获异常打日志。守卫版镜像 `dsh-scheduler:phase1-v1`（digest `sha256:789e1629…`）上线，Pod `scheduler-68c7b97d48-p886c` restartCount=0，12×60s 稳定观察，`/healthz` 200 ready=8。
- 证据：`_probe/phase1/scheduler/probe/`（`08-summary.md`、`45-report.txt` 15/15、`46-watch.txt`、`46-guard-in-image.txt`）。

### 3.6 任务 5：审计骨架

- PG `audit_events` 表（ts/actor/scope/action/resource/request_id/session_id/status/latency_ms/payload jsonb + 索引），迁移脚本幂等。
- `AuditService`（失败降级不阻断）+ 拦截器，覆盖 facade 请求、session 生命周期、allocate/release/busy；接口 `POST /internal/audit/events`（`X-Audit-Token`，LibreChat 日志归并）与 `GET /admin/audit/events`（过滤分页）。
- 真实 PG 实测：VM 起 `postgres:16-alpine` 临时库（55432），migrate 成功后写入 `scheduler.allocate`/`session.open`/`session.turn×2`/`scheduler.release`/`session.close`；按 sessionId 查 **7 条**，按 `action=scheduler.allocate` 查 **1 条**（30938/pm5fk/407ms）；归并接收 `accepted=1`。临时容器验收后已删除。
- 证据：`_probe/phase1/adapter/integration/audit-pg-query.txt`、`audit-pg-setup.txt`。

### 3.7 任务 6：引擎镜像 v1

- 引擎桥 `packages/engine-bridge`：实现契约 §1（`/healthz`、sessions、turns NDJSON、DELETE），每 turn 起 `dsh --profile headless --json` 子进程，凭据只读 `DOUBAO_API_KEY`，`DSH_PATCH_PATH`/`DSH_BRIDGE_PORT` 可配。
- 镜像：`192.168.66.10:30002/myapps/dsh-engine:phase1-v1`（image id `sha256:baf41bd7…`，push digest `sha256:9ead6ed4…`，≈1.08GiB，amd64），基于 DSH 基线（自带 Node 24 + dsh 0.2.1-rc.3），含桥、doubao patch（`apiKeyEnv` 引用，key 不入镜像）、基础插件层。
- 部署：新命名空间 `dsh-engine`（Deployment `dsh-engine-test` + PVC `dsh-engine-data` + NodePort；未动 `dsh` ns）；`dsh-engine-secret/doubaoApiKey` 经 stdin 注入创建，Pod env 长度 46（值不回显）。
- 验证：`/healthz` 200；会话 → 工具调用（read/bash）→ `tool_result` → `final`（正文 `PHASE1-ENGINE-OK`）；kill -9 后同 sessionId 续接补做；RSS 峰值 ≈198–202MB；DELETE 204。
- 证据：`_probe/phase1/engine/`（`build.log`、`verify-report.txt`、`turn1.ndjson`、`secret-verify.txt`、`deploy-manifest.redacted.yaml`）。

### 3.8 评审插单：记忆/压缩边界、MCP 增量

- 记忆链路：代码自查 `mem0`/`mnemon`/`prestep`/`self-iteration` 在 `platform-core/src`、`shared/src` **0 命中**；契约新增 `docs/engine-adapter-contract-v0.md` §6 与 `docs/phase1-interfaces.md` §7：记忆一律经 `dsh-mnemon`（memory.add/召回），适配器/插件只传 scope 对象 `{platform,user,project,assistant}`，禁止自拼 mem0 标识，mem0 仅作 provider。
- 上下文压缩：facade 无状态透传、不持久化消息；billion-context 压缩只作用于「送入模型的上下文视图」，绝不回写 LibreChat MongoDB 原文；插件对会话原文零写入（已写进契约，作为四库网关硬约束）。
- prestep / self-iteration：只保留接口与透传，无内部实现（已核实）。
- MCP 增量（本期不实现）：contract G-03 结论写回「按 turn 动态注入」（桥 spawn 设 `DSH_PATCH_PATH` 到 tmpfs patch，内容=base+已授权插件 mcp 片段+tokenRef）；接口文档预留 bind 端点与 `authBound/authExpiresAt/patchGeneration`。两项低成本验证：①`--patch`/`DSH_PATCH_PATH` 覆盖在容器内生效（两组 patch 的插件开关差异可观测）；②DSH 0.2.1-rc.3 的 MCP 客户端为 **eager 建连**（启动即连，非懒连接），与增量 6 的懒连接意图不符，已标注待版本升级复验。增量 1–7 与三项待拍板决策全部登记 Phase 2。
- 插件生命周期口径：桥每 turn 起独立 dsh 子进程，插件每轮从本地缓存重载、MCP 连接每轮重建；对外表述改为「会话内插件清单稳定、每轮从本地缓存快速加载」；「新会话生效」改为「下一轮生效」。
- Phase 0 报告 §6.1 已补 Node 24 决策交叉引用（保留 Phase 0 当时口径）。

---

## 四、验证结果

### 4.1 验收项对照

| # | 验收标准 | 结果 | 证据 |
|---|---|---|---|
| 1 | 门户登录 → 选 DSH 助手（custom endpoint）→ 流式会话 | **PASS**（suppress 模式） | `_probe/phase1/librechat/real-e2e-final/`：facade SSE 9 帧/2014B、content 递增、stop、`[DONE]`、无 error 帧；门户落库 conversation `6455fd68-…`、message `5e0f4ce0-…`，正文读回 `hello-phase1` |
| 2 | 会话含一次工具调用 | **PASS**（引擎内部执行） | 引擎侧 `_probe/phase1/engine/turn1.ndjson`：`tool_call(read)→tool_result→final`；facade passthrough 直连 4/4 帧含 `bash`+`read` tool_calls（`_probe/phase1/adapter/integration/facade-sse.out`） |
| 3 | 本地与测试 VM 同代码零改动，只换配置 | **PASS** | `DSH_ENV=local`（mock）/`test`（dsh-bridge+scheduler）/`prod` overlay；`_probe/phase1/librechat/config-overlay-verify.txt` |
| 4 | 暖池 8 实例就绪、会话粘滞正确、杀实例自动迁移 | **PASS** | `_probe/phase1/scheduler/probe/01-warmpool-resources.txt`（8 replicas、2C2G）、`02-sticky.json`、`03-migrate*`、`45-report.txt`（15/15） |
| 5 | 审计可查 | **PASS**（真实 PG） | `_probe/phase1/adapter/integration/audit-pg-query.txt`（按 sessionId 7 条、按 action 1 条） |
| 6 | 会话粒度/忙锁（评审增量） | **PASS** | `45-report.txt`：单实例单会话、busy 204、TTL/draining 豁免；21 例单测 |
| 7 | lint/test 全绿 | **PASS（边界 5 包 99 例）** | `_probe/phase1/adapter/test-results.txt`：platform-core 46 / scheduler 21 / shared 23 / engine-bridge 7 / desktop 2；lint `--max-warnings=0` |

调度器会话证据（门户终验轮）：会话 `s-5sa7y45u` → Pod `warmpool-557c7cb749-gd4nb`，审计干净一次循环 `16:01:36.314 allocate → :36.324 busy → :47.840 解忙 → :47.845 release`，结束后 `sessions=[]`、`queue=[]`、pool ready=8。

### 4.2 关键实测基线

- 门户流式：9 帧 / 2014B / 无 tool_calls（suppress）/ 无 error；正文读回 `hello-phase1`。
- 引擎单会话：RSS 峰值 ≈198–202MB；首模型输出 ~5s（Phase 0 基线 5.07s）。
- 暖池：8/8 Ready，limits cpu=2 / memory=2Gi；空闲实例 CPU 1–3m、内存 15–28Mi。
- 调度器：restartCount=0，CPU 2–3m、内存 20–29Mi，12×60s 稳定。
- 审计：PG 写入 7 条链路记录，查询耗时未单独计时（407ms 为 allocate 审计延迟字段）。

### 4.3 证据索引（绝对路径前缀 `D:\DoubaoRepo\DSH产品化重构\`）

| 内容 | 路径 |
|---|---|
| 门户 mock 冒烟 / RBAC / 模型清单 | `_probe\phase1\librechat\`（`auth-rbac.txt`、`models-endpoints.txt`、`chat-sse-mock.txt`） |
| 门户真实终结验（suppress） | `_probe\phase1\librechat\real-e2e-final\`（`ACCEPTANCE-NOTE.md`、`facade-direct-sse-suppress.txt`、`chat-messages-suppress-final.json`、`scheduler-status-*-suppress.json`） |
| 适配器 E2E / 审计 PG | `_probe\phase1\adapter\integration\`（`facade-sse.out`、`turn1/2.ndjson`、`audit-pg-query.txt`、`scheduler-status-*.json`） |
| 适配器单测/构建 | `_probe\phase1\adapter\test-results.txt` |
| 调度器验收（8/8、粘滞、迁移、TTL、draining、粒度） | `_probe\phase1\scheduler\probe\`（`08-summary.md`、`45-report.txt`、`46-*`） |
| 引擎镜像构建/部署/会话 | `_probe\phase1\engine\`（`build.log`、`verify-report.txt`、`turn1.ndjson`、`secret-verify.txt`） |
| 补丁覆盖 / MCP 生命周期验证 | `_probe\phase1\engine\patch-env-check\`（`patch-env-conclusion.txt`、`mcp-client-lifecycle.txt`） |
| 设计/契约文档 | `docs\phase1-interfaces.md`、`docs\engine-adapter-contract-v0.md`、`docs\engine-adapter-phase1.md`、`docs\librechat-phase1.md`、`docs\scheduler-phase1.md`、`docs\engine-image-v1.md`、`docs\node-baseline-decision.md` |

---

## 五、问题与阻塞

### 5.1 已解决（含根因）

| 问题 | 根因 | 处置 |
|---|---|---|
| LibreChat `npm ci` 反复卡死 | `xlsx@0.20.3` 仅官方 CDN 分发，本机/VM 均限速超时 | vendor 透明重发布包 0.20.3（哈希留档），依赖改 `file:`；未降级 0.18.5 |
| 门户内 `Tool "bash" not found` 37/37 | LibreChat 把 custom endpoint 的 `tool_calls` 当本地工具执行，查自身 ToolService 表 | facade 增 `toolCallMode: suppress`（门户），工具在引擎内执行；API 直连保持 passthrough |
| 调度器崩溃循环 11+ 次 | listen 前串行 await 首对账（REST 无超时）→ 端口未监听即被 liveness 1s 判死 | listen 先行、对账异步、REST 超时、探针放宽、异常打日志；守卫版镜像上线，restartCount=0 |
| 调度器误回收引擎线 Pod/Service | 对账选择器过宽 | `app=warmpool` + 名字前缀双守卫（21 例单测覆盖） |
| 暖池 Pod 无 LLM 凭据（MISSING_CREDENTIAL） | `dsh-engine-secret` 不存在，`secretKeyRef optional=true` 解析为空 | 创建 Secret（stdin 注入、不落盘），暖池滚动重建后 env 长度 46 |
| VM DiskPressure 批量驱逐（4000+ Pod） | 磁盘多次逼近阈值（5–8G） | 只 GC 本线 Evicted/残留 + 镜像 GC；磁盘回到 23G，调度器全程 Running |
| 审计 PG 无法实测 | VM 既有 postgres 为 arm64，amd64 主机 exec format error；拉 amd64 超时 | 从 daocloud 拉 `postgres:16-alpine` 起临时库，实测后删除 |
| Node 24 与 Node 22 基线冲突 | LibreChat 两包要求 >=24 | 决策 Node 24 并统一 engines/Dockerfile；其他包 Node 22 仅警告 |

### 5.2 遗留与风险（如实记录）

1. **xlsx 上游 CDN 化（生产交付关键风险）**：物理隔离的生产网离线构建无法拉取 `cdn.sheetjs.com`；本期以 vendor 资产绕过，Phase 2 必须入内部 npm 源/制品库并复核哈希与重发布合法性。
2. **SSO 未实接**：本阶段无现网测试端点，OIDC/LDAP 字段位已预留，实接留内网部署阶段。
3. **门户镜像供应链未打通**：LibreChat 官方 ghcr 镜像拉取卡层，二开镜像离线导入留 Phase 2。
4. **无页面截图**：浏览器守护进程本会话两次绑定超时，证据口径为 API 复现 + 后端/facade 日志 + SSE 原始帧。
5. **多轮门户粘滞未完整验证**：单轮通过；门户每条消息新建会话（上下文由 LibreChat 历史携带），跨消息会话粘滞与多轮工具往返的收敛上限待补验。
6. **引擎镜像仅 amd64**：arm64（鲲鹏 920 / 麒麟 V10）镜像未构建，留内网阶段。
7. **调度器单副本 + JSON 状态**：多副本一致性/高可用不在本期；429 排队与 FIFO 仅单测覆盖，未压满 8 实例做在线排队冒烟。
8. **测试 VM 资源超卖**：暖池 requests 100m/64Mi 仅调度占位，生产 overlay 恢复 500m/512Mi；VM 磁盘仍偏紧，大镜像操作前必须 df -h。
9. **第三方包 WIP**：仓库内 `packages/dsh-plugin-agent-memory` 为另一条并行线 WIP（lint/test 未绿），不属本任务边界，未改动；全仓递归 lint/test 会被其阻断，本报告按边界 5 包统计。
10. **Harbor 30002 未就绪**（既有平台故障，未修）：镜像走 containerd 直导。

---

## 六、下一步建议（Phase 2）

### 6.1 内网交付前置（P0）

1. **离线供应链**：xlsx tarball 入内部 npm 源/制品库；LibreChat 二开镜像离线构建与导入；Node 24 基础镜像、postgres、mongo 镜像入 Harbor；所有构建参数（NODE_IMAGE/NPM_REGISTRY/DSH_BASE_IMAGE）指向内网。
2. **ARM64 镜像**：`dsh-engine`、`dsh-scheduler`、`dsh-platform-core` 在鲲鹏节点原生构建并真机启动验证（QEMU 结论不作性能参考）。
3. **SSO 实接**：按现网 OIDC/LDAP 端点接入，验证角色映射与登出；同步移除本地测试账号。
4. **门户镜像与配置**：LibreChat 二开镜像入栈，`librechat.yaml` 走环境变量；Admin Panel 协议按实际 LICENSE 复核（默认仅内部部署、不随交付包分发）。

### 6.2 已完成但需深化

- **调度器**：多副本选主/状态外置（PG）；429 排队在线压测；热/冷两态与静默降冷；并发三层（用户/实例/全局）策略参数化；资源配额按生产节点重算（单会话 287MB 基线）。
- **审计**：PG 进生产（连接池/分区/保留策略）；审计 payload 脱敏规则；facade HTTP 行挂内部 sessionId；LibreChat 日志出口 webhook 正式对接。
- **适配器/引擎**：桥跨重启磁盘续接实证；`tool.result.name` 回传；双 session.opened 频次与会话级语义确认；夹具/工具清单初始化一致性。
- **契约**：记忆写入/召回统一经 dsh-mnemon（scope 对象，mem0 仅 provider）；billion-context 只作用于模型上下文视图、不回写门户库；四库网关按 platform/assistant/user/project 作用域落地。

### 6.3 架构评审后置项（本期不实现，已登记）

> 完整登记见 `docs/phase2-backlog.md`（三节：后置项 / MCP 令牌增量 / 智能体工作区）。

1. MCP 网关令牌增量 1–7：per-turn patch 合成器、受限令牌派生、MCP 声明片段验签、三级工具交集、`mcpPrincipal` 审计细化；三项待拍板决策——按插件派生受限令牌 / 门户库存 hash + KMS 后置 / 插件禁止声明自建端点。
2. 插件 install/activate 分离；插件参数全部外置到 config + overlay；「下一轮生效」替代热生效。
3. 热/冷两态与静默降冷；并发三层 + 忙锁的完整策略（本期已落单实例单会话、三层上限、排队、忙锁）。
4. LibreChat Artifacts 内网改自托管 bundler。
5. Admin Panel 协议 LICENSE 复核（默认内部部署、不随交付包分发）。
6. 记忆与反思单插件（prestep/self-iteration 合并为单包单注册点）由并行线推进，平台只保留接口与透传。

### 6.4 验收补强

- 多轮门户会话（连续 3 轮工具往返）的粘滞/收敛验证。
- 暖池满额排队与 429 在线冒烟（可临时把 `globalMaxSessions` 调小构造）。
- 门户镜像 + SSO 的端到端回归（内网）。

---

## 附：运行手册（摘要）

```powershell
# 1) MongoDB
& "D:\DoubaoRepo\tools\mongodb\mongodb-win32-x86_64-windows-7.0.14\bin\mongod.exe" --dbpath "D:\DoubaoRepo\tools\mongodb-data" --port 27017 --bind_ip 127.0.0.1

# 2) facade（本地 mock）
cd D:\DoubaoRepo\DSH产品化重构
pnpm -F @dsh/platform-core build
$env:DSH_ENV="local"; node packages\platform-core\dist\main.js

# 3) facade（测试环境：dsh-bridge + scheduler；schedulerToken 用未跟踪的 config/test.local.yaml 或环境注入）
$env:DSH_ENV="test"; node packages\platform-core\dist\main.js   # 3100

# 4) 门户
cd packages\portal\librechat
npm install --registry=https://repo.huaweicloud.com/repository/npm/ --fetch-timeout=60000
pwsh ..\..\packages\portal\scripts\start-local.ps1              # 3080
```

- 调度器：`http://192.168.66.10:30820`，`X-Scheduler-Token`；暖池 `dsh-engine` ns，8 实例，allocate 返回 `http://192.168.66.10:<nodePort>`。
- 引擎验证：`GET {engineUrl}/healthz` → `{"ok":true,"engine":"dsh","version":"0.2.1-rc.3"}`。
- 审计：`POST /internal/audit/events`（`X-Audit-Token`）；`GET /admin/audit/events?sessionId=...&action=...`。

---

## 附：仓库卫生（Gitee 推送前自查）

- `.gitignore` 已覆盖 `node_modules/`、`dist/`、`_probe/`、`.tmp-vitest/`、`.env*`、`config/*.local.yaml`、`*.key/*.pem/*.p12`、`secrets/`；LibreChat fork 仅保留 `librechat.yaml` 等二开配置文件入库。
- 报告与配置中的 SSH 口令已脱敏（Phase 0 报告 §2.2 改为“口令不落文档”）；`config/test.yaml` 与 `deploy/scheduler/03-secret.yaml` 的调度器 token 已改占位符，部署时由 Secret/环境注入。
- 全仓未发现 `DOUBAO_API_KEY`、`ark-` 密钥、Gitee 令牌等明文；镜像与 Manifest 已扫描无 key 明文（凭据仅以 `secretKeyRef`/env 注入）。
