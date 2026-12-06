# B29 最小集落地方案与 issue 草案（v1）

> 定位：把《智原生组织管家体系技术实现方案》§17 的第一步（身份与授权）与第二步（管家通道与事件机制）压成一个可运行、可演示的最小集。不做前端、不做数字员工、不做跨组织协同与审批。
> 入口只有两个：Agent CLI 与 Python SDK。真实部署在内网（物理隔离），构建物离线交付。

---

## 0. 一句话结论

六个管理面里，**人类账号与登录留在 LibreChat 后端**（抠成 headless 认证服务），platform-core 只新增"服务账号 + 令牌交换"两块；插件、预设、会话、工作区落在 platform-core。CLI 与 SDK 不是附属工具，而是本轮唯一的人机入口，命令面与返回结构要和后端契约同批设计。

---

## 1. 边界

**做**

- 账号：人类账号 + 智能体服务账号（含责任人绑定）
- 登录：门户密码登录接驳（CLI 直连门户后端）、服务凭据换令牌、吊销
- 插件：MCP server 注册表与注入
- 预设：Agent 预设（能力模板）+ 组织配置包（组织差异），两者解耦
- 会话：归属（主体三元组 + 执行器）、列表、续接
- 工作区：每（主体, 执行器）一个持久 home，产物归档
- 事件：组织/任务事件域、统一信封、幂等
- 调度：ticker 只产生事件
- 运行时：组织管家常驻轻实例（订阅→唤醒→跑一轮→休眠）
- 任务：最小任务实体与五态状态机
- 交付：Python SDK、CLI、演示脚本

**不做**

- 前端/看板（人机交互平台整体后置）
- 数字员工（执行层只到人类与管家自身）
- 跨组织 A2A、协同网关、能力卡
- 三级审批规则引擎、四级审计追溯链
- 画像派活、四库组织维度检索
- Verdaccio 预设分发（先 ConfigMap 直挂）
- OBO 委派（人类代表智能体/智能体代表人类）

---

## 2. 可直接复用的既有资产

| 资产 | 位置 | 现状 | 本轮怎么用 |
|---|---|---|---|
| 门户认证后端 | `librechat-dsh/api`（`/api/auth/login|refresh`、`/api/admin/users`、角色能力） | 人类账号、密码、角色、封禁齐备；same-origin 守卫对无 Origin 的 CLI 放行 | 抠成 headless 认证服务，CLI 直连；platform-core 只做 assertion 交换 |
| 会话归属真相源 | `platform-core/src/session/session-binding.ts` | 已有 PG 仓储、状态机、NATS KV 投影，但**休眠未接线**，字段只到 `userId` | I-01 在其上加 `principal_type`/`executor_id`/`home_id`，并接进 `SessionService.open` 与 C7 授权 |
| 门面 SSE | `shared/src/facade/openai.ts` | 已通，`/v1/chat/completions` 流式 + 断连中止 | 会话读写直接复用；SDK/CLI 都走它 |
| C7 AG-UI 投影 | `platform-core/src/c7` | 已实现 snapshot/delta/stream，cursor 与 sequence 双坐标 | 会话回放与 CLI `trace` 直接复用，不新建事件查询 |
| 预设通道 | `platform-core → engine-bridge → DSH` | `agentPreset` 已贯通 | 预设实体发布后仍走这条通道，只换数据来源 |
| MCP 模块 | `platform-core/src/mcp` | 是"MCP 绑定/签名/片段合成"，**不是注册表** | 注册表新建（I-05），绑定逻辑复用 |
| 产物归档 | `platform-core/src/archive` | 已有 `listArtifacts` 与收尾帧附件 | 工作区产物清单直接复用 |
| 审计 | `platform-core/src/audit` | 会话 open/close/turn 已落 | 新增主体字段即可，不建新链路 |

---

## 3. 六个管理面怎么落

### 3.1 账号（人 + 服务）

