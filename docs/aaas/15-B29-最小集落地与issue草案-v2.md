# B29 最小集落地方案与 issue 草案（v2）

> 定位：把《智原生组织管家体系技术实现方案》§17 的第一步（身份与授权）与第二步（管家通道与事件机制）压成一个可在物理隔离内网部署、可演示的最小集。不做前端、不做数字员工、不做跨组织协同与审批。
> 入口只有两个：Agent CLI 与 Python SDK（纯标准库，零 wheels）。
> v2 相对 v1 的变化：按 `docs/reviews/B29-启动材料评审-v1.md`（下称"评审"）逐条修订——5 条阻塞项全部改掉，13 条 issue 重拆为 62 条子 issue，新增 I-00 协议垫片前置，工期改按实况重估。
> 评审对象是 v1；本文件是**待派版本**，v1 保留作对照，不覆盖。

---

## 0. 一句话结论

platform-core 新增 **identity / org / butler** 三个模块；管家执行走既有的 **headless + patch** 通道（真实模型 + MCP bind，30180 门户正在用这条），**不走** `agentPreset` 通道（那是 stub 模型、无 MCP 工具）；ticker 与管家 runtime 都进 **platform-core 进程**，不新增镜像、不碰 scheduler；组织事件用**独立领域信封** `OrgEvent`，不动 canonical。

派工之前必须先过 **I-00**：协议垫片 `ark-messages-shim.mjs` 目前把工具面整个丢了，不修它，任何"管家真的干活"都演不出来。

---

## 1. 边界

**做**

- 身份：人类身份接驳（门户当外部 IdP）+ 智能体服务账号（含责任人绑定）
- 登录：CLI 直连门户后端 `/api/auth/login|refresh`；`/v1/auth/exchange` 换 5 分钟 assertion；服务凭据换 12 小时令牌；吊销 epoch
- 工具注入：预设 `mcp[]` → `SignedFragment` → `/bind`；**管家工具 MCP**（task / org / schedule）由 platform-core 自带 `/mcp` 端点提供
- 预设：能力模板（`{systemPrompt, model, mcp[]}`）+ 组织配置包，两者解耦，合成后随 `SessionOpenRequest` + `/bind` 下发
- 会话：归属三元组（主体类型、主体标识、执行器）+ 列表 + 续接
- 事件：`ORG_EVENTS` 独立 stream、`OrgEvent` 信封、幂等消费
- 调度：ticker 只产生事件，不直接驱动智能体
- 运行时：管家是 platform-core 进程内模块（订阅 → 唤醒 → 跑一轮 → 休眠），每次唤醒落 `wake_log`
- 任务：三态（created / in_progress / done）+ `due_at`
- 交付：Python SDK（薄客户端）、CLI、演示脚本

**不做**

- 前端 / 看板 / 消息中心
- 数字员工（执行层只到人类与管家自身）
- 跨组织 A2A、协同网关、能力卡
- 三级审批规则引擎、四级审计追溯链
- 画像派活、四库组织维度检索
- 持久工作区 / 每（主体, 执行器）一个 home（`home_id` 列预留可空）
- 插件注册表与包体分发（只保留注入链）
- 账号管理写操作（门户 fork 的 `/api/admin/users` 只有两个 GET，无 POST/PUT/DELETE）
- 预设不可变版本链、`preset push` 静态检查工具、凭据 rotate
- SDK 的 `defineButler`、headless 门户镜像、预设 ConfigMap 分发
- OBO 委派、内网 IM 接入
- Verdaccio 预设分发

---

## 2. 可直接复用的既有资产

| 资产 | 位置 | 现状（实查） | 本轮怎么用 |
|---|---|---|---|
| 门户认证后端 | `librechat-dsh/api` | 人类账号、密码、角色、封禁齐备；`/api/auth/login` 挂 same-origin 守卫，无 `Origin` 且无 `Sec-Fetch-Site` 时放行；`/api/auth/refresh` 是 httpOnly cookie、**每次刷新轮换**；access JWT 为 **HS256 对称签名、无 JWKS**，claims 只有 `id/username/provider/email/issuedAtMs`，无 role/org | 当外部 IdP；全部调用收在 `identity/portal-auth.adapter.ts` 一个文件里；用 `GET /api/user` 反查用户体补 org/角色 |
| 会话绑定 | `platform-core/src/session/session-binding.ts:63-74`；`session.service.ts:72,160`；`c7/authorizer.ts:63-74` | **open/close 写绑定、C7 读绑定已接线**（env 门控、best-effort）；字段有 `orgId/userId`，缺 `principal_type/principal_id/executor_id/home_id`；`shardKey()` 全仓零命中，是新建抽象，实际归属键落点 8 处 | I01–I08 按其上加维并新建归属键构造器；头注"未接入"是陈旧注释，顺手改 |
| 门面 SSE | `shared/src/facade/openai.ts` | 已通，`/v1/chat/completions` 流式 + 断连中止；`toolCallMode=suppress` 时不下发 `delta.tool_calls` | CLI/SDK 的会话读写走它；**接入必须先加 assertion 守卫**（现只认 `Bearer <facade.apiKey>`，principal 由 key 哈希派生） |
| C7 AG-UI 投影 | `platform-core/src/c7` | snapshot/delta/stream 齐备，cursor/sequence 双坐标；store 纯内存靠 replay 重建；**单 org 配置** `c7.orgId`，viewer 主体硬编码 `user` | trace 直接复用；两组织演示前必须去单 org 硬编码（I47） |
| 执行通道 | `platform-core → engine-bridge → DSH` | headless + patch 通道（真实模型 + MCP bind）在 30180 门户跑通；`agentPreset` 通道是 stub 模型、无 MCP、preset 分支不带 `--patch`（`preset.ts:166-171`、`runner.ts:710-722`） | 管家只走 headless + patch；`agentPreset` 保持 dormant |
| MCP 模块 | `platform-core/src/mcp` | 是绑定/签名/片段合成，**不是注册表**；bridge 按 `fragment.endpoint` 解析，不做 id 反查 | 注入链复用；解析必须在 platform-core 完成；绑定记录是会话级（key=sessionId） |
| 产物归档 | `platform-core/src/archive` | `listArtifacts` + 收尾帧附件可用 | 产物清单直接复用（emptyDir 产物） |
| 审计 | `platform-core/src/audit` | 会话 open/close/turn 已落；表按 `ts` 分区，主体只有 `actor` 字符串 + `scope` 枚举 | **不动表结构**：主体写进 payload JSONB，`actor` 写 `agent:agt_x` |
| 周期任务先例 | `platform-core/src/audit/audit-prune.scheduler.ts:34-47` | 已有受控 `setInterval` 写法 | ticker 照此实现，不引 `@nestjs/schedule` |

---

## 3. 各管理面怎么落

### 3.1 账号（人 + 服务）

- **人类账号：不新建，复用门户。** 只跑全量 portal 镜像（api + client 一起，见 3.2 的说明），账号、密码哈希、角色能力、封禁都在它既有的 Mongo 模型里。CLI **不做账号管理**：`/api/admin/users` 只有 GET 列表与搜索，PUT/DELETE 被注释、无 POST。演示账号用 `ALLOW_REGISTRATION=true` 自注册 + 一次性脚本赋角色；真要管理写操作，另开门户仓跨仓 issue，不进 B29。
- **服务账号：平台自建。** platform-core 两张小表：
  - `agent_identity`：`{agent_id(agt_+ULID), org_id, display_name, responsible_id(人类 uid，必填), status, created_at}`
  - `agent_credential`：`{credential_id, agent_id, secret_hash, status, expires_at}`，明文 secret 只在创建时返回一次；哈希用 `crypto.scrypt`，**禁用 argon2/bcrypt**（原生模块，ARM64 离线包风险）
- **接口**：`POST /v1/agents`、`GET /v1/agents?orgId=`。rotate 不做。
- **CLI**：`dsh agent register --org --name --responsible --preset`（落平台服务账号）。删掉 `dsh account ls|disable`。

### 3.2 登录

- **人类：CLI 直接调门户后端 `POST /api/auth/login`。** same-origin 守卫对"既无 `Origin` 也无 `Sec-Fetch-Site`"放行，CLI 天然通过；**CLI 不得主动带非白名单 `Origin`**。拿到门户 JWT 后：
  - `POST /v1/auth/exchange` 换 5 分钟平台 assertion，claims 带 `uid/org/epoch`。门户是 HS256 对称签名，platform-core 用共享 `JWT_SECRET` 验签，org 经 `org_config.members` 或 `GET /api/user` 反查。
  - 刷新沿用门户 `/api/auth/refresh`：httpOnly cookie、`sameSite=strict`、**每次刷新轮换，旧 cookie 复用 401**；SDK 必须 cookie jar 并在每次刷新后回写。