- **人类账号：不新建，复用 LibreChat。** 只跑 `api/` 进程（不构建、不挂前端静态资源），账号、密码哈希、角色能力、封禁都在它已有的 Mongo 模型里。CLI 通过 `/api/admin/users` 做增删改查（已有 `ACCESS_ADMIN`/`READ_USERS` 能力守卫）。
- **服务账号：必须新建。** 它不是"能登录的人"，塞进 LibreChat 用户表会污染用户列表、角色与配额。platform-core 建两张小表：
  - `agent_identity`：`{agent_id(agt_+ULID), org_id, display_name, responsible_id(人类 uid，必填), status, created_at}`
  - `agent_credential`：`{credential_id, agent_id, secret_hash, status, expires_at}`，明文 secret 只在创建时返回一次。
- **接口**：`POST /v1/agents`、`GET /v1/agents?orgId=`、`POST /v1/agents/:id/credentials:rotate`。
- **CLI**：`dsh account ls|disable`（转发门户 admin 接口），`dsh agent register --org --name --responsible --preset`（落平台服务账号）。
- **不做**：平台侧人类密码、注册、找回密码、角色矩阵——这些门户后端全有。

### 3.2 登录

- **人类：CLI 直接调门户后端 `POST /api/auth/login`。** 已验证本 fork 的 same-origin 守卫对"既无 `Origin` 也无 `Sec-Fetch-Site`"的请求放行，CLI 不在浏览器里，天然通过。拿到门户 JWT 后：
  - `POST /v1/auth/exchange`（R1 §6.2 原设计）换 5 分钟平台 assertion，claims 带 `uid/org/epoch`，平台不存人类密码。
  - 刷新沿用门户 `/api/auth/refresh`；SDK 用 cookie jar 承接 refresh cookie。
- **服务：平台自签。** `POST /v1/auth/token`（`agent_id` + `secret`）→ 12 小时令牌；吊销用 `revocation_epoch`，缓存 ≤30 秒。
- **统一汇合点**：两种令牌最后都落到 `Principal{type, id}`，后续鉴权只看它。
- **CLI**：`dsh login`（凭据 + cookie 写 `~/.dsh/credentials.json`，0600）、`dsh whoami`、`dsh logout`。
- **不做**：OBO（智能体代表用户）、SSO/LDAP（门户已支持，用到再接）。

### 3.3 插件管理（MCP）

- **最小子集**：`plugin` 表 `{id, name, transport(stdio|sse|http), endpoint|command, secret_ref, scope(platform|org), org_id, status, created_at}`。
  - 只登记 MCP server，不做包体分发；Skill 包走工作区/镜像内置。
  - 凭据只存 secret 引用（k8s Secret 名或 Vault 路径），API 回引用不回明文。
- **注入**：预设里写 `mcp: [pluginId]`，engine-bridge 组装 DSH 配置时按 id 解析成实际连接参数。
- **接口**：`POST /v1/plugins`、`GET /v1/plugins`、`POST /v1/plugins/:id:test`（拉起一次握手，30 秒超时）。
- **CLI**：`dsh plugin add|ls|test`。
- **不做**：审批、SBOM、试用、市场索引、可见性隐藏（R6 的六态流程全部后置）。

### 3.4 Agent 预设与组织配置

- **最小子集**：
  - `preset`：`{id, name, org_id(null=平台通用), version, manifest(json), status(draft|published|retired), published_at}`。发布后不可变，改 = 新版本。
  - `manifest` 字段：`systemPrompt`、`model`、`tools[]`、`mcp[]`、`skills[]`、`limits{maxTurns, timeoutSec, tokenBudget}`。
  - `org_config`：`{org_id, name, parent_org_id, responsibilities, members[], subscriptions[], schedules[]}`。
  - **合成规则**：运行时 = `preset(当前版本)` + `org_config(该组织)`，由 platform-core 组装后经既有 `agentPreset` 通道下发。预设文件里禁止出现组织名、人名、岗位名，否则加一个组织就要复制一份预设。