- **服务：平台自签。** `POST /v1/auth/token`（`agent_id` + `secret`）→ 12 小时令牌；吊销用 `revocation_epoch`，缓存 ≤30 秒。签名用 Node 内置 `crypto`（ES256 + kid），私钥只从 Secret 引用读。
- **统一汇合点**：两种令牌都落到 `Principal{type, id}`，后续鉴权只看它。
- **模式开关**：`AUTH_MODE = legacy | shadow | enforce`。**B29 发布值 `shadow`**——新 CLI 走 assertion，旧 facade key 路径保留，否则 30180 门户回归。
- **门户镜像口径**：不做"只跑 api 不挂前端"的 headless 镜像。api 启动同步读 `client/dist/index.html`，缺了直接崩；listen 后还要初始化 MCP/OAuth/迁移检查等，任一失败 `exit(1)`。直接用现网全量 portal 镜像。
- **CLI**：`dsh login`（凭据 + cookie 写 `~/.dsh/credentials.json`，0600）、`dsh whoami`、`dsh logout`。

### 3.3 工具注入（原"插件管理"）

- **不建注册表。** 只保留一条注入链：预设里的 `mcp[]` → platform-core 合成 `SignedFragment` → `/bind` → engine-bridge 按片段里的 endpoint 连。
- **管家工具 MCP**：platform-core 自带 `/mcp`（streamable-http，现有注入只支持这一种 transport + url），提供 `task.create/task.update/task.get`、`org.members`、`schedule.create`。这是演示路径 2/3/4 的命脉，v1 完全没有。
- **不做**：注册表 CRUD、`plugin:test` 握手、SBOM、市场索引、可见性。
- **CLI**：删掉 `dsh plugin *`。

### 3.4 Agent 预设与组织配置

- **最小子集**：
  - `preset`：`{id, name, org_id(null=平台通用), version, manifest(json), status(draft|published), published_at}`，**两态**，不做不可变版本链。
  - `manifest`：`systemPrompt`、`model`、`tools[]`、`mcp[]`、`skills[]`、`limits{maxTurns, timeoutSec, tokenBudget}`。
  - `org_config`：`{org_id, name, parent_org_id, responsibilities, members[], subscriptions[], schedules[]}`。
  - **合成规则**：运行时 = `preset(当前版本)` + `org_config(该组织)` → 合成结果 **`{systemPrompt, model, mcp[]}`**，随 `SessionOpenRequest.systemPrompt/model/metadata` 与 `/bind` 下发。**不经 `agentPreset` 通道**。
  - 预设文件里禁止出现组织名、人名、岗位名，否则加一个组织就要复制一份预设。
- **接口**：`POST /v1/presets`、`POST /v1/presets/:id/publish`、`GET /v1/presets?orgId=`、`GET|PUT /v1/orgs/:id/config`。
- **CLI**：`dsh preset init|push|ls`、`dsh org config set`。
- **SDK**：不做 `defineButler`；只做薄客户端。

### 3.5 会话管理

- **在已接线的 `session_binding` 上加维**：`{session_id, principal_type, principal_id, executor_id, org_id, agent_id, preset_version, home_id, state, last_seen_at, legacy_owner}`。
- **归属 = 所有者，不是调用者**：人与管家对话，会话归管家（`agent` + `butler:<org>`），人类是参与者。
- **执行器枚举**：登记 `butler:<org>`，必须是逻辑 id，不能是 Pod 名（重启即失忆）。
- 生命周期：`creating → active → suspended → terminated/expired`（沿用现状），管家的 `active` 不因空闲自动终止。
- **与暖池的划界（0 号门必须实测）**：scheduler 按 sessionId 分配、空闲 TTL 回收、忙锁有 TTL。管家会话若被套进这套口径会被回收。实测后二选一：给 scheduler 加 `pinned` 属性（0.5–1 人日，可选 issue），或管家会话走专用实例。
- **接口**：`GET /v1/sessions?ownerType=&ownerId=&orgId=&state=`、`GET /v1/sessions/:id`、`POST /v1/sessions/:id:suspend`；读写仍走门面 SSE。
- **CLI**：`dsh chat --agent <id>`（思考与正文分层）、`dsh session ls|resume|close`。

### 3.6 工作区（本轮不做）

- `home_id` 列保留可空，不加 PVC。现工作区按 sessionId 建在 emptyDir，产物清单走既有 `listArtifacts`，够演示。
- 持久 home、文件 API、归档打包全部后置。

---

## 4. 事件与管家（本轮主干）

### 4.1 事件域与信封

- 复用同一套 NATS JetStream，但**独立 stream** `ORG_EVENTS`：`max_age=7d`、`max_bytes`、`discard=old`。现有 `DSH_SESSIONS` 没有保留上限，本次一并补 `max_bytes`。
- Subject：`dsh.org.<orgId>.<domain>.<type>`，`domain ∈ business|org|task`。
- **信封用独立领域类型 `OrgEvent`**（新建 `packages/shared/src/org-events/`）：`event_id`、`type`、`org_id`、`domain`、`subject_ref`、`occurred_at`、`idempotency_key`、`causation_id`、`principal`。复用 `Principal` 与 ULID。
- **不扩 canonical envelope**：它的类型是闭集、`sessionId/runId/traceId/producer/writerEpoch` 强制必填，`org.morning` 这类事件会被校验直接拒；硬改要同步 `CANONICAL_EVENT_TYPES`、payload 白名单、AG-UI 投影、engine-bridge 内联副本四处。
- 消费语义：至少一次 + 幂等键去重（`processed_event` 表，按 `event_id`）。

### 4.2 ticker

- 落点：**platform-core `src/org/ticker/`**，不改进 `packages/scheduler`。scheduler 是 Pod 池调度器（键维度 sessionId、运行期零 NATS/PG、单副本 Recreate 单写），放进去要新增 nats/pg 依赖与配置，多副本还会双发。
- 实现：受控 `setInterval`（15s，对齐 `audit-prune.scheduler.ts`），扫 `schedule` 与 `task.due_at` 到期项 → 只发 `OrgEvent`，不直接调智能体。
- 手动触发：`POST /v1/ticker/fire`，演示不能等真实的 09:00。
- 管家"给自己排下次唤醒" = 写一条 `schedule`。

### 4.3 管家 runtime

- 形态：**platform-core 进程内模块**，`BUTLER_ENABLED` 门控；每 org 一个 durable consumer + **串行队列**。每组织独立 Deployment 留到内网规模化。
- 循环：事件到达 → 取该 org 的管家会话 → 开/续接一轮 → 跑 → 结果写回 → `ack` → 休眠。
- 每次唤醒写 `wake_log`：`{wake_id, org_id, trigger_event_id, started_at, ended_at, session_id, outcome}`。**没有这张表，演示时无法证明"它自己醒过"。**
- 三条硬约束：
  - **自身发出的事件不触发自己**（`producer=butler:<org>` 过滤），否则自唤醒循环。
  - **每小时唤醒上限 + 退避重试 + 死信**（`outcome=dead`）。
  - **工具副作用幂等**：工具侧以 `idempotency_key = trigger_event_id` 去重，防 `task.create` 重复执行。
- 失败：重试 N 次后进死信并写 `wake_log.outcome=dead`。

### 4.4 任务最小模型

- `task`：`{task_id, org_id, title, goal, acceptance, assignee_type(human|agent), assignee_id, status, due_at, created_by, created_at}`。
- 状态：**三态** `created → in_progress → done`；去掉 `parent_task_id` 与 rejected 回流。
- 同组织内派活；跨组织留字段不实现。

---

## 5. issue 清单与依赖

### 5.1 先决：I-00 协议垫片工具透传（新增，阻塞）

v1 及评审都没有这一条，是本轮实测发现的前置阻塞：

- **现象**：门户/"门面"发"创建 hello.py"，模型回"我先检查该文件是否已存在，然后用写文件工具创建它"后**整轮结束**，正文停在冒号。
- **根因**：`deploy/docker/ark-messages-shim.mjs` 只翻译思考与正文——请求侧把 `tools` 整个丢掉，响应侧忽略 `delta.tool_calls`、`stop_reason` 永远写 `end_turn`。
- **证据**：上游直连带 tools 返回 `finish_reason: tool_calls`；经垫片后引擎 `--profile headless --json` 原始输出零 `tool_call` 行、`turn_end / completed`；canonical 里没有 `tool.call.started`。
- **影响**：所有经 engine-bridge 的会话都没有工具面——门户、未来 CLI/SDK、管家、MCP bind 全在内。
- **估时**：0.5 人日（含单测），已在另一路并行实施。
- **规格**：见附录 A。验收并入 0 号门与 G2。