- **接口**：`POST /v1/presets`、`POST /v1/presets/:id/publish`、`GET /v1/presets?orgId=`、`PUT /v1/orgs/:id/config`。
- **CLI**：`dsh preset init`（生成 yaml 脚手架）、`dsh preset push`、`dsh preset ls`、`dsh org config set`。
- **SDK**：`defineButler({ tools, subscriptions, schedules, policy })` 编译成 manifest 片段。
- **不做**：发布审批流、隐藏组织、市场排序。

### 3.5 会话管理

- **最小子集**：在休眠的 `session_binding` 上接线，并扩三维：
  - `{session_id, principal_type, principal_id, executor_id, org_id, agent_id, preset_version, home_id, state, last_seen_at, legacy_owner}`。
  - **归属 = 所有者，不是调用者**：人与管家对话，会话归管家（`agent` + 管家执行器），人类是参与者。
  - 生命周期：`creating → active → suspended → terminated/expired`（沿用现有状态机），管家的 `active` 不因空闲自动终止。
- **接口**：`GET /v1/sessions?ownerType=&ownerId=&orgId=&state=`、`GET /v1/sessions/:id`、`POST /v1/sessions/:id:suspend`；读写仍走门面 SSE。
- **CLI**：`dsh chat --agent <id>`（流式，思考与正文分层）、`dsh session ls`、`dsh session resume <id>`、`dsh session close <id>`。
- **不做**：会话分享、多人协同编辑。

### 3.6 工作区

- **最小子集**：`home` = 每 `(principal, executor)` 一个持久目录（PVC），`home_id` 记在 `session_binding`。
  - 目录布局：`/homes/<principal_type>/<principal_id>/<executor_id>/`，与归档路径同构，天然防撞名。
  - 文件接口：`GET /v1/homes/:homeId/files`、`POST /v1/homes/:homeId/files`（multipart）、`GET /v1/homes/:homeId/files?path=`（下载）。
  - 归档：会话关闭或空闲超阈值时打包，元数据（文件清单 + sha256）进既有 archive。
- **CLI**：`dsh ws ls|get|put`、`dsh artifact ls`。
- **不做**：跨执行器共享（基线 L4：工作区跟执行器走）、在线预览、版本历史。

---

## 4. 事件与管家（本轮主干）

### 4.1 事件域与信封

- 复用同一套 NATS JetStream，但**独立 stream** `ORG_EVENTS`（`max-age` 7 天），与会话事件 stream 分开，避免保留策略互相污染。
- Subject：`dsh.org.<orgId>.<domain>.<type>`，`domain ∈ business|org|task`。
- 信封在既有 canonical envelope 上扩展：`event_id`、`type`、`org_id`、`domain`、`subject_ref`（任务/组织实体 id）、`occurred_at`、`idempotency_key`、`causation_id`、`principal`。
- 消费语义：至少一次 + 幂等键去重（消费侧记录已处理 event_id）。

### 4.2 ticker

- 在 `packages/scheduler` 新增 `ticker` 模块，读 `org_config.schedules` 与任务到期时间，到点只发事件，**不直接调用智能体**。
- 管家"给自己排下次唤醒" = 写一条 `schedule`，ticker 到点发 `org.<id>.org.wake`。

### 4.3 管家 runtime

- 形态：每组织一个 Deployment（试点 ≤3），常驻但低功耗。
- 循环：JetStream durable push consumer（`filter: dsh.org.<orgId>.>`）→ 事件到达 → 取 `session_binding` 里的管家会话 → 续接一轮 → 结果写回 → `ack` → 休眠。
- 每次唤醒写 `wake_log`：`{wake_id, org_id, trigger_event_id, started_at, ended_at, session_id, outcome}`。**没有这张表，演示时无法证明"它自己醒过"。**
- 失败：消费失败按退避重试，超过 N 次进死信并写 `wake_log.outcome=dead`。

### 4.4 任务最小模型