> 结论：**I-00 不通过，B29 的工具类演示一律不算数。**

### 5.2 62 条子 issue

按评审 §3 的 62 条执行（`docs/reviews/B29-启动材料评审-v1.md` §3，逐条含白名单三型、依赖、人日、备注）。**该表是本批 issue 的唯一来源**，本文件不复刻，避免双份漂移；派工时以它为准，编号 I01–I62。

| Epic | issue 区间 | 条数 | 人日 | 落点（所有权互斥） |
|---|---|---|---|---|
| E1 身份与绑定 | I01–I08 | 8 | 3.1 | `platform-core/src/session/**`、`shared/src/engine/types.ts`、`audit/**`、`engine/dsh-bridge.adapter.ts` |
| E2 服务账号与令牌交换 | I09–I18 | 10 | 4.2 | `platform-core/src/identity/**`、`facade/facade-auth.guard.ts` |
| E3 org/preset/task/schedule | I19–I28 | 10 | 3.6 | `platform-core/src/org/**`（除 events/ticker） |
| E4 组织事件域 | I29–I35 | 7 | 2.6 | `shared/src/org-events/**`、`org/events/**` |
| E5 ticker | I36–I37 | 2 | 0.9 | `org/ticker/**` |
| E6 管家 runtime | I38–I46 | 9 | 3.8 | `butler/**` |
| E7 C7 / trace | I47–I49 | 3 | 1.4 | `c7/**`、`butler/trace.service.ts` |
| E8 契约 / SDK / CLI | I50–I59 | 10 | 4.3 | `docs/contracts/**`、`clients/python/**`（在 pnpm workspace 之外） |
| E9 注册面 / 部署 / 演示 | I60–I62 | 3 | 1.3 | `deploy/platform-core/*.yaml`、`app.module.ts`、`config.loader.ts`、`deploy/docker/ensure-nats-stream.mjs` |
| **合计** | I01–I62 | **62** | **25.2（区间 24–28）** | 八条目录线两两求交为空 |

**波次**：第 0 波串行（0 号门探路 + I50 契约冻结，**契约没冻结不派 E2/E3/E7/E8**）；第 1 波并行 I01、I04、I09、I11、I13、I19、I22、I24、I26、I29、I42；之后按评审 §3 的 2–6 波推进；第 7 波 I62 + 真实升级演练。

**关键路径**：`I29 → I30 → I34 → I43 → I44 → I49 → I62`（7 环，约 3.3 人日纯串行）。次关键 `I01→I02→I05→I44`、`I19→I20→I27→I41→I44`。三条链在 **I44 唤醒执行**汇合——它是本批唯一不可再拆的心脏。

**工期**：25.2 人日 ÷ 有效吞吐 2.75 人日/工作日 ≈ **9 个工作日（区间 8–11）**，加一天真实升级演练 ≈ **两周**。前提：`batch/28` 已合 main、0 号门没有"未知"。

**档位已定（2026-12-04，用户拍板）：两周档。**

- **范围**＝本文件全量 62 条：保留 Python SDK（I51、I59）、**两个试点组织**（I47 必做）、任务三态 + `due_at`（I24/I25/I38）、ticker 定时循环（I37）、24–28 人日的工时区间缓冲。
- **日历**：2026-12-07 开工，9 个工作日到 **12-17**，11 个工作日到 **12-21**；含 G7 真实升级演练落在 **12-18–12-22**。
- **一周档（15–17 人日：单组织 + CLI only + 无 SDK + 任务表降 `wake_log.note` + 预设 SQL 直插 + ticker 只留手动触发）不再作为选项**。仅在 12-15 检查点累计滑期 ≥3 人日时，作为降级预案启用，降级清单以评审 §4.2 为准。

---

## 5a. 验收门（G1–G7）

| 门 | 判据 |
|---|---|
| G0 | 0 号门探路 7 项全部有结论（见 5d），无"未知"进关键路径 |
| G1 | CLI 登录链：`dsh login` → `whoami` 显示 uid + org，全程无浏览器；刷新一次后旧 cookie 复用返回 401、新 cookie 可用 |
| G2 | 事件注入：`dsh event emit` 后 **10s 内** `wake_log.outcome=ok` 且 `task ≥ 1`；同期 canonical 出现成对 `tool.call.started/finished` |
| G3 | ticker 触发：`dsh ticker fire` 或真实到点后，管家无人介入自醒，播报落到管家会话消息 + `dsh agent log` 可读 |
| G4 | 两组织 trace：`dsh agent trace` 对 A/B 两组织都返回 200，不出现单 org 404 |
| G5 | 门户回归：30180 发消息、看思考折叠、附件段落全部照旧（`AUTH_MODE=shadow`） |
| G6 | 重启韧性：platform-core 重启后绑定与 `wake_log` 仍在、无重复任务、无重复唤醒 |
| G7 | 真实升级：main 构建 → VM 同步 → 30180 版本号可见 |

## 5b. 回滚

- 整批 revert（`batch/29` 不合即回）。
- 三个开关：`AUTH_MODE=legacy`、`BUTLER_ENABLED=false`、`TICKER_ENABLED=false`。
- 表只增不删；`ORG_EVENTS` 用 `nats stream rm` 单独清。
- **旧 facade key 路径始终保留**，任何阶段都要能退回去。

## 5c. 检查点（按《03 沟通与裁决协议》§3）

- CP0 开工（0 号门探路结论 + 契约草案）
- CP1 契约冻结后（I50 合入）
- CP2 最后一个 PR 开出
- CP3 返工后
- 规则库版本 R1；裁决问题 ≤3；`state.md` 台账随批更新。

## 5d. 0 号门探路清单

1. **headless + patch 通道的工具调用实跑**（I-00 通过后）：发一轮 → 真落文件 → canonical 成对事件。
2. 管家会话的 allocate / reap 行为（是否被暖池回收）。
3. 门户 `GET /api/user` 反查字段是否含 role/org。
4. NATS 建流权限与容量（`ORG_EVENTS` 能否建、PVC 余量）。
5. `batch/28` 合 main 完成，`latest.yaml` 指向 batch 28。
6. VM `df`：演示前 ≥30G 可用（kubelet 15% 驱逐线 ≈ 21G）。
7. portal arm64 镜像与 DSH arm64 闭包——**内网前置，标未核实，不挡 B29**。

## 5e. 基线变更登记

- 分片键 `(uid, executor)` → `(主体类型, 主体标识, 执行器)`（BL-C02）。
- R1 §5.6 executor 枚举新增 `butler:<org>`。
- R1 §5.8 写的 JWKS / EC P-256 与门户现状（HS256 共享密钥）不符——**登记偏差**，B29 不改门户签名算法，用 5 分钟 assertion TTL 兜底，生产前按 R1 D-24 做非对称。
- 路线图 11 "Agent 凭据体系不在首版" → 本批纳入。

---

## 6. 演示路径

0. `dsh login` → `whoami` 显示 uid + org，全程无浏览器。
1. 09:00（或 `dsh ticker fire`）：ticker 发 `org.<A>.org.morning`，管家 A 自醒，产出晨间播报——**落点是管家会话的助手消息 + `dsh agent log <id>` 最近 N 次唤醒**（不建 inbox 表）。
2. `dsh event emit` 注入 `org.<A>.business.project-risk`，管家 A 调 `task.create` 拆成两条任务，派给两名人类成员，`dsh task ls` 可查。
3. 人类在 CLI 回"第二条延期到周五"，管家 `task.update` 改期并回执。
4. 管家 B 收到跨组织能力申请（用任务字段模拟），回"已受理"。
5. `dsh agent trace <id>`：对 A/B 两组织都能回放每次唤醒的触发源、思考、动作、耗时。

---

## 7. 风险与待决