- `task`：`{task_id, org_id, parent_task_id, title, goal, acceptance, assignee_type(human|agent), assignee_id, status, due_at, created_by, created_at}`。
- 状态：`created → assigned → in_progress → submitted → accepted / rejected`，`rejected` 可回 `in_progress`。
- 同组织内派活；跨组织留字段不实现。

---

## 5. issue 清单与依赖

| 编号 | 标题 | 主要落点 | 依赖 | 估时（人日） |
|---|---|---|---|---|
| I-01 | 主体模型与分片键接线 | `account`/`agent_credential`、`shardKey()`、五处落点、`session_binding` 扩维 | — | 2 |
| I-02 | 认证接驳与服务凭据 | 门户登录适配（login/refresh/admin users）、`/v1/auth/exchange`、服务令牌、吊销 epoch | I-01 | 1 |
| I-03 | 预设与组织配置 | `preset`/`org_config`、合成、CLI | I-01 | 2 |
| I-04 | 会话归属接线 | `SessionService.open` + C7 授权读绑定、列表 API | I-01 | 1.5 |
| I-05 | 插件注册表 | `plugin`、注入、连通性测试 | I-01 | 1 |
| I-06 | 工作区 home | home 目录、文件 API、归档 | I-04 | 1.5 |
| I-07 | 组织事件域 | `ORG_EVENTS` stream、信封扩展、幂等 | I-01 | 2 |
| I-08 | ticker | schedule 表、事件生成 | I-07 | 1 |
| I-09 | 管家 runtime | 订阅唤醒、wake_log、部署清单 | I-04、I-07 | 3 |
| I-10 | 任务最小模型 | `task` 五态、API | I-01 | 1.5 |
| I-11 | Python SDK | 四类能力 + `defineButler` | I-02~I-04、I-07 | 3 |
| I-12 | CLI | 命令树、流式输出分层、trace | I-02~I-06、I-09 | 3 |
| I-13 | 演示脚本与验收 | 两组织、事件注入、5 分钟脚本 | 全部 | 1 |

合计约 **23.5 人日**。四人并行、关键路径 I-01→I-07→I-09→I-12，理论 6 天，**无缓冲**。

**演示前可砍**：I-05（插件先用配置文件写死 MCP）、I-06（工作区先只读产物清单），可省 2.5 人日，压到 21。

---

## 6. 演示路径（最小集能演什么）

1. 09:00，ticker 产生 `org.<A>.org.morning`，管家 A 自己醒，发一条晨间播报（无人触发）。
2. 业务事件注入：`org.<A>.business.project-risk`，管家 A 拆成两条任务，派给两名人类成员（写任务表 + CLI 可查）。
3. 人类在 CLI 回一句"第二条延期到周五"，产生 `user.message` 事件，管家改期并回执。
4. 管家 B 收到跨组织能力申请（先用任务字段模拟），回一条"已受理"。
5. `dsh agent trace <id>` 回放：每次唤醒的触发源、思考、动作、耗时。

---

## 7. 风险与待决

1. **时间**：24.5 人日对一周是满负荷且无缓冲。建议要么砍 I-05/I-06，要么把演示定为"单组织 + 单管家"。
2. **NATS 磁盘**：组织事件独立 stream 必须设 `max-age`，否则测试机（根盘已用 74%，另有 7357 个残留 Pod）会被写满。
3. **LibreChat 当外部 IdP 对待**：只依赖 `/api/auth/login`、`/api/auth/refresh`、`/api/admin/users` 三个端点，全部收在一层 `portal-auth-adapter` 里；升级 LibreChat 时只改这一个文件。禁止业务代码散调门户接口。
4. **预设与配置混写**：一旦有人把组织名写进 preset，多组织就要复制预设。需要在 `preset push` 时做静态检查，命中即拒绝。
5. **executor 语义**：分片键里的执行器必须是逻辑 id（`butler:org-23`），不能是 Pod 名；否则重启即失忆。
6. **待决**：内网 IM 是否本轮接（若接，I-13 之后再加 1.5 人日做 MCP 接入）；试点开几个组织（建议 2 个，够演"组织间"，又不超过 3 个常驻上限）。