1. **时间**：两周档已定档（2026-12-04），25.2 人日、9–11 个工作日，没有余量做"顺手再加个功能"；任何范围新增走"换出"而不是"追加"。降级预案只在 12-15 检查点触发（见 §5）。
2. **I-00 是隐形地基**：垫片不修，所有工具类演示都会停在"我准备调用工具"那一刻，且看起来像前端卡住。
3. **NATS 单点**（R7）：单副本、无 TLS/ACL、1Gi PVC；`DSH_SESSIONS` 与 `ORG_EVENTS` 都要设 `max_bytes`；验收加"重启后不丢、不重"。
4. **Mongo 成全员登录单点**（R8）：门户库与平台库同实例不同库；演示前备份；平台不直连门户库，只走 `GET /api/user`。
5. **管家会话 vs 暖池回收**（R9）：0 号门实测，必要时加 `pinned`。
6. **服务账号 secret 保管**（R10）：`scrypt` 哈希；明文只返回一次；CLI 写 `~/.dsh/credentials.json`（Windows 终端机用 DPAPI，或文档明示明文风险）。
7. **签名密钥**（R11）：HS256 共享 `JWT_SECRET`，platform-core 被攻破可伪造门户 token；登记偏差，5 分钟 TTL 兜底。
8. **自唤醒循环**（R12）：自身事件不触发自己 + 每小时上限 + 串行队列。
9. **工具副作用**（R13）：`idempotency_key=trigger_event_id` + `processed_event` 去重。
10. **演示日磁盘**（R14）：B28-S00 后可用 36G、74%，余量 15G；B29 不新增镜像，NATS/PG 增量 <1G。
11. **模型不确定性**（R15）：150B 模型能不能稳定"拆成两条任务"没把握；验收写"10s 内 wake_log=ok 且 task ≥1"，不写"恰好 2 条"；允许一次重试。
12. **C7 单 org**（R16）：两组织 trace 必有一个 404，I47 必修。
13. **`batch/28` 未合 main**（R17）：B29 分支基线不稳，开工前置。
14. **待决**：内网 IM 本轮不接（已定）；试点 **2 个组织**（够演"组织间"，又不超过常驻上限）。

---

## 附录 A：I-00 协议垫片规格（`deploy/docker/ark-messages-shim.mjs`）

**请求方向（Anthropic → OpenAI）**

1. `tools: [{name, description, input_schema}]` → `[{type:'function', function:{name, description, parameters: input_schema}}]`，空数组不传；`tool_choice` 映射 `auto→auto`、`any→required`、`{type:'tool',name}→{type:'function',function:{name}}`。
2. 消息：assistant 的 `tool_use` → `tool_calls:[{id,type:'function',function:{name, arguments: JSON.stringify(input)}}]`，该消息 content 置空；user 的 `tool_result` → 独立 `{role:'tool', tool_call_id, content}`（`is_error` 真时内容前缀标 ERROR）；`thinking` 块丢弃；其余 text 照旧。
3. 透传 `temperature`、`stop_sequences→stop`、`max_tokens`（**现写死 1024，会截断长回答**）。

**响应方向（OpenAI → Anthropic）**

4. `delta.tool_calls[i]`：首次见 index 先关当前块，再 `content_block_start{type:'tool_use', id, name, input:{}}`（id 缺失用 `call_<index>` 兜底，id/name 不可空）；同 index 后续发 `input_json_delta{partial_json}`；index 递增或流结束发 `content_block_stop`。
5. `finish_reason`：`tool_calls→tool_use`、`length→max_tokens`、其余→`end_turn`。
6. `message_stop` 前必须所有块已 stop、`stop_reason` 已定；块不得交叉（text 先 close 再开 tool_use）。

**为什么必须这么写**（引擎侧硬校验，`dsh-llm-deepseek/lib/index.js`）：`tool_use` 块的 `id`/`name` 为空判 malformed；工具参数只能靠 `input_json_delta` 累积（`input:{}` 是占位）；`stop_reason` 写 `end_turn` 会被当成没有工具调用直接收尾；`message_stop` 缺条件即 malformed。

**验收**：①"创建 hello.py 再 ls"真落盘 + canonical 成对 `tool.call.started/finished`；②工具参数非空且正确；③连续两次工具调用 id 不串、块不交叉；④纯聊天回归逐字一致；⑤门户 `toolCallMode=suppress` 不变，SSE 不出现 `delta.tool_calls`。

---

## 附录 B：本批产出物

- `docs/aaas/15-B29-最小集落地与issue草案-v2.md`（本文件）
- `docs/reviews/B29-启动材料评审-v1.md`（评审，issue 唯一来源）
- `docs/issues/B29.md` + `docs/issues/B29.json`（十项字段、白名单三型、输入基线含实查命令与现状输出）
- `docs/contracts/b29-api-v1.md`（I50，契约冻结）
- `docs/evidence/29-demo/`（验收证据 + G1–G7 结论）
