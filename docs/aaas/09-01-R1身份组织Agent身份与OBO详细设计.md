# R1 身份、组织、Agent 身份与 OBO 详细设计

## 0. 文档信息、版本基线与证据口径

### 0.1 文档信息

| 项 | 内容 |
|---|---|
| 文档编号 | 09-01 |
| 文档名称 | R1 身份、组织、Agent 身份与 OBO 详细设计 |
| 所属 | AaaS 大评审 · 全量目标态详细设计 |
| 版本 | v1.2-draft（P-06 拍板 A 回写：Secret 引用起步、KMS 可插拔） |
| 日期 | 2026-11-30 |
| 作者 | AaaS 专家（Agent Team 成员） |
| 文档性质 | 设计目标（target-state），不是现状说明，也不是实现完成声明 |
| 适用基线 | DSH `0.2.3-alpha.3`；Node `24.22.3`；Debian 13 x86 PoC；Kylin V10 ARM64 生产目标 |
| 约束 | 本文件只写设计，不修改代码、不安装依赖、不启动服务、不提交或推送 |

### 0.2 一页结论（先读这段）

1. 现状平台只有一把共享 `facade.apiKey`，请求被映射成 `key:<digest>` 或 `anonymous`，平台并不知道“是谁”。这是 R2 策略、R7 配额、R8 成本、审计定责共同的前置缺口，R1 必须先落地。
2. 目标态身份链分五段：门户 JWT → 平台签发的 assertion → 会话绑定 `session_binding` → Agent 身份与短期凭据 → OBO 令牌。五段各自验签、各自吊销、各自审计，任何一段缺失都按默认拒绝处理。
3. 引擎边界必须收紧：删除 `metadata.env` 透传；引擎进程只接收 `cwd / home / sessionId / modelAlias` 一类执行上下文，不接收 `uid / org_id / token / secret`。模型与工具调用使用工作负载身份，不使用用户令牌。
4. 迁移采用 `identity.mode = legacy | shadow | enforce` 三档；旧 `key:<digest>` 会话标记 `legacy_owner=true`，仅管理员可见，禁止静默升级为某个真实用户。
5. 决策状态：P-01 已拍板，**D-23（R1/D-23）** 采用“平台 PG `org_membership` 为唯一运行时成员真相源，目录同步单向写入，管理端可修正”；旧会话 `legacy_owner=true` 仅管理员可见，迁移回退保留。**D-22（R1/D-22）为工程默认**：平台工具网关使用工作负载身份，模型调用由 R7 直连外部端点、不走平台工具网关/模型网关。**D-24（R1/D-24）已由用户拍板（P-06，2026-11-30）：A 部署方 Secret 引用起步，KMS 可插拔**：平台只保存 `key_ref`/`kid`、公钥/验证材料与版本；私钥由部署方 Secret 提供，经专用签名 sidecar/服务或严格受限只读挂载使用；业务 Pod 不可直接读取、不落库、不进日志；R1 只依赖 `SigningKeyProvider`/`KeyRef` 接口；**S3 Secret 安全控制验收前 R1 生产门禁 No-Go（不再以拍板状态为由）**。P-05 已取消模型/插件密钥托管，但平台签名密钥按 P-06 A 实施。**D-13（04 既有）已由 P-05 取代**：生产按部署配置消费外部模型端点，不自建中间网关，不要求特定内网模型。

### 0.3 状态定义

本文件所有“现状/目标”判断统一使用以下标签，避免把目标态写成已实现：

| 标签 | 含义 |
|---|---|
| 已实现 | 当前源码可验证，行为与描述一致 |
| 部分实现 | 有骨架或单点能力，但缺关键约束，不能直接承载目标态 |
| 未实现 | 当前源码没有对应能力 |
| 待 PoC | 设计成立，但依赖真机、内网或外部系统验证，尚未验证 |
| 设计目标 | 本文件定义的目标态，当前未实现 |

### 0.4 证据来源

| 来源 | 用途 | 可信度 |
|---|---|---|
| `评审材料-AaaS大评审-20261130/04-AaaS前沿对齐的重新设计方案.md` | R1/R2/R7 目标态与 D-01～D-21（04 既有）的权威来源 | 高（本次设计的上位依据） |
| `评审材料-AaaS大评审-20261130/05-规范事件骨干与AG-UI投影可行性评估.md` | 事件骨干、C7 只读投影边界 | 高（仅作边界引用） |
| `评审材料-AaaS大评审-20261130/06-最小可用规范事件骨干与AG-UI投影重建设计.md` | 规范事件信封、C7 投影 | 高（仅作边界引用） |
| `评审材料-AaaS大评审-20261130/07-alpha3事件接缝PoC报告.md` | alpha.3 事件接缝 PoC 结论 | 中高（PoC 结论，非生产验证） |
| `_snapshot-20261130/01-设计文档-当前版/DSH Agent-设计基线-v1.md` | 组织、项目、Key、配额、审计的既有口径 | 高（设计基线，不等于代码） |
| 当前 M1/M2 源码（`packages/platform-core/**`、`packages/shared/**`） | “现状”判断的唯一代码证据 | 高（逐文件核对） |

### 0.5 版本与编号冲突披露

本文件不掩盖以下冲突，避免后续实现按错误前提开工：

1. **版本号冲突**：交接材料写当前 DSH 为 `0.2.3-alpha.2`，本次任务基线写 `0.2.3-alpha.3`，04 的 M-05 也提到 `alpha.2`。本文件按任务基线 `alpha.3` 设计，但实现前必须由交付负责人确认生产镜像实际版本；若生产仍是 `alpha.2`，事件接缝与桥行为需按 `07` 报告的 alpha.2 差异复核。
2. **R 编号冲突**：本次任务描述写“R5 工具审批、R6 发布审批”，但 04 的编号是 R4 工具、R5 记忆、R6 评估、R2 策略治理。本文件不重排 04 编号；涉及跨域边界时按“功能名”引用，并在 §13 登记该冲突。
3. **07 文件名冲突**：任务写作 `07-alpha3-PoC报告.md`，实际文件为 `07-alpha3事件接缝PoC报告.md`。本文件引用实际文件。
4. **审计语义冲突**：基线 §7.9 写“审计失败走降级缓冲＋补写，不阻断主流程”，04 R2 要求“安全事件审计写失败必须阻断动作”。两者不是同一层：前者是运营审计，后者是安全审计。本文件按“双通道”设计，详见 R2 文档。

---

## 1. 本章解决什么问题，不解决会怎样

### 1.1 问题

平台当前的“身份”不是人的身份，而是一把共享密钥。`facade.controller.ts` 只校验单一 `facade.apiKey`，`derivePrincipal()` 用密钥的 SHA-256 摘要生成 `key:<12hex>`，并显式忽略请求体里的 `user` 字段。于是：

- 所有用户共享同一个 principal，审计只能记“某个持 key 的调用方”，不能记“谁”。
- 会话归属靠 `SessionService` 进程内 `Map<string, SessionHandle>`，进程重启即丢；C7 的 session owner 也来自这个内存句柄，重启后未重新 open 的会话直接 404。
- 组织、项目、成员只存在于设计文档和管理平台表设计里，运行时代码没有 `org_membership`、`project_member` 的权威数据源；四库网关目前只有单人 owner 归属表。
- Agent 没有独立身份。Agent 与平台共享同一把 key，无法按 Agent 版本收敛工具/模型权限，也无法单独吊销某个 Agent。
- OBO 不存在。集成代表用户调用时，配额、审计、权限只能落在集成自身，落不到被代表用户。
- 引擎进程可以通过 `metadata.env` 接收任意环境变量，这为“把 uid/token 送进引擎”留下了现成通道，直接违背“引擎不认识用户”的铁律。

### 1.2 不解决的后果

**业务后果**

- 不能上线多租户：无法回答“这个会话属于哪个组织、哪个项目、哪个人”，也就不能做组织级隔离、组织级计量和组织级治理。
- 不能对外承诺“用户只能看自己的会话与产物”：当前隔离依赖调用方自觉和进程内句柄，不是服务端强制。
- 不能做按组织/按人的成本分摊：R7 的 usage 没有 `org_id/user_id` 归因，R8 的账本无法出账。
- 不能做离职处置：用户停用后，其会话、Agent 凭据、OBO 授权没有统一的失效入口。

**安全后果**

- 共享 key 一旦泄露，等于全平台冒充；无法定位泄露源，也无法只吊销某一个调用方。
- 内部 token 一旦泄露，`/internal/sessions` 可被任意读写；C7 的全局 token 可被用来读取任意组织的会话投影。
- 引擎 env 注入可被用来窃取模型 key、MCP 令牌或伪造用户上下文。
- 审计无法定责：发生数据泄露时，无法证明“是谁在什么组织上下文里做了什么”。

**交付后果**

- R2 的 PDP 没有可信 `subject`，只能退化成“按 key 判断”，策略矩阵无法落地。
- R7 的配额没有 `org_id/user_id`，只能做全局限流，无法做组织预算。
- R8 的账本没有归属，无法 showback/chargeback。
- R6 的评估无法按 Agent 版本做回归门禁，因为 Agent 没有稳定身份。

### 1.3 本章的定位

R1 是“身份底座”，不是“登录页改造”。它不重做门户登录，而是在门户 JWT 之后补一条平台可验证、可吊销、可审计的身份链，并把这条链贯穿到会话、Agent、OBO 和引擎边界。

---

## 2. 目标、非目标、范围与硬约束

### 2.1 目标

| 编号 | 目标 | 可验收的结果 |
|---|---|---|
| G1 | 每个进入用户数据面的请求都有可验证的人类主体 | 服务端能从 assertion 得到 `uid`，且不接受请求体自报 |
| G2 | 每个会话有持久、可查询的绑定 | 进程重启或换 Pod 后，仍能判定会话归属与可见性 |
| G3 | 每个 Agent 有稳定身份与短期凭据 | 可按 Agent 版本签发、轮换、吊销；不与人类共享 key |
| G4 | OBO 最小权限、短时效、可审计 | 每次代表调用都有 `sub=agent`、`act.sub=uid`、`aud`、`scope`、`jti` |
| G5 | 引擎不持有用户身份与令牌 | 引擎进程环境、命令行、请求体均无 `uid/org/token/secret` |
| G6 | 身份变更可收敛 | 离职、移出组织、吊销在约定时延内生效；敏感路径 fail-closed |
| G7 | 兼容存量 | 旧 `key:<digest>` 会话可继续由管理员访问，不被静默升级或删除 |

### 2.2 非目标

- 不做 IdP/SSO 选型，不改造 LibreChat 登录流程；门户 JWT 仍是人类认证的入口。
- 不做 SCIM 自动开户；组织成员以 **D-23（R1/D-23，P-01 已拍板）** 为准：PG `org_membership` 是唯一运行时真相源，目录同步单向写入该表，管理端可修正；不做实时 SCIM 阻塞。
- 不做 A2A Agent Card 的对等认证；A2A 属三期版图，本文件只预留 `agent_identity` 的稳定标识。
- 不做跨集群身份联邦、不做外部客户自建 IdP 接入。
- 不做用户自助注册组织；组织与成员变更仍走管理平台。
- 不做“把用户令牌透传给引擎”的兼容方案；这是明确禁止项。

### 2.3 范围边界

**在本文件内**

- 人类身份：门户 JWT 校验、平台 assertion 交换、JWKS、吊销 epoch。
- 组织与项目：`org_node`、`org_membership`、`project`、`project_member` 的字段、接口与校验。
- Agent 身份：`agent_identity`、`agent_credential` 的字段、签发、轮换、吊销。
- 会话绑定：`session_binding` 的字段、创建、关闭、孤儿处置、读路径校验。
- OBO：令牌申请、校验、范围收敛、审计。
- 引擎边界：哪些字段可以进引擎，哪些必须拦在平台侧。
- 迁移：`legacy/shadow/enforce` 三档与旧会话处置。

**不在本文件内**

- PDP 的策略语言、决策缓存、审批对象状态机（归 R2）。
- 外部模型端点的接入配置、凭据引用、usage 四元组与预算（归 R7；按 P-05 直连部署方端点，不自建中间网关）。
- 组织的管理页面交互、审批队列 UI（归管理平台设计）。
- 四库网关的成员校验实现细节（本文件只提供成员数据源契约）。
- C7 投影的事件格式与分页（归 06/07 与 C7 设计）。

### 2.4 硬约束

| 编号 | 约束 | 说明 |
|---|---|---|
| H1 | 引擎进程不得出现 `uid/org_id/token/secret` | 包括环境变量、命令行参数、请求体、日志、工作区文件 |
| H2 | 身份不得由请求体自报 | `user`、`org_id`、`roles` 等字段一律不作为授权依据 |
| H3 | 令牌明文不落库、不落审计、不进 patch | 只存 `token_id`、`key_id`、hash、引用句柄 |
| H4 | 默认拒绝 | 无 assertion、无绑定、无成员、无 OBO 授权一律拒绝 |
| H5 | 旧 key 会话不得静默升级 | 必须走重新登录/重新绑定，且只能管理员访问 |
| H6 | 时间统一 UTC ISO8601 | 允许 ±60s 时钟偏差；超过即拒绝 |
| H7 | 所有身份变更必须审计 | 签发、轮换、吊销、拒绝、越权都要有安全审计事件 |
| H8 | 不以“内网”作为身份替代 | 内部 token 只能证明“服务间调用”，不能证明“代表谁” |

---

## 3. 现状与设计对照

### 3.1 总体现状

当前代码具备的是“单租户、单 key、进程内会话”的最小闭环：

- 入口：`facade.apiKey` 单一 Bearer；`admin` 单一 `X-Admin-Token`；内部会话端点共用 `archive.internalToken`；C7 单一 `internalToken` + 单一 `orgId`。
- 会话：`SessionService` 内存 `Map`；`DshBridgeAdapter.registry` 内存 `Map`；没有持久 session registry。
- 组织：没有 `org_node/org_membership/project/project_member` 运行时代码；四库只有 `fourlib_assistant_ownership` / `fourlib_project_ownership` 单人 owner 表。
- Agent：没有 `agent_identity/agent_credential`；`agentPreset` 只是桥侧挂载参数。
- 令牌：MCP 主令牌/派生令牌是内存 Map，scrypt hash+salt，TTL 跟会话；无持久化。
- 审计：有 PG 表与分区，但字段只有 actor/scope/action/resource/request/session/status/latency/payload；没有 `trace_id/org_id/decision/prev_hash`；运行时写失败走内存缓冲，不阻断动作。

### 3.2 逐项对照

| 能力 | 目标态 | 现状 | 代码证据 | 状态 |
|---|---|---|---|---|
| 人类认证 | 门户 JWT → 平台 assertion | 只有共享 facade key，无人类主体 | `facade.controller.ts` 的 `derivePrincipal()`（约 :82–99） | 未实现 |
| 主体标识 | `uid` 来自 assertion，服务端解析 | `key:<sha256 前12位>` 或 `anonymous` | 同上 | 部分实现（只有调用方标识，不是人） |
| 组织树 | `org_node` 持久表 + 子树 scope | 无运行时代码 | `config.loader.ts` 无 org 配置；`fourlib/ownership.ts` 只有单人 owner | 未实现 |
| 组织成员 | `org_membership` active/suspended/removed | 无 | 同上 | 未实现 |
| 项目与成员 | `project` / `project_member` | 只有 `fourlib_project_ownership` 单人 owner | `fourlib/ownership.ts` | 部分实现（单人 owner，不是成员制） |
| 会话绑定 | `session_binding` 持久化，含 executor/home/pod | 进程内 `SessionService.handles` Map | `session.service.ts:24` | 部分实现（仅内存句柄） |
| Agent 身份 | `agent_identity` 稳定 ID + 版本 | 无；`agentPreset` 只是参数 | `dsh-bridge.adapter.ts` 的 `openSession` | 未实现 |
| Agent 凭据 | `agent_credential` 短期、可轮换、可吊销 | 无；平台与 Agent 共享 facade key | `facade.controller.ts`；`mcp/tokens.ts` 只有 MCP 令牌 | 未实现 |
| OBO | `sub=agent, act.sub=uid, aud, scope` | 无 | 无 `obo` 模块 | 未实现 |
| 引擎身份隔离 | 引擎只拿执行上下文 | `openSession` 透传 `metadata.env` | `dsh-bridge.adapter.ts:148` | 未实现（存在反例） |
| 会话持久化归属 | PG `session_binding` | 内存 Map，重启丢失 | `session.service.ts:24`；C7 配置告警 | 未实现 |
| 吊销 | epoch + 短期凭据 + 缓存失效 | 只有 MCP 内存吊销 | `mcp/tokens.ts` | 部分实现（仅 MCP 内存） |
| 审计主体 | `actor_id/org_id/decision` | `actor` 是 key 摘要；无 org/decision | `audit.types.ts`；`audit/migrations/schema.ts` | 部分实现 |
| C7 查看者身份 | 每查看者 assertion + 绑定校验 | 单一 `internalToken` + 单一 `orgId` | `c7/c7.controller.ts`、`c7/authorizer.ts` | 未实现 |
| 管理端身份 | 两档角色 + 组织 scope | 单一 `X-Admin-Token`，无角色 | `admin/admin-auth.ts` | 部分实现（只有令牌） |
| 内部服务身份 | 服务间 assertion/工作负载身份 | 共用 `archive.internalToken` | `session.controller.ts` | 部分实现（共享 token，不可归因） |

### 3.3 关键差距说明

1. **不是“加一个字段”能解决**：`SessionHandle.userId` 现在来自 `SessionOpenRequest.userId`，而 `facade.controller.ts` 并不从 assertion 解析用户，只从 key 派生。也就是说，`userId` 是调用方自报的，不是可信身份。目标态必须把 `userId` 的来源改为平台 assertion。
2. **不是“把 Map 换成 PG”能解决**：会话绑定不只是一行 `session_id → user_id`，还要有 `org_id/project_id/agent_id/executor_id/home_id/pod_uid` 和吊销 epoch；否则 C7、归档、四库、外部模型端点适配层仍然无法做一致校验。
3. **不是“给引擎发一个 token”能解决**：把用户 token 放进引擎 env 会把“用户凭据”暴露给模型可影响的进程，违背 H1。目标态是引擎只拿工作负载身份，网关侧再把工作负载身份映射到会话绑定和配额。
4. **不是“保留共享 key 作为兼容”能解决**：共享 key 可以作为过渡入口，但不能作为用户身份；旧会话必须标 `legacy_owner`，只能管理员访问，不能静默归到某个 uid。

---

## 4. 组件职责、数据归属与单一真相源

### 4.1 组件职责

| 组件 | 职责 | 输入 | 输出 | 故障边界 |
|---|---|---|---|---|
| 门户（LibreChat，U1） | 人类登录、签发门户 JWT | 用户凭据 | 门户 JWT（`sub`、`iss`、`aud`、`exp`） | 门户不可用则无法新登录；已签发 assertion 在 TTL 内仍可用 |
| 身份交换（auth module） | 校验门户 JWT，签发平台 assertion | 门户 JWT、`org_id?`、`project_id?`、`session_id?` | 平台 assertion、`expires_at` | 交换失败则新请求拒绝；不降级为匿名 |
| 组织服务（org module） | 组织树、成员、项目成员 | 管理端写操作、目录同步 | `org_node/org_membership/project/project_member` | 成员查询失败时敏感路径 fail-closed |
| Agent 注册表（agent registry） | `agent_identity`、`agent_version`、`agent_credential` | 发布/发布审批结果 | Agent 身份与凭据 | 凭据签发失败则 Agent 不能开新会话 |
| 会话编排（C1） | 创建 `session_binding`、调用引擎 open | assertion、agent_id、executor 选择 | `session_id`、绑定记录 | 绑定写失败则不 open 引擎；open 失败则回滚绑定并 release |
| 引擎桥（dsh-bridge） | 只接收执行上下文，透传 NDJSON | `cwd/home/sessionId/modelAlias` | 引擎事件 | 桥不可达则 turn 失败，不伪造身份 |
| 外部模型端点适配层（R7） | 校验工作负载身份，映射会话绑定 | 工作负载 token、`session_id` | 模型响应、usage | 端点不可用则模型调用失败；不回落公网 |
| 工具网关/MCP | 校验 OBO/工作负载身份与工具白名单 | 工具调用、token | 工具结果 | 越权拒绝；不把用户 token 透传给下游 |
| C7 | 只读投影，按查看者身份过滤 | assertion、`session_id` | AG-UI 快照/增量 | 无绑定则 404/403；不做第二真相源 |
| 审计（R2） | 记录身份事件与决策 | 安全事件 | `audit_events_v2` | 安全事件写失败阻断动作 |

### 4.2 数据归属与单一真相源

| 数据 | 真相源 | 只读投影/缓存 | 说明 |
|---|---|---|---|
| 人类账号 | 门户用户目录 | assertion 中的 `sub` | 平台不复制用户资料，只引用 `uid` |
| 组织树 | `org_node`（平台 PG） | 管理端树视图、scope 缓存 | 目录同步只写成员，不直接写树 |
| 组织成员 | `org_membership`（平台 PG） | PDP 决策缓存、四库网关短 TTL 缓存 | 缓存 TTL 30–60s，敏感路径 fail-closed |
| 项目 | `project`（平台 PG） | 工作台/四库的项目视图 | 一个项目挂靠唯一组织节点 |
| 项目成员 | `project_member`（平台 PG） | 四库网关成员缓存 | owner 自动为成员；唯一 `(project_id, uid)` |
| Agent 身份 | `agent_identity`（平台 PG） | Agent 市场/管理端视图 | `agent_id` 稳定，`agent_version` 不可变 |
| Agent 凭据 | `agent_credential`（平台 PG + `key_ref`/`kid`/公钥/版本；私钥在部署方 Secret，经签名服务使用；KMS 可插拔） | 网关校验缓存 | 只存公钥/hash/`key_id`，不存私钥明文 |
| 会话归属 | `session_binding`（平台 PG） | C7/归档/网关的短 TTL 缓存 | 绑定是会话可见性的唯一依据 |
| 吊销状态 | `revocation_epoch`（平台 PG） | 各 PEP 本地缓存 | epoch 单调递增；缓存 TTL ≤30s |
| 审计 | `audit_events_v2`（R2） | 查询/导出视图 | 追加写，不更新 |

### 4.3 身份链数据流

```
[浏览器] --portal JWT--> [门户/LibreChat]
      --portal JWT--> [auth/exchange] --平台 assertion--> [C1 会话编排]
                                   |                         |
                                   v                         v
                            [org/project 校验]        [session_binding 写入]
                                                             |
                                                             v
                                                    [agent_registry 取凭据]
                                                             |
                                                             v
                                              [dsh-bridge openSession]
                                              （只传 cwd/home/sessionId）
                                                             |
                                                             v
                                                    [引擎进程（无 uid/org/token）]
                                                             |
                                      模型/工具调用 --> [外部模型端点（R7）/tool-gateway]
                                      工作负载身份 --> 端点适配层/工具网关映射 session_binding
                                                             |
                                                             v
                                                    [OBO 令牌（按需，短时效）]
```

### 4.4 身份链的四个“不得”

1. 门户 JWT 不得直接作为平台内部服务的授权凭据；必须交换成平台 assertion，`aud` 限定为平台内部受众。
2. 平台 assertion 不得携带角色/权限清单；角色**只从 PG `org_membership`** 实时或短缓存解析，assertion、OBO、请求体中的 `roles` 一律不作为授权依据，避免令牌成为权限快照。
3. `session_binding` 不得由客户端直接写入；只能由 C1 在验证 assertion 后写入。
4. 引擎不得持有 OBO 令牌；OBO 只在网关/下游调用瞬间使用，且单次有效。

---

## 5. 字段级数据契约

> 约定：所有表使用 UUIDv7 作为主键（`*_id`），时间戳为 UTC ISO8601；`version` 为乐观锁整数；`trace_id` 为 W3C traceparent 的 trace-id。敏感级别：S0 公开、S1 内部、S2 敏感、S3 机密（不得落普通日志）。

### 5.1 `org_node` 组织节点

| 字段 | 类型 | 必填 | 约束 | 示例 | 敏感 |
|---|---|---|---|---|---|
| `org_node_id` | UUID | 是 | 主键 | `0192...` | S1 |
| `parent_id` | UUID | 否 | 根节点为空；外键自引用 | `0192...` | S1 |
| `path` | TEXT | 是 | 物化路径，`/root/child/`；唯一 | `/acme/rd/` | S1 |
| `depth` | SMALLINT | 是 | 1..8（工程默认，可配） | `3` | S1 |
| `name` | TEXT | 是 | 1..128；同父下唯一 | `研发部` | S1 |
| `node_type` | TEXT | 是 | `root`/`company`/`dept`/`team` | `dept` | S1 |
| `status` | TEXT | 是 | `active`/`archived` | `active` | S1 |
| `version` | INTEGER | 是 | 乐观锁，从 1 开始 | `7` | S1 |
| `created_at`/`updated_at` | TIMESTAMPTZ | 是 | UTC | `2026-11-30T08:00:00Z` | S1 |
| `created_by`/`updated_by` | TEXT | 是 | `uid` 或 `system` | `u_1001` | S2 |
| `trace_id` | TEXT | 否 | 最近一次变更的 trace | `4bf9...` | S2 |

约束：`path` 必须以 `/` 开头和结尾；归档节点不得新增子节点；根节点唯一；删除只允许“无子节点、无成员、无项目”的空节点，且为逻辑删除。

### 5.2 `org_membership` 组织成员

| 字段 | 类型 | 必填 | 约束 | 示例 | 敏感 |
|---|---|---|---|---|---|
| `membership_id` | UUID | 是 | 主键 | `0192...` | S1 |
| `org_id` | UUID | 是 | 外键 `org_node` | `0192...` | S1 |
| `user_id` | TEXT | 是 | 门户 `uid`，不存姓名 | `u_1001` | S2 |
| `role` | TEXT | 是 | `org_operator`/`member` | `member` | S2 |
| `scope_path` | TEXT | 否 | 仅 `org_operator` 必填；必须是节点 `path` 的前缀 | `/acme/rd/` | S2 |
| `status` | TEXT | 是 | `active`/`suspended`/`removed` | `active` | S2 |
| `valid_from`/`valid_to` | TIMESTAMPTZ | 否 | `valid_to` 为空表示长期 | `2026-01-01T00:00:00Z` | S2 |
| `source_system` | TEXT | 是 | `manual`/`directory`/`scim` | `directory` | S1 |
| `source_version` | TEXT | 否 | 目录侧版本/ETag | `etag-88` | S1 |
| `manual_override` | BOOLEAN | 是 | 管理端修正后为 true；目录同步不得覆盖 | `false` | S1 |
| `override_reason` | TEXT | 否 | 管理端修正原因，≤200 | `目录误删，手工恢复` | S2 |
| `version` | INTEGER | 是 | 乐观锁 | `3` | S1 |
| `created_at`/`updated_at` | TIMESTAMPTZ | 是 | UTC | — | S1 |
| `created_by`/`updated_by` | TEXT | 是 | `uid` 或 `system` | `system` | S2 |
| `trace_id` | TEXT | 否 | — | — | S2 |

约束：**`org_membership` 是唯一运行时成员真相源（P-01）**；同一 `(org_id, user_id)` 至多一条 `active`；`removed` 为终态，重新加入必须新建行；`scope_path` 必须落在该节点子树内；成员状态变更必须写安全审计。目录同步只对 `org_membership` 做单向上写，不写 `org_node/project`，不删除行；`manual_override=true` 的行不得被目录同步覆盖，只有管理员显式清除该标记后才能恢复同步。管理端修正必须记录操作人、原因和 `source_version`。`legacy_owner=true` 的会话不属于任何真实成员，不能反向生成或覆盖成员行。

### 5.3 `project` 与 `project_member`

`project`：

| 字段 | 类型 | 必填 | 约束 | 示例 | 敏感 |
|---|---|---|---|---|---|
| `project_id` | UUID | 是 | 主键 | `0192...` | S1 |
| `org_node_id` | UUID | 是 | 外键 `org_node`，唯一挂靠 | `0192...` | S1 |
| `name` | TEXT | 是 | 1..128；同 owner 活跃项目唯一 | `客服知识库` | S1 |
| `description` | TEXT | 否 | ≤500 | — | S1 |
| `owner_user_id` | TEXT | 是 | 必须为 `active` 成员 | `u_1001` | S2 |
| `status` | TEXT | 是 | `active`/`archived` | `active` | S1 |
| `version` | INTEGER | 是 | 乐观锁 | `2` | S1 |
| `created_at`/`updated_at`/`archived_at` | TIMESTAMPTZ | 否 | UTC | — | S1 |
| `archive_reason` | TEXT | 否 | ≤200 | `owner_left` | S2 |

`project_member`：

| 字段 | 类型 | 必填 | 约束 | 示例 | 敏感 |
|---|---|---|---|---|---|
| `project_id` | UUID | 是 | 外键 | `0192...` | S1 |
| `user_id` | TEXT | 是 | 门户 `uid` | `u_1002` | S2 |
| `role` | TEXT | 是 | `owner`/`member`；owner 唯一 | `member` | S2 |
| `joined_at` | TIMESTAMPTZ | 是 | UTC | — | S1 |
| `added_by` | TEXT | 是 | `uid` 或 `system` | `u_1001` | S2 |

约束：唯一 `(project_id, user_id)`；owner 自动成为成员；owner 位不可直接移除，必须先转移；归档项目的成员写操作拒绝 `PROJECT_ARCHIVED`。

### 5.4 `agent_identity`

| 字段 | 类型 | 必填 | 约束 | 示例 | 敏感 |
|---|---|---|---|---|---|
| `agent_id` | TEXT | 是 | 稳定标识，`agt_` 前缀 + ULID | `agt_01J...` | S1 |
| `display_name` | TEXT | 是 | 1..64 | `客服助手` | S1 |
| `owner_type` | TEXT | 是 | `platform`/`org`/`project`/`user` | `org` | S1 |
| `owner_id` | TEXT | 是 | 对应 `org_node_id`/`project_id`/`uid` | `0192...` | S2 |
| `org_id` | UUID | 是 | 归属组织，用于配额/审计 | `0192...` | S1 |
| `status` | TEXT | 是 | `draft`/`active`/`deprecated`/`retired` | `active` | S1 |
| `current_version` | INTEGER | 是 | 指向不可变的 `agent_version` | `5` | S1 |
| `created_by`/`updated_by` | TEXT | 是 | `uid` | `u_1001` | S2 |
| `created_at`/`updated_at` | TIMESTAMPTZ | 是 | UTC | — | S1 |
| `version` | INTEGER | 是 | 乐观锁 | `2` | S1 |

约束：`agent_id` 全局唯一且不复用；`retired` 后不能再签发新凭据，但已开会话可在 TTL 内继续；`owner_id` 必须存在于对应表。

### 5.5 `agent_credential`

| 字段 | 类型 | 必填 | 约束 | 示例 | 敏感 |
|---|---|---|---|---|---|
| `credential_id` | UUID | 是 | 主键 | `0192...` | S1 |
| `agent_id` | TEXT | 是 | 外键 | `agt_01J...` | S1 |
| `agent_version` | INTEGER | 是 | 签发时的版本，不可变 | `5` | S1 |
| `environment` | TEXT | 是 | `dev`/`poc`/`prod` | `prod` | S1 |
| `credential_type` | TEXT | 是 | `jwt`/`mtls` | `jwt` | S1 |
| `key_id` | TEXT | 是 | 证书/托管密钥 `kid` | `k_2026_11` | S1 |
| `public_key_hash` | TEXT | 否 | mTLS 时存公钥 SHA-256 | `ab12...` | S2 |
| `status` | TEXT | 是 | `active`/`rotating`/`revoked`/`expired` | `active` | S1 |
| `issued_at`/`expires_at` | TIMESTAMPTZ | 是 | `expires_at` ≤ 会话 TTL 上限 | — | S1 |
| `revoked_at`/`revoke_reason` | TIMESTAMPTZ/TEXT | 否 | 吊销必填 | `key_rotation` | S2 |
| `issued_by` | TEXT | 是 | 服务标识 | `agent-registry` | S1 |
| `trace_id` | TEXT | 否 | — | — | S2 |

约束：私钥/密钥明文不落库；`jwt` 类型只存 `key_id` 与签发记录，验签走公钥/JWKS；同一 `(agent_id, agent_version, environment)` 至多两把 `active`（支持轮换重叠）；吊销后 30s 内所有 PEP 必须拒绝。

### 5.6 `session_binding`

| 字段 | 类型 | 必填 | 约束 | 示例 | 敏感 |
|---|---|---|---|---|---|
| `session_id` | TEXT | 是 | 平台会话 ID，主键 | `s_01J...` | S1 |
| `uid` | TEXT | 是 | 来自 assertion，不接受自报 | `u_1001` | S2 |
| `org_id` | UUID | 是 | 来自 assertion/成员校验 | `0192...` | S1 |
| `project_id` | UUID | 否 | 项目会话时必填 | `0192...` | S1 |
| `agent_id` | TEXT | 是 | 本会话使用的 Agent | `agt_01J...` | S1 |
| `agent_version` | INTEGER | 是 | 本会话锁定的版本 | `5` | S1 |
| `executor_id` | TEXT | 是 | `local`/`pc:<device_id>`/`pod:<pod_uid>` | `pod:p-abc` | S2 |
| `home_id` | TEXT | 是 | 工作区卷/目录标识 | `home_01J...` | S2 |
| `pod_uid` | TEXT | 否 | 云执行时必填，用于回收校验 | `3f2a...` | S2 |
| `assertion_id` | TEXT | 是 | 创建绑定的 assertion | `as_01J...` | S2 |
| `credential_id` | UUID | 是 | 本会话使用的 Agent 凭据 | `0192...` | S2 |
| `state` | TEXT | 是 | `pending`/`active`/`closing`/`closed`/`orphaned` | `active` | S1 |
| `legacy_owner` | BOOLEAN | 是 | 旧 key 会话为 true | `false` | S1 |
| `created_at`/`last_seen_at`/`closed_at` | TIMESTAMPTZ | 是/否 | UTC | — | S1 |
| `close_reason` | TEXT | 否 | `client`/`idle`/`admin`/`error` | `client` | S2 |
| `version` | INTEGER | 是 | 乐观锁 | `1` | S1 |

约束：`session_id` 全局唯一；`uid` 不可为空；`legacy_owner=true` 时 `uid` 存 `key:<digest>`，且只允许管理员读；`active` 状态必须有 `last_seen_at` 心跳；关闭后不可复活，恢复必须新建会话。

### 5.7 `revocation_epoch`

| 字段 | 类型 | 必填 | 约束 | 示例 | 敏感 |
|---|---|---|---|---|---|
| `scope_type` | TEXT | 是 | `platform`/`org`/`user`/`agent`/`project` | `user` | S1 |
| `scope_id` | TEXT | 是 | 对应主体 ID | `u_1001` | S2 |
| `epoch` | BIGINT | 是 | 单调递增，从 1 开始 | `42` | S1 |
| `reason` | TEXT | 是 | `logout_all`/`left_org`/`credential_leak`/`admin` | `left_org` | S2 |
| `updated_at` | TIMESTAMPTZ | 是 | UTC | — | S1 |
| `updated_by` | TEXT | 是 | `uid`/`system` | `u_admin` | S2 |

约束：主键 `(scope_type, scope_id)`；每次吊销 `epoch = epoch + 1`；PEP 校验 assertion/凭据中的 `revocation_epoch` 必须大于等于当前 epoch；缓存 TTL ≤30s；敏感路径 epoch 服务不可达时 fail-closed。

### 5.8 平台 assertion 声明

| 声明 | 类型 | 必填 | 约束 | 说明 |
|---|---|---|---|---|
| `schema_version` | string | 是 | `1.0` | 兼容演进 |
| `assertion_id` | string | 是 | ULID | 与 `jti` 分工：`assertion_id` 业务标识，`jti` 防重放 |
| `iss` | string | 是 | `dsh-platform` | 固定 |
| `aud` | string | 是 | `dsh-platform-internal` 或具体服务 | 不写成下游业务系统 |
| `sub` | string | 是 | 门户 `uid` | 人类主体 |
| `actor_type` | string | 是 | `user` | 人类为 `user`，Agent 为 `agent` |
| `delegated_for` | string | 否 | `uid` | 仅服务代表用户时使用，普通用户流不填 |
| `org_id` | string | 否 | UUID | 组织上下文；平台级操作可为空 |
| `project_id` | string | 否 | UUID | 项目上下文 |
| `session_id` | string | 否 | 平台会话 ID | 会话绑定后必填 |
| `auth_time` | number | 是 | Unix 秒 | 门户认证时间 |
| `iat`/`exp` | number | 是 | `exp-iat ≤ 900` | 默认 300s |
| `jti` | string | 是 | 随机 128bit | 防重放 |
| `trace_id` | string | 否 | W3C trace-id | 贯穿 |
| `kid`/`alg`/`signature` | string | 是 | `ES256` 或 `RS256` | 密钥轮换用 `kid` |

禁止：`roles`、`scopes`、`permissions` 不得写入 assertion；权限必须由 PDP 按 `sub + org + resource` 实时决策，角色只从 PG `org_membership` 解析。`delegated_for` 不得作为“代表任意同组织用户”的依据；它只用于已存在用户主动发起的代表场景，并必须落入 §5.10/§5.11 的委派策略与同意校验。

### 5.9 OBO 令牌声明

> P0 修复：OBO 的 `act.sub` 不是自由参数；只能由 active `session_binding.uid` 或用户 assertion 的 `sub` 派生，并且必须与 `session_id`、`agent_id`、`org_id` 同时匹配。

| 声明 | 类型 | 必填 | 约束 | 说明 |
|---|---|---|---|---|
| `iss` | string | 是 | `dsh-platform` | — |
| `sub` | string | 是 | `agent:<agent_id>` | 执行者 |
| `act` | object | 是 | `{ "sub": "<uid>" }` | 被代表用户，仅一层；必须来自 binding 或用户 assertion |
| `aud` | string | 是 | 下游服务标识 | 不能是 `*` |
| `scope` | string | 是 | 空格分隔，最小集合 | 例：`fourlib.read mcp.tool:x` |
| `org_id` | string | 是 | UUID；与 binding/策略一致 | — |
| `project_id` | string | 否 | 与 binding 一致 | 项目会话时必填 |
| `session_id` | string | 是 | 必须为 active `session_binding` | 不允许脱离会话签发 |
| `assertion_id` | string | 是 | 用户 assertion 或创建 binding 的 assertion | 审计关联 |
| `delegation_policy_id` | string | 是 | 命中的 active 策略 | 审计关联 |
| `consent_id` | string | 否 | 策略要求同意时必填 | 用户同意记录 |
| `delegation_id` | string | 是 | ULID | 本次委派审计关联 |
| `jti` | string | 是 | 随机 128bit | 下游单次校验 |
| `iat`/`exp` | number | 是 | 默认 120s，最大 300s | 短时效；不得超过策略/同意有效期 |

禁止：OBO 不得用于管理端动作、不得用于公网下游、不得再次委派（`act` 只能一层）；不得携带 `roles/scopes/permissions` 作为授权依据。

### 5.10 `delegation_policy` 委派策略

| 字段 | 类型 | 必填 | 约束 | 示例 | 敏感 |
|---|---|---|---|---|---|
| `delegation_policy_id` | UUID | 是 | 主键 | `0192...` | S1 |
| `org_id` | UUID | 是 | 外键 `org_node` | `0192...` | S1 |
| `agent_id` | TEXT | 是 | 外键 `agent_identity` | `agt_01J...` | S1 |
| `target_mode` | TEXT | 是 | `session_owner`/`explicit_consent`；**不支持 `any_org_member`** | `session_owner` | S1 |
| `allowed_scopes` | TEXT[] | 是 | 明确枚举，最多 32 项；禁止 `*` | `{fourlib.read}` | S2 |
| `require_consent` | BOOLEAN | 是 | `target_mode=explicit_consent` 时必须 true | `false` | S1 |
| `max_ttl_seconds` | INTEGER | 是 | 60..300 | `120` | S1 |
| `status` | TEXT | 是 | `active`/`disabled` | `active` | S1 |
| `version` | INTEGER | 是 | 乐观锁 | `1` | S1 |
| `created_by`/`updated_by` | TEXT | 是 | 管理员 | `u_admin` | S2 |
| `created_at`/`updated_at` | TIMESTAMPTZ | 是 | UTC | — | S1 |

约束：同一 `(org_id, agent_id)` 至多一条 `active`；默认无策略即拒绝（default deny）；策略只能收窄，不能授予角色或管理端动作；`target_mode=session_owner` 时目标必须等于 active binding 的 `uid`；`target_mode=explicit_consent` 时必须有匹配的 active `delegation_consent`；**“同一组织”本身不构成委派依据**。

### 5.11 `delegation_consent` 用户同意

| 字段 | 类型 | 必填 | 约束 | 示例 | 敏感 |
|---|---|---|---|---|---|
| `consent_id` | UUID | 是 | 主键 | `0192...` | S1 |
| `uid` | TEXT | 是 | 被代表用户；来自用户 assertion | `u_1002` | S2 |
| `org_id` | UUID | 是 | 与用户 assertion/成员一致 | `0192...` | S1 |
| `agent_id` | TEXT | 是 | 被同意的 Agent | `agt_01J...` | S1 |
| `delegation_policy_id` | UUID | 是 | 关联策略 | `0192...` | S1 |
| `scope` | TEXT[] | 是 | 必须 ⊆ 策略 `allowed_scopes` | `{fourlib.read}` | S2 |
| `scope_hash` | TEXT | 是 | `SHA-256(canonical(scope))`；唯一键组成部分 | `ab12...` | S1 |
| `session_id` | TEXT | 否 | 会话级同意时绑定；绑定后只对该会话有效 | `s_01J...` | S1 |
| `status` | TEXT | 是 | `active`/`revoked`/`expired` | `active` | S1 |
| `granted_at`/`expires_at`/`revoked_at` | TIMESTAMPTZ | 是/是/否 | `expires_at` ≤ 策略上限 | — | S1 |
| `assertion_id` | TEXT | 是 | 用户授权时的 assertion | `as_01J...` | S2 |
| `created_by` | TEXT | 是 | 必须为 `uid` 本人，Agent 不能代授 | `u_1002` | S2 |

约束：同一 `(uid, org_id, agent_id, session_id, scope_hash)` 至多一条 `active`；Agent 不能创建/扩大自己的同意；撤销同意立即递增该 `(uid, agent_id)` 的 OBO 拒绝缓存，已签发 OBO 最迟在 `exp` 失效；同意不得包含 `roles` 或管理端动作。

---

## 6. API 与事件契约

### 6.1 通用约定

- 前缀：对外 `/v1/`，内部 `/internal/`；管理端 `/admin/` 保持既有前缀。
- 请求头：`Authorization: Bearer <assertion>`；内部调用额外 `X-Internal-Token`（仅证明服务间调用，不替代 assertion）。
- 响应错误体：`{ "error": { "code": "...", "message": "...", "request_id": "...", "trace_id": "...", "retryable": false } }`。
- 所有写接口支持 `Idempotency-Key`（UUID），同一 key 在 24h 内返回首次结果。
- 所有时间 UTC ISO8601；`expires_at` 必须带时区。

### 6.2 `POST /v1/auth/exchange`

用途：用门户 JWT 换取平台 assertion。

请求：

```json
{
  "org_id": "0192...",
  "project_id": "0192...",
  "session_id": "s_01J...",
  "requested_ttl_seconds": 300
}
```

响应 200：

```json
{
  "assertion": "eyJ...",
  "assertion_id": "as_01J...",
  "expires_at": "2026-11-30T08:05:00Z",
  "uid": "u_1001",
  "org_id": "0192...",
  "project_id": "0192..."
}
```

错误：

| code | HTTP | 触发 | retryable |
|---|---|---|---|
| `IDENTITY_TOKEN_MISSING` | 401 | 无 Bearer | 否 |
| `IDENTITY_TOKEN_INVALID` | 401 | 签名/格式/`iss`/`aud` 不合法 | 否 |
| `IDENTITY_TOKEN_EXPIRED` | 401 | `exp` 已过 | 否 |
| `IDENTITY_ISSUER_MISMATCH` | 401 | `iss` 不是门户 | 否 |
| `IDENTITY_AUDIENCE_MISMATCH` | 401 | `aud` 不是平台 | 否 |
| `IDENTITY_MEMBERSHIP_REQUIRED` | 403 | 无 `active` 组织成员 | 否 |
| `IDENTITY_MEMBERSHIP_SUSPENDED` | 403 | 成员被暂停 | 否 |
| `IDENTITY_ORG_SCOPE_DENIED` | 403 | 目标组织越出 scope | 否 |
| `IDENTITY_PROJECT_ACCESS_DENIED` | 403 | 非项目成员 | 否 |
| `IDENTITY_EXCHANGE_RATE_LIMITED` | 429 | 交换过于频繁 | 是（按 `Retry-After`） |
| `IDENTITY_REVOCATION_UNAVAILABLE` | 503 | 吊销服务不可达 | 是（敏感路径已拒绝） |

幂等：同一 `Idempotency-Key` + 同一门户 JWT 在 60s 内返回同一 assertion；不同 body 复用 key 返回 409 `IDEMPOTENCY_KEY_REUSED`。

### 6.3 `GET /.well-known/jwks.json`

返回平台 assertion 验签公钥集合：`{ "keys": [{ "kid": "...", "kty": "EC", "crv": "P-256", "x": "...", "y": "..." }] }`。缓存 `Cache-Control: max-age=300`；`kid` 轮换保留旧公钥至少 2 个 TTL 周期。

### 6.4 `POST /v1/auth/obo`

用途：Agent 或集成在**已绑定的 active 会话**内代表用户申请 OBO 令牌。OBO 不提供“指定任意同组织用户”的能力。

调用方身份二选一：

- Agent 发起：`Authorization: Bearer <agent_credential>`，`actor_type=agent`；目标用户从 `session_binding.uid` 派生。
- 用户发起：`Authorization: Bearer <用户 assertion>`；目标用户从 assertion `sub` 派生，Agent 从 `session_binding.agent_id` 派生。

请求：

```json
{
  "target_uid": "u_1002",
  "audience": "fourlib-gateway",
  "scope": ["fourlib.read"],
  "session_id": "s_01J...",
  "reason": "user_requested_summary"
}
```

`target_uid` 仅作**一致性断言**，不是授权来源：可省略；若提供，必须等于从 `session_binding.uid` 或用户 assertion `sub` 派生的目标，否则 403 `OBO_TARGET_MISMATCH`。服务端不得接受请求体中的 `agent_id`、`org_id`、`roles` 作为授权依据。

校验顺序（不可交换）：

1. 校验 Agent 凭据或用户 assertion 的签名/有效期/吊销 epoch；Agent 凭据必须 `active` 且 `agent_identity.status=active`。
2. 读取 `session_id` 对应的 `session_binding`；必须 `state=active`，且 `legacy_owner=false`。不存在 404、非 active 409、legacy 403。
3. 目标用户：Agent 发起时取 `binding.uid`；用户发起时取 assertion `sub`，且必须等于 `binding.uid`。两者不一致 403 `OBO_TARGET_MISMATCH`。
4. 主体匹配：Agent 发起时 `binding.agent_id` 必须等于凭据的 `agent_id`；用户发起时直接取 `binding.agent_id`。`binding.org_id` 必须与用户当前 `org_membership(status=active)` 一致；项目会话还必须校验 `project_member`。任一不匹配 403 `OBO_SESSION_MISMATCH`。
5. 读取 `(org_id, agent_id)` 的 active `delegation_policy`；无策略、策略 disabled 或 `target_mode` 不在允许集合内 → 403 `OBO_POLICY_DENIED`。**默认拒绝；同一个 org 不是授权依据。**
6. 若策略要求同意，读取 active `delegation_consent`，匹配 `uid/agent_id/org_id/session_id/scope`；无同意 → 403 `OBO_CONSENT_REQUIRED`；同意过期/撤销 → 403 `OBO_CONSENT_INVALID`。
7. 请求 scope 必须同时 ⊆ 策略 `allowed_scopes` 与同意 scope；超出 → 403 `OBO_SCOPE_DENIED`。
8. 签发 OBO，写 `delegation_id`、`assertion_id`、`delegation_policy_id`、`consent_id`（如有）；exp 不得超过策略/同意剩余有效期。
9. 写安全审计 `identity.obo.issued`；任一失败写 `identity.obo.denied` 并带同一组关联 ID（可空）。

响应：

```json
{
  "obo_token": "eyJ...",
  "delegation_id": "dlg_01J...",
  "delegation_policy_id": "0192...",
  "consent_id": "0192...",
  "assertion_id": "as_01J...",
  "expires_at": "2026-11-30T08:02:00Z",
  "scope": ["fourlib.read"]
}
```

错误：`OBO_NOT_ALLOWED` 403、`OBO_SCOPE_DENIED` 403、`OBO_TARGET_INVALID` 403、`OBO_TARGET_MISMATCH` 403、`OBO_SESSION_NOT_ACTIVE` 409、`OBO_SESSION_MISMATCH` 403、`OBO_POLICY_DENIED` 403、`OBO_CONSENT_REQUIRED` 403、`OBO_CONSENT_INVALID` 403、`AGENT_CREDENTIAL_EXPIRED` 401、`AGENT_CREDENTIAL_REVOKED` 401。

### 6.4a 委派策略与用户同意接口

| 方法 | 路径 | 用途 | 鉴权 |
|---|---|---|---|
| POST | `/admin/delegation-policies` | 创建/更新 Agent 的委派策略 | `superadmin` 或组织 `org_operator`（scope 内） |
| GET | `/admin/delegation-policies` | 查询策略 | 管理员 |
| POST | `/v1/auth/consents` | 用户授予 Agent 在指定 scope/session 的代表权 | 用户 assertion 本人 |
| GET | `/v1/auth/consents` | 查看本人同意 | 用户 assertion 本人 |
| DELETE | `/v1/auth/consents/{consent_id}` | 撤销同意 | 用户 assertion 本人 |

- 策略创建/变更必须审计，记录 `actor/org_id/agent_id/before/after`；不得把 `target_mode` 设为“任意同组织成员”。
- 同意只能由 `uid` 本人创建，Agent 不能代授；同意 scope 只能收窄策略，不能扩大。
- 撤销同意后，新的 OBO 立即拒绝；已签发 OBO 不追回，但 `exp` 不得超过撤销前剩余有效期，下游按 `jti` 单次校验。

### 6.5 `POST /internal/sessions`

用途：C1 创建会话绑定并请求引擎 open。该接口只允许内部服务调用，且必须带 assertion。

请求：

```json
{
  "assertion": "eyJ...",
  "agent_id": "agt_01J...",
  "executor_preference": "pod",
  "project_id": "0192...",
  "labels": { "pool": "warm" }
}
```

响应 201：

```json
{
  "session_id": "s_01J...",
  "binding_state": "active",
  "agent_version": 5,
  "executor_id": "pod:p-abc"
}
```

行为顺序（不可交换）：

1. 验签 assertion，校验 `aud/exp/jti` 与吊销 epoch。
2. 校验 `org_membership` 与 `project_member`（如带 `project_id`）。
3. 校验 `agent_identity` 与 `agent_credential`（`active`、未过期、未吊销、environment 匹配）。
4. 生成 `session_id`，写 `session_binding(state=pending)`。
5. 调用 `EngineAdapter.openSession`（只传执行上下文）。
6. open 成功 → `state=active`；open 失败 → `state=closed`，best-effort release 调度器槽位，返回原始错误。

错误：`SESSION_BINDING_MISMATCH` 403、`SESSION_BINDING_CLOSED` 409、`AGENT_IDENTITY_UNKNOWN` 404、`AGENT_CREDENTIAL_EXPIRED` 401、`AGENT_CREDENTIAL_REVOKED` 401、`ENGINE_UNAVAILABLE` 503。

### 6.6 `GET /internal/sessions/{session_id}/binding`

用途：C7、归档、四库网关、外部模型端点适配层做读路径校验。

响应 200：

```json
{
  "session_id": "s_01J...",
  "uid": "u_1001",
  "org_id": "0192...",
  "project_id": "0192...",
  "agent_id": "agt_01J...",
  "state": "active",
  "legacy_owner": false,
  "executor_id": "pod:p-abc",
  "last_seen_at": "2026-11-30T08:00:00Z"
}
```

校验规则：绑定必须 `state=active`；调用方 assertion 的 `sub` 必须等于 `uid`，且 `agent_id/org_id` 与绑定匹配；或调用方是管理员且目标在 scope 内；或 OBO 的 `act.sub` 等于 `uid`，且 OBO `session_id/agent_id/org_id` 与绑定逐项匹配。`legacy_owner=true` 只允许 `superadmin` 读取。否则 403 `SESSION_BINDING_MISMATCH`；不存在 404 `SESSION_BINDING_NOT_FOUND`；已关闭 409 `SESSION_BINDING_CLOSED`。

### 6.7 `POST /internal/agents/{agent_id}/credentials:rotate`

请求：`{ "environment": "prod", "reason": "scheduled" }`。响应：`{ "credential_id": "...", "key_id": "...", "expires_at": "..." }`。旧凭据进入 `rotating`，重叠窗口默认 10 分钟，之后 `revoked`。需要管理端权限或发布流水线身份。

### 6.8 `POST /v1/auth/revoke`

请求：`{ "scope_type": "user|org|agent|project|platform", "scope_id": "...", "reason": "..." }`。仅管理员；执行后 `revocation_epoch + 1`，写安全审计。响应返回新 epoch。

### 6.9 事件

所有事件写入 R2 的规范事件/安全审计通道，至少包含 `event_id/trace_id/org_id/actor_type/actor_id/action/resource/decision/occurred_at`。

| 事件 | 触发 | 关键字段 |
|---|---|---|
| `identity.assertion.issued` | 交换成功 | `assertion_id, uid, org_id, project_id, exp` |
| `identity.assertion.rejected` | 交换失败 | `reason_code, iss, aud, jti?` |
| `identity.revocation.bumped` | 吊销 | `scope_type, scope_id, epoch, reason` |
| `identity.obo.issued` | OBO 签发 | `delegation_id, assertion_id, delegation_policy_id, consent_id?, agent_id, target_uid, session_id, audience, scope` |
| `identity.obo.denied` | OBO 拒绝 | `delegation_id?, assertion_id?, delegation_policy_id?, consent_id?, agent_id, target_uid?, session_id?, reason_code` |
| `session.binding.created` | 绑定创建 | `session_id, uid, org_id, agent_id, assertion_id, executor_id` |
| `session.binding.closed` | 绑定关闭 | `session_id, close_reason` |
| `session.binding.orphaned` | 孤儿判定 | `session_id, last_seen_at, pod_uid` |
| `agent.credential.issued` | 凭据签发 | `agent_id, agent_version, credential_id, key_id, exp` |
| `agent.credential.revoked` | 凭据吊销 | `agent_id, credential_id, reason` |

顺序要求：`session.binding.created` 必须在引擎 open 之前写（至少写入 pending）；`session.binding.closed` 必须在 release 之后写；`identity.revocation.bumped` 必须先于任何依赖新 epoch 的拒绝事件。

---

## 7. 状态机与跃迁

### 7.1 `org_membership`

状态：`active`、`suspended`、`removed`。

| 从 | 到 | 触发 | 守卫 | 副作用 | 非法 |
|---|---|---|---|---|---|
| — | `active` | 添加成员 | 组织 `active`；用户存在；无同组织 active 行 | 写审计；失效成员缓存 | 重复添加 |
| `active` | `suspended` | 管理员/目录同步 | 不能暂停最后一个 `org_operator` | 失效缓存；敏感路径立即拒绝 | 已 removed |
| `suspended` | `active` | 恢复 | 组织仍 `active` | 失效缓存 | — |
| `active`/`suspended` | `removed` | 移除/离职 | — | 递增该用户 epoch；写审计；不删除历史会话 | 已 removed |
| `removed` | `active` | 重新加入 | 必须新建行，不复用旧行 | 新 `membership_id` | 原地复活 |

### 7.2 `project`

状态：`active`、`archived`。

| 从 | 到 | 触发 | 守卫 | 副作用 |
|---|---|---|---|---|
| — | `active` | 创建 | owner 是 active 成员；同 owner 无重名 | 写审计 |
| `active` | `archived` | 运营员/超管 | owner 不能归档自己的项目 | 冻结成员写；写审计 |
| `archived` | `active` | 运营员/超管 | 挂靠组织仍 active | 恢复；写审计 |

非法：`archived` 下增删成员、改挂靠、转移 owner，返回 `PROJECT_ARCHIVED` 409。

### 7.3 `agent_identity`

状态：`draft`、`active`、`deprecated`、`retired`。

| 从 | 到 | 触发 | 守卫 | 副作用 |
|---|---|---|---|---|
| — | `draft` | 创建 | 名称唯一（同 owner） | — |
| `draft` | `active` | 发布/审批通过 | 至少一个版本；工具/模型配置合法 | 签发首个凭据 |
| `active` | `deprecated` | 管理员 | 无必须保留的 active 会话策略 | 停止新会话；已有会话 TTL 内继续 |
| `deprecated` | `retired` | 管理员 | 无 active 凭据 | 吊销全部凭据；禁止新会话 |
| `retired` | `active` | 不允许 | — | 只能新建 agent_id |

### 7.4 `agent_credential`

状态：`active`、`rotating`、`revoked`、`expired`。

| 从 | 到 | 触发 | 守卫 | 副作用 |
|---|---|---|---|---|
| — | `active` | 签发 | `agent_identity=active/deprecated`；environment 合法 | 写审计；公钥入 JWKS |
| `active` | `rotating` | 轮换 | 同一 Agent 版本至多两把 active | 新凭据签发；旧凭据继续验签到窗口结束 |
| `rotating` | `revoked` | 轮换窗口结束/手动 | — | 从 JWKS 移除；缓存失效 |
| `active`/`rotating` | `revoked` | 泄露/停用 | — | 递增 agent epoch；写安全审计 |
| `active`/`rotating` | `expired` | 到期 | — | 拒绝新调用；已建连可完成 |

非法：`revoked` 不能回到 `active`；`expired` 不能续期，只能新签。

### 7.5 `session_binding`

状态：`pending`、`active`、`closing`、`closed`、`orphaned`。

| 从 | 到 | 触发 | 守卫 | 副作用 |
|---|---|---|---|---|
| — | `pending` | C1 创建 | assertion/成员/Agent 校验通过 | 写审计；预留调度槽位 |
| `pending` | `active` | 引擎 open 成功 | 桥返回会话 ID | 记录 `engineRef` 映射；开始心跳 |
| `pending` | `closed` | open 失败 | — | best-effort release；返回原始错误 |
| `active` | `closing` | 客户端关闭/管理员 | — | 停止接受新 turn；取消在途 turn |
| `closing` | `closed` | 桥 DELETE + release 完成 | release 失败只记日志，不阻断 | 写审计；清缓存 |
| `active` | `orphaned` | 心跳超时/Pod 消失 | 超过 `orphan_grace`（默认 10min） | 读路径拒绝（管理员除外）；不自动删除 |
| `orphaned` | `active` | 恢复心跳/重新绑定 | 同一 `pod_uid` 或新 Pod 重建 | 写审计 |
| `closed` | `active` | 不允许 | — | 必须新建会话 |

非法：`closed` 不能复活；`pending` 不能直接读；`orphaned` 不能写入。

### 7.6 OBO 令牌生命周期

`issued` → `used` / `expired` / `revoked`。OBO 令牌不落库，仅记录 `delegation_id/assertion_id/delegation_policy_id/consent_id` 与签发/使用事件；下游按 `jti` 做单次校验缓存（TTL 内拒绝重复使用）。`session_binding` 关闭/孤儿、Agent 凭据吊销、策略 disabled、同意撤销都会使新的 OBO 拒绝；已签发 OBO 在 `exp` 到期前可完成当前调用，但不得续期。默认无策略、无同意即拒绝，不存在“同组织自动放行”。

---

## 8. 失败、重试、超时、补偿、幂等与并发

### 8.1 失败矩阵

| 场景 | 行为 | 用户可见 | 审计 |
|---|---|---|---|
| 门户 JWT 过期 | 401 `IDENTITY_TOKEN_EXPIRED`，不自动刷新 | 重新登录 | `identity.assertion.rejected` |
| 门户 JWKS 不可达 | 缓存公钥（≤5min）可继续验签；缓存失效则 503 | 稍后重试 | 同上 |
| 组织成员查询失败 | 敏感路径 fail-closed 403/503；只读展示可降级但标注 | 无权限/稍后重试 | `identity.membership.unavailable` |
| 吊销服务不可达 | 高风险管理动作拒绝；低风险读可受限于 30s 缓存 | 稍后重试 | `identity.revocation.unavailable` |
| 绑定写失败 | 不 open 引擎，返回 503 | 稍后重试 | `session.binding.failed` |
| 引擎 open 失败 | 绑定 `closed`，release 槽位，返回原始错误 | 按引擎错误提示 | `session.binding.closed` |
| 心跳丢失 | 10min 后 `orphaned`；读路径拒绝非管理员 | 会话不可用 | `session.binding.orphaned` |
| OBO 目标与 binding 不一致 | 403 `OBO_TARGET_MISMATCH`；不签发 | 工具不可用 | `identity.obo.denied` |
| OBO 会话非 active/legacy | 409/403；不签发 | 重新建立会话 | `identity.obo.denied` |
| OBO 无策略/无同意 | 403 `OBO_POLICY_DENIED`/`OBO_CONSENT_REQUIRED` | 需管理员配置或用户授权 | `identity.obo.denied` |
| OBO 下游拒绝 | 工具调用失败，不重试越权 | 工具不可用 | `identity.obo.denied` |
| Agent 凭据过期 | 401；不自动用旧凭据续期 | 重新建立会话 | `agent.credential.expired` |

### 8.2 重试与超时

- `auth/exchange`：客户端可重试；服务端幂等 60s；不自动重试门户调用。
- `POST /internal/sessions`：调用方可用 `Idempotency-Key` 重试；同一 key 返回同一 `session_id`；引擎 open 不自动重试（避免重复建 Pod）。
- `GET binding`：可重试；缓存 TTL 5s。
- OBO：不自动重试；下游 401/403 直接失败。
- 超时默认：exchange 3s；org 查询 2s；绑定写 3s；引擎 open 沿用桥 `timeoutMs`；OBO 签发 2s。均可配置。

### 8.3 补偿

- open 失败：删除 `pending` 绑定（逻辑置 `closed`）+ `resolver.release`，与现有 `BLK-10` 行为一致。
- close 失败：绑定先置 `closing`，桥 DELETE 失败重试一次；release 必须执行；最终置 `closed` 并记录 `close_error`。
- 成员移除：不删除历史会话；递增 user epoch；新请求拒绝；在途会话按策略（默认允许完成当前 turn，拒绝新 turn）。
- Agent 停用：不删除凭据记录；吊销全部 active；已有会话按 TTL 收敛。

### 8.4 幂等

- 所有写接口要求 `Idempotency-Key`；键范围 `(endpoint, key)`；存储 24h。
- `session_binding` 以 `session_id` 唯一；重复创建同一 `session_id` 返回已有记录（仅当 assertion 的 `sub` 与 `uid` 一致）。
- 吊销以 `(scope_type, scope_id, epoch)` 幂等；重复吊销返回当前 epoch。

### 8.5 并发与顺序

- 同一 `session_id` 的 open/close 串行化（DB 行锁或 `version` CAS）。
- 同一 `(org_id, user_id)` 的成员变更串行化；`active` 唯一约束兜底。
- 同一 `(agent_id, agent_version, environment)` 的凭据轮换串行化；最多两把 active。
- `session.binding.created` 先于引擎 open；`session.binding.closed` 后于 release。事件乱序由 `occurred_at + event_id` 兜底，读侧按 `session_id` 聚合。

---

## 9. 安全边界

### 9.1 威胁与控制

| 威胁 | 场景 | 控制 | 检测 | 剩余风险 |
|---|---|---|---|---|
| 伪造 assertion | 攻击者自签 `alg=none` 或换 `kid` | 固定算法白名单；JWKS `kid` 校验；拒绝 `alg=none`；`iss/aud/exp` 全验 | `identity.assertion.rejected` 突增 | 密钥泄露（靠身份密钥托管/轮换） |
| 重放 assertion | 截获内部 assertion 重放 | `jti` 缓存；绑定 `session_id`；TTL ≤900s；敏感动作单次 | 同 `jti` 多次使用 | 内部网络嗅探 |
| 越权 OBO | Agent 试图代表同组织任意用户 | 目标从 binding/用户 assertion 派生；session 必须 active 且 agent/org/user 匹配；`delegation_policy` 默认拒绝；需要同意时校验 `consent_id`；`aud` 白名单、scope 最小集；下游二次校验 `act/session/agent/org` | `identity.obo.denied` | 下游实现缺陷 |
| 会话劫持 | 拿到 `session_id` 读他人会话 | 绑定校验 `uid`；C7/归档/下载全走 binding；管理员需 scope | `SESSION_BINDING_MISMATCH` | 客户端设备被控 |
| 引擎 env 注入 | 通过 `metadata.env` 注入 `UID/TOKEN` | 删除 env 透传；桥侧 allowlist；非 local 拒绝未知 env | 启动期配置校验；审计 `engine.env.rejected` | 桥镜像被篡改（供应链） |
| 日志/审计泄漏 | token 被写进日志 | 统一脱敏；`token_id` 替代明文；审计 payload allowlist | `containsPlaintext` 类自检；日志扫描 | 第三方日志系统 |
| 多租户串读 | 用 A 组织身份读 B 组织会话 | binding `org_id` 校验；C7 按 org 过滤；四库成员校验 | 403 计数；审计 | 缓存过期窗口 |
| 离职未收敛 | 用户离职后仍可用旧 assertion | epoch 递增；TTL ≤900s；敏感路径实时校验 | `identity.revocation.bumped` | 最长 900s + 缓存 30s |
| 共享 key 泄露 | facade key 泄露 | 迁移到 assertion；legacy 仅管理员；轮换 key | 异常 principal 突增 | 迁移期双轨 |
| 内部 token 泄露 | `archive.internalToken` 泄露 | 内部 token 只证明服务；必须叠加 assertion；网络策略 | 无 assertion 的内部调用拒绝 | 内网横向移动 |
| MCP 令牌供应链 | 恶意 MCP server 窃取令牌 | 派生令牌 TTL 跟会话；`allowedTools` 最小；`tokenRef` 不落明文 | 工具越权拒绝 | 插件代码质量 |
| C7 全局 token | 拿到 token 读任意组织 | 目标态按查看者 assertion；token 只做服务认证 | C7 403/404 计数 | 迁移期 |

### 9.2 身份与权限边界

- **人类**：门户 JWT 只证明“登录过”，平台 assertion 才证明“当前平台会话的主体与组织上下文”。
- **服务**：内部 token 只证明“服务间调用”，不证明“代表谁”；必须叠加 assertion 或工作负载身份。
- **Agent**：`agent_identity` 是稳定主体，`agent_credential` 是短期凭据；Agent 不代表人类，除非有 OBO。
- **OBO**：只允许一层委派；目标只能来自 active binding 的 `uid` 或用户 assertion；必须命中 `delegation_policy`，需要时命中 `delegation_consent`；默认拒绝，不允许“同组织任意用户”；不允许再委派、不允许访问管理端。
- **管理员**：两档角色（`superadmin`/`org_operator`）只从 PG `org_membership` 解析，不写入 assertion/OBO；管理动作必须走 PDP（R2）。

### 9.3 密钥与凭据

- assertion 签名密钥按 **D-24（R1/D-24，P-06，用户已拍板 A）** 执行：部署方 Secret 引用起步，KMS 可插拔。平台只保存 `key_ref`/`kid`、公钥/验证材料与版本；私钥由 Secret 提供，经专用签名 sidecar/服务或严格受限只读挂载使用；业务 Pod 不可直接读取、不落库、不进日志；禁止 env/DB 自生成。R1 只依赖 `SigningKeyProvider`/`KeyRef` 接口（`sign`/`verify`/`describe`/`getPublicKey`/`rotate`/`revoke`/`health` 或等价），错误语义、超时、幂等与审计字段由接口约定；未来切 KMS/HSM 不改业务调用方。`kid` 轮换与旧公钥保留按 Secret 基线实现；**S3 Secret 安全控制验收前不得生产签发**。平台不托管模型/插件密钥（P-05 已取消、D-51 已取消），本链路平台签名按 P-06 A 实施。
- Agent `jwt` 凭据由平台签发，私钥仅存在于专用签名服务可读的 Secret 挂载或签名服务受控内存；业务 Pod（含引擎）不可读取私钥。接口不绑定 KMS/HSM 厂商 SDK；未来按 `kid`/版本双签过渡迁移，不要求一次性更换全部密钥。`mTLS` 凭据私钥只在工作负载文件系统（0600），不落镜像。
- OBO 令牌不落库；下游只缓存 `jti` 拒绝重复。
- 所有密钥/令牌不得进入审计 payload、日志、patch、工作区文件。

### 9.4 租户与数据面隔离

- `session_binding.org_id` 是会话的一级隔离维度；C7、归档、四库、外部模型端点适配层都按它过滤。
- `project_id` 是二级隔离；项目成员校验在网关侧做，不允许只靠前端隐藏。
- `legacy_owner=true` 的会话只允许 `superadmin` 读取；`org_operator` 也不可见，避免把历史共享 key 会话误归到某组织；迁移回退期间保留这些行，不删除、不静默升级。
- 跨组织管理员操作必须显式 `scope_path` 覆盖，且写审计。

---

## 10. 可观测性

### 10.1 指标

| 指标 | 类型 | 标签 | 用途 |
|---|---|---|---|
| `identity_exchange_total` | counter | `result`（ok/invalid/denied/rate_limited） | 交换成功率与拒绝原因 |
| `identity_exchange_latency_ms` | histogram | `result` | 交换延迟 |
| `assertion_verify_failures_total` | counter | `reason` | 伪造/过期/受众错误 |
| `obo_issued_total` / `obo_denied_total` | counter | `agent_id`, `audience`, `reason` | OBO 使用与拒绝 |
| `session_binding_total` | counter | `state`, `executor_type` | 绑定创建/关闭/孤儿 |
| `session_binding_lookup_latency_ms` | histogram | `caller` | 读路径性能 |
| `agent_credential_active` | gauge | `agent_id`, `environment` | 凭据数量与轮换 |
| `revocation_cache_age_seconds` | gauge | `scope_type` | 吊销收敛时延 |
| `legacy_session_reads_total` | counter | `caller` | 旧会话访问量，迁移进度 |

### 10.2 日志

- 每条日志带 `trace_id/request_id/session_id?/uid?/org_id?`；`uid/org_id` 在日志中可保留（S2），但不带 token。
- 交换失败日志只记 `reason_code/kid/iss/aud`，不记完整 JWT。
- OBO 日志记 `delegation_id/assertion_id/delegation_policy_id/consent_id/agent_id/target_uid/session_id/audience/scope`，不记 token。
- 引擎启动日志不得打印 env；桥侧对 env 做 allowlist 后再落日志。

### 10.3 Trace

- 入口创建 `trace_id`，沿 `auth/exchange → session.open → engine turn → model/tool call` 传递。
- Span：`identity.exchange`、`identity.obo`、`session.bind`、`engine.open`、`tool.call`、`model.call`。
- `session_binding` 写入 span 记录 `session_id/agent_id/executor_id`，不记录 token。

### 10.4 告警

| 告警 | 条件（工程默认） | 级别 |
|---|---|---|
| assertion 验签失败突增 | 5min 内 >20 次或 >5% | 安全 |
| OBO 拒绝突增 | 5min 内 >10 次 | 安全 |
| 吊销服务不可达 | 连续 3 次探测失败 | P1 |
| 绑定写失败率 | 5min >1% | P1 |
| 孤儿会话增长 | 1h 内 >10 个 | P2 |
| legacy 会话访问 | 任意非管理员访问 | 安全 |
| 凭据过期未轮换 | `expires_at - now < 24h` 且无新凭据 | P2 |

---

## 11. 测试与验收

### 11.1 测试分层

| 层级 | 范围 | 工具 | 是否可在本环境执行 |
|---|---|---|---|
| 单元 | 声明校验、状态机、scope 计算、脱敏 | vitest | 是 |
| 契约 | API 请求/响应、错误码、幂等 | vitest + supertest | 是 |
| 集成 | 身份交换 + 绑定 + 桥 open（mock 引擎） | vitest + mock adapter | 是 |
| 故障注入 | 身份密钥托管/JWKS/epoch/DB 不可达、时钟偏移 | mock/fault proxy | 部分 |
| 对抗 | 伪造、重放、越权、env 注入 | 安全用例集 | 是（本地） |
| 真机 | 生产 Kylin ARM64 + k3s + 内网 | 部署环境 | 否（待 PoC） |

### 11.2 Gate 与阻塞级别

| Gate | 名称 | 通过条件 |
|---|---|---|
| G-01 | 成员真相与目录同步 | `org_membership` 是唯一运行时真相；目录同步单向写入；`manual_override` 不被覆盖；管理端修正可审计 |
| G-02 | assertion 与角色边界 | assertion 可验签、不含 roles；角色只从 PG 成员表解析；令牌/时钟/密钥异常 fail-closed |
| G-03 | 会话绑定与引擎边界 | `session_binding` 状态、幂等、引擎 open/release 一致；引擎 env/cmdline/log 无身份与令牌 |
| G-04 | OBO 委派与同意 | 目标从 binding/assertion 派生；policy 默认拒绝；consent 本人授权；审计四 ID 完整 |
| G-05 | 吊销、legacy 与回退 | 吊销 30s 收敛；legacy 仅管理员；迁移回退不删除成员/legacy 行 |
| G-06 | 故障注入与对抗 | 依赖故障、伪造、重放、越权、env 注入均拒绝且留证 |

阻塞级别：**P0** = 未通过不得发布/上线；**P1** = 阶段门必须通过，书面风险接受方可临时豁免；**P2** = 记录项，不阻塞本期。

### 11.3 验收用例（AC-R1-01 起）

| ID | 场景类型 | 前置 | 步骤 | 可观察预期 | 证据产物 | 阻塞级别 | Owner | Gate |
|---|---|---|---|---|---|---|---|---|
| AC-R1-01 | 正向 | 门户 JWT 有效；`org_membership` active；`aud` 匹配 | `POST /v1/auth/exchange` | 200；assertion 可验签；`uid/org_id` 与成员行一致；无 `roles` | 响应、JWKS 验签日志、`identity.assertion.issued` 审计 | P0 | 身份后端 | G-02 |
| AC-R1-02 | 正向 | 用户为 `project_member` active | 携带 `project_id` 调 exchange | 200；`project_id` 写入 assertion/绑定；项目与组织一致 | 响应、项目成员查询、审计 | P1 | 身份后端 | G-01 |
| AC-R1-03 | 正向 | Agent `active`；凭据 `active`；会话请求合法 | `POST /internal/sessions` | 创建 `session_id`；binding `active`；引擎 open 调用一次 | binding 行、open 日志、`session.binding.created` 审计 | P0 | 平台后端 | G-03 |
| AC-R1-04 | 正向 | 同一 `Idempotency-Key` 重复提交 | 重试创建会话 | 返回同一 `session_id`；不重复 open；binding 仅一行 | 两次响应、binding 计数、open 计数 | P1 | 平台后端 | G-03 |
| AC-R1-05 | 正向 | active binding；policy `session_owner`；scope 子集 | `POST /v1/auth/obo` | 200；`target_uid=binding.uid`；OBO 可验签；审计含 `delegation_id/assertion_id/delegation_policy_id` | OBO 响应、下游验签、`identity.obo.issued` 审计 | P0 | 身份后端 | G-04 |
| AC-R1-06 | 正向 | policy `explicit_consent`；active consent 的 uid/agent/org/session/scope 全匹配 | 用户发起 OBO | 200；`consent_id` 写入响应/审计；scope 不超同意范围 | OBO 响应、consent 行、审计 | P0 | 身份后端 | G-04 |
| AC-R1-07 | 正向 | 同 AC-R1-05；请求省略 `target_uid` | 发起 OBO | 服务端从 binding 派生目标；签发成功；无“同组织任意用户”路径 | OBO 响应、审计 | P1 | 身份后端 | G-04 |
| AC-R1-08 | 正向 | active binding | 关闭会话 | `closing → closed`；release 调用一次；审计完整 | 状态行、release 日志、审计 | P1 | 平台后端 | G-03 |
| AC-R1-09 | 正向/边界 | 旧 key 会话 `legacy_owner=true` | `superadmin` 与普通用户分别读取 | `superadmin` 200；普通用户 403；不返回会话元数据 | 两次响应、审计 | P0 | 身份后端 | G-05 |
| AC-R1-10 | 正向/边界 | 成员行 `manual_override=true` | 目录同步尝试更新该行 | 行不被覆盖；同步跳过；写 `manual_override` 审计；`source_version` 不变 | 成员行、同步日志、审计 | P0 | 平台后端 | G-01 |
| AC-R1-11 | 正向 | 成员行未 override | 目录同步更新姓名/状态 | 只更新 `org_membership`；不写 `org_node/project`；版本递增一次 | 成员行、同步日志 | P1 | 平台后端 | G-01 |
| AC-R1-12 | 正向/安全 | Agent 凭据 active；会话 active | 吊销凭据后在 30s 内再次 exchange/OBO | 401/403；不签发；epoch 递增；旧 OBO 不续期 | 吊销审计、拒绝日志 | P0 | 安全/身份后端 | G-05 |
| AC-R1-13 | 正向/迁移 | `identity.mode=legacy/shadow` | 停止目录同步并回退 | `org_membership` 行保留；`legacy_owner` 行保留；不静默归到真实 uid；审计可查 | 迁移脚本输出、行数对账、审计 | P1 | 平台/运维 | G-05 |
| AC-R1-14 | 正向/安全 | exchange 成功 | 解析 assertion/OBO claims | 不含 `roles/scopes/permissions`；PDP 决策引用 PG `org_membership` 行 | assertion 解码、PDP 决策日志 | P0 | 安全/身份后端 | G-02 |
| AC-R1-15 | 正向/安全 | 引擎 Pod 启动并处理一次请求 | 扫描 env/cmdline/日志 | 不含 `uid/org_id/token/secret`；桥侧只按 `session_binding` 映射 | 扫描报告、Pod spec、日志样本 | P0 | 平台/安全 | G-03 |
| AC-R1-16 | 负向 | 无 Bearer / JWT 过期 / `aud` 错误 | 分别调 exchange | 401 `IDENTITY_TOKEN_MISSING`/`IDENTITY_TOKEN_EXPIRED`/`IDENTITY_AUDIENCE_MISMATCH` | 三组响应、审计 | P1 | 身份后端 | G-02 |
| AC-R1-17 | 负向 | 非成员 / 成员 `suspended` | 调 exchange | 403 `IDENTITY_MEMBERSHIP_REQUIRED`/`IDENTITY_MEMBERSHIP_SUSPENDED` | 响应、审计 | P0 | 身份后端 | G-01 |
| AC-R1-18 | 负向 | 用户不属于目标项目/跨组织 | 携带 `project_id` 调 exchange | 403 `IDENTITY_PROJECT_ACCESS_DENIED` | 响应、审计 | P0 | 身份后端 | G-01 |
| AC-R1-19 | 负向 | Agent 凭据过期/吊销 | 创建会话或调 internal binding | 401 对应错误码；不 open 引擎 | 响应、open 计数 | P0 | 平台后端 | G-05 |
| AC-R1-20 | 负向 | binding 不存在/已关闭；A 用户 assertion 读 B 会话 | 读取/关闭会话 | 404 / 409；跨用户 403 `SESSION_BINDING_MISMATCH` | 响应、审计 | P0 | 平台后端 | G-03 |
| AC-R1-21 | 负向 | OBO scope 超出 / `target_uid` 与派生目标不一致 | 调 OBO | 403 `OBO_SCOPE_DENIED`/`OBO_TARGET_MISMATCH`；不签发 | 响应、`identity.obo.denied` | P0 | 身份后端 | G-04 |
| AC-R1-22 | 负向 | 会话已关闭/孤儿/legacy | 调 OBO | 409 `OBO_SESSION_NOT_ACTIVE` 或 403；不签发 | 响应、审计 | P0 | 身份后端 | G-04 |
| AC-R1-23 | 负向 | OBO 的 agent/org/project 与 binding 不匹配 | 调 OBO | 403 `OBO_SESSION_MISMATCH` | 响应、审计 | P0 | 身份后端 | G-04 |
| AC-R1-24 | 负向 | 无 active `delegation_policy`，或 `target_mode=any_org_member` | 调 OBO | 403 `OBO_POLICY_DENIED`；默认拒绝 | 响应、策略查询日志 | P0 | 身份后端 | G-04 |
| AC-R1-25 | 负向 | 策略要求同意但无 active consent / consent 过期撤销 / Agent 自建同意 | 分别调 OBO 或 consent API | 403 `OBO_CONSENT_REQUIRED`/`OBO_CONSENT_INVALID`；Agent 自建 403；撤销后新 OBO 拒绝 | 响应、consent 行、审计 | P0 | 身份后端 | G-04 |
| AC-R1-26 | 负向 | assertion/OBO 携带 `roles`；请求体自报 `user/roles` | 调 exchange/OBO | 字段被忽略；决策仍按 PG 成员表；响应不因自报提权 | 响应、PDP 日志 | P0 | 安全/身份后端 | G-02 |
| AC-R1-27 | 负向/安全 | `manual_override=true` 行被批量同步覆盖或删除 | 执行恶意/错误同步 | 行保留；同步拒绝/跳过；安全审计；不删除成员 | 成员行、审计、告警 | P0 | 平台/安全 | G-01 |
| AC-R1-28 | 负向/边界 | `legacy_owner=true` 行存在 | 普通用户枚举会话 | 403；不泄露会话元数据/存在性 | 响应、审计 | P0 | 身份后端 | G-05 |
| AC-R1-29 | 故障注入 | JWKS 不可达且缓存过期 | 调 exchange | 503；不降级为跳过验签；告警 | 响应、指标、日志 | P0 | 身份/运维 | G-02 |
| AC-R1-30 | 故障注入 | 成员查询超时 | 敏感路径与读展示分别请求 | 敏感路径 503/403；读展示可降级但明确标注 stale | 响应、指标 | P1 | 平台/运维 | G-01 |
| AC-R1-31 | 故障注入 | revocation epoch 不可达 | 高风险/低风险请求 | 高风险拒绝；低风险最多 30s 缓存；不无限放行 | 响应、缓存指标 | P0 | 安全/运维 | G-05 |
| AC-R1-32 | 故障注入 | 绑定 DB 写失败 | 创建会话 | 不 open 引擎；503；无半绑定 | 响应、open 计数、DB 日志 | P0 | 平台后端 | G-03 |
| AC-R1-33 | 故障注入 | 引擎 open 失败 | 创建会话 | binding 置 closed；release 调用一次；错误上抛 | binding 行、release 日志 | P1 | 平台后端 | G-03 |
| AC-R1-34 | 故障注入 | 桥 DELETE 失败 | 关闭会话 | release 仍执行一次；binding 最终 closed；错误上报 | 状态行、release 日志 | P1 | 平台后端 | G-03 |
| AC-R1-35 | 故障注入 | 身份密钥托管不可用 | exchange | 503；不签发未签名 assertion；告警 | 响应、指标 | P0 | 安全/运维 | G-02 |
| AC-R1-36 | 故障注入 | 时钟偏移 +120s / +30s | 调 exchange | +120s 拒绝；+30s 通过 | 响应、审计 | P0 | 身份后端 | G-02 |
| AC-R1-37 | 对抗 | `alg=none`、HS256 混淆、`kid` 不存在 | 构造 JWT 调 exchange | 全部拒绝；不泄露密钥信息 | 响应、安全日志 | P0 | 安全 | G-02 |
| AC-R1-38 | 对抗 | 同一 `jti` 重放到不同 `session_id` | 重放 assertion | 拒绝；审计 `jti` 冲突 | 响应、审计 | P0 | 安全 | G-02 |
| AC-R1-39 | 对抗 | 伪造 `act.sub` 或复用他人 `session_id` | 构造 OBO | 签发前 `OBO_TARGET_MISMATCH`/`OBO_SESSION_MISMATCH`；下游逐项校验失败 | 响应、下游日志 | P0 | 安全 | G-04 |
| AC-R1-40 | 对抗 | OBO 二次委派（嵌套 `act`）；Agent 试图代表同组织任意用户 | 构造 OBO | 嵌套拒绝；任意用户目标无法派生，403，不签发 | 响应、审计 | P0 | 安全 | G-04 |
| AC-R1-41 | 对抗 | `metadata.env` 注入 `UID/TOKEN` | 创建会话/桥 open | 桥侧拒绝；审计；引擎 env 不含注入值 | 请求、Pod spec、审计 | P0 | 平台/安全 | G-03 |
| AC-R1-42 | 对抗 | 猜测跨租户 `session_id` | 读取/关闭 | 403/404；不泄露存在性；审计 | 响应、审计 | P0 | 平台后端 | G-03 |
| AC-R1-43 | 对抗 | 审计 payload 注入 token/secret | 触发审计并导出 | 导出不含明文；脱敏规则命中 | 导出样本、扫描报告 | P1 | 安全/审计 | G-06 |

### 11.4 验收判据

- AC-R1-01～15 正向必须全过；AC-R1-16～28 负向安全用例全部按错误码拒绝；AC-R1-29～36 故障注入不得出现“跳过校验/默认放行”；AC-R1-37～43 对抗用例不得提权或泄露。
- 所有 P0 用例必须通过；P1 未通过只能由项目负责人书面接受风险并登记最晚关闭点。
- 任意用户数据面请求都能追溯到 `uid + org_id + session_id`。
- OBO 目标只能从 active binding 或用户 assertion 派生；`target_uid` 自报不能改变授权；无策略/无同意默认拒绝；审计包含 `delegation_id/assertion_id/consent_id`。
- assertion/OBO 均不含 `roles`；角色决策可追溯到 PG `org_membership` 行。
- 引擎进程环境/命令行/日志中不存在 `uid/org_id/token/secret`（用扫描脚本验收）。
- 旧 key 会话只能管理员访问；迁移开关可回退；`legacy_owner` 行在回退后仍保留。
- 安全审计事件完整率 100%（抽样对账）；每个 Gate 至少有一个 P0 用例通过。

---

## 12. 迁移、兼容、灰度与回滚

### 12.1 迁移模式

`identity.mode` 三档：

| 模式 | 行为 | 适用 |
|---|---|---|
| `legacy` | 只认 facade key；不要求 assertion；新会话标 `legacy_owner=true` | 现状/回滚 |
| `shadow` | 有 assertion 则校验并记录差异，但决策仍按 key；无 assertion 放行 | 灰度验证 |
| `enforce` | 用户数据面必须 assertion；无 assertion 拒绝；legacy 只读且仅管理员 | 目标态 |

切换顺序：`legacy → shadow（≥1 周）→ enforce`。`shadow` 期间必须对比“key principal”和“assertion subject”，差异率 >1% 阻断升级。

### 12.2 数据迁移

1. 建表：`org_node`、`org_membership`、`project`、`project_member`、`agent_identity`、`agent_credential`、`session_binding`、`revocation_epoch`、`delegation_policy`、`delegation_consent`。
2. 回填组织：创建根节点；按现有 owner 归属生成默认组织/项目；`fourlib_*_ownership` 的 owner 映射为 `project.owner_user_id`。目录同步只写 `org_membership`，不写 `org_node/project`。
3. 回填成员：现有用户至少一条 `member` 行；管理员映射 `org_operator` 或 `superadmin`（管理角色与组织角色分离，见 04）。管理端修正的行置 `manual_override=true` 并记录原因；后续目录同步不得覆盖。
4. 回填 Agent：现有 `agentPreset` 生成 `agent_identity`（`owner_type=platform`），版本 1，签发凭据。
5. 回填会话：对仍 active 的内存会话，能拿到 `uid` 的写 `session_binding`；拿不到的标 `legacy_owner=true`，仅 `superadmin` 可读；不回填为任何真实用户。
6. 不迁移令牌明文：MCP 令牌仍内存，重启即失效；新会话重新签发。
7. P-01 回退保留：停止目录同步不回删 `org_membership`；`legacy_owner=true` 行不删除、不改写；`manual_override` 标记保留；回退后只影响新写入路径，历史审计仍可查。

### 12.3 兼容

- `facade` 保留 key 入口，但只作为 `legacy` 模式；响应头加 `X-Identity-Mode: legacy`。
- `/internal/sessions` 保留 `x-internal-token`，但 `enforce` 下必须叠加 assertion；否则 401。
- C7 保留全局 token 作为服务认证，但 `enforce` 下必须带查看者 assertion；否则 403。
- 旧客户端不传 `org_id` 时，使用用户主组织（默认组织）；不自动创建组织。

### 12.4 灰度

- 按组织灰度：先内部组织，再试点客户，最后全量。
- 按接口灰度：先 `auth/exchange` 读路径，再 `session.open` 写路径，再 C7/归档读路径。
- 每阶段观察：交换成功率、403 率、绑定失败率、legacy 访问量、P95 延迟。

### 12.5 回滚

- `enforce → shadow`：新请求不再强制 assertion；已建绑定保留；不删除表。
- `shadow → legacy`：仅恢复 key 入口；不回退已签发 assertion；旧会话仍 `legacy_owner`。
- P-01 回退：停止目录同步不回删成员；`org_membership` 仍为运行时真相；`manual_override` 与 `legacy_owner` 保留；回退不把旧会话归到真实用户。
- 禁止回滚动作：删除组织/成员表、把 legacy 会话静默归到某 uid、恢复共享 key 作为用户身份、清空 `delegation_policy/consent` 以绕过 P0。
- 回滚必须写审计 `identity.mode.changed`，记录操作人、旧值、新值、原因。

---

## 13. 决策、依赖、风险与开放项

### 13.1 既有决策引用

| 编号 | 内容 | 对 R1 的影响 |
|---|---|---|
| D-06（04 既有） | owner-only 与 org_membership 的过渡：目标 A（org_membership），过渡 B（owner-only），任何模式 fail-closed | 目标 A 已由 P-01（规范号 D-23（R1/D-23））拍板为唯一运行时真相；过渡 B 仅限迁移/回退期的旧入口，不是与 A 并列的运行时模式；成员表不可用时拒绝，不放行 |
| D-13（04 既有；已由 P-05 取代） | 原“生产只用特定内网模型、V-88 关闭前不发布” | **不再作为 R1 目标态**：生产按部署配置消费外部模型端点；不自建中间网关；Agent 凭据 `aud` 不再包含模型端点中间层；不要求特定内网模型 |
| D-16（04 既有；R1 安全事项；P-06） | 签名密钥托管与轮换 | **用户已拍板（P-06，2026-11-30；A）**：R1 的 assertion/Agent 凭据签名与审计锚点密钥统一按 `SigningKeyProvider`/`KeyRef` 接口管理；部署方 Secret 引用起步，KMS 可插拔；平台只存 `key_ref`/`kid`/公钥/版本，私钥不落库/日志、业务 Pod 不可读；S3 Secret 控制验收前 R1 生产 No-Go |
| D-19（04 既有）/D-20（04 既有） | 规范事件骨干、顺序与幂等 | R1 事件写入 R2/规范事件通道，不另建总线 |

### 13.2 新增决策（已拍板/工程默认）

| 编号 | 问题 | 推荐 | 影响 | 最晚决策点 | 是否需拍板 |
|---|---|---|---|---|---|
| D-22（R1/D-22） | 引擎到工具网关的工作负载身份形态；模型调用是否经过平台网关 | **工程默认（2026-11-30）**：平台工具网关使用 Pod projected service account token（文件挂载，`aud=tool-gateway`）+ 工具网关映射 `session_binding`；**模型调用由 R7 按部署配置直连外部端点，不走平台工具网关/模型网关**；备选 mTLS SVID 仅 PoC；禁止用户令牌进引擎 | 引擎边界、密钥落点、工具网关校验复杂度 | 工程默认（不占用户决策） | 否（工程默认，纳入生产安全验收） |
| D-23（R1/D-23） | 组织成员数据源与同步方式 | **已拍板（P-01）**：平台 PG `org_membership` 为唯一运行时真相源；目录同步单向写入，不覆盖 `manual_override=true`；管理端可修正并审计；不做实时 SCIM 阻塞；旧 key 会话 `legacy_owner=true` 仅 `superadmin`，迁移回退保留 | 决定成员一致性、离职收敛时延、管理端交互 | 已拍板（2026-11-30） | 否（已拍板） |
| D-24（R1/D-24） | assertion/Agent 凭据签名密钥托管；平台是否托管模型/插件密钥 | **用户已拍板（P-06，2026-11-30）：A 部署方 Secret 引用起步，KMS 可插拔**：平台只存 `key_ref`/`kid`/公钥/版本；私钥在部署方 Secret，经签名 sidecar/服务或受限只读挂载；业务 Pod 不可读、不落库/日志；`SigningKeyProvider`/`KeyRef`；`kid` 轮换；禁止 env/DB 自生成；平台不托管模型/插件密钥（P-05/D-51 已取消） | 决定密钥泄露风险、安全责任与运维复杂度；S3 Secret 控制验收前 R1 生产 No-Go（非因拍板状态） | R1 生产部署前（S3 安全验收）；状态已拍板（P-06：A） | 是（用户 P-06，已拍板） |

### 13.3 依赖

- R2：PDP 需要 R1 的 `subject/org/project`；安全审计需要 R1 的事件。
- R7：外部模型端点接入需要 `session_binding` 映射与 usage 的 `org_id/user_id`；工具网关需要工作负载身份；不再依赖自建中间网关。
- R8：账本需要 `org_id/user_id/agent_id` 归因。
- 管理平台：组织/成员/项目页面、`delegation_policy` 配置与审批队列。
- 门户：JWT claims 必须包含稳定 `uid`、`iss`、`aud`、`exp`；若门户不提供，需要网关适配。
- 部署：按 P-06 A 部署签名 sidecar/服务、只读 Secret 卷、专用 SA 与最小 RBAC；平台侧只保存 `key_ref`/`kid`/公钥/版本；KMS/HSM 通过同一 `SigningKeyProvider` 接口预留可插拔，不锁定厂商。JWKS 端点、网络策略（引擎不能直连公网）。S3 完成 Secret 控制与签名/验签/轮换/吊销/恢复验收。

> **P-06 门禁**：P-06 已拍板 A，R1 可按 Secret 基线实施与预生产验证；**S3 Secret 安全控制（最小 RBAC/只读卷/专用 SA/访问审计/轮换/吊销/备份恢复/break-glass）未验收前，R1 生产门禁 No-Go**，不得以临时密钥签生产数据。不得把 Secret 级保护写成 HSM 级，也不得把“已拍板”写成“已实现”。

### 13.4 风险

| 风险 | 概率 | 影响 | 缓解 |
|---|---|---|---|
| 门户 JWT claims 不足 | 中 | 无法稳定映射 uid | 先做 claims 盘点；必要时在门户侧加自定义 claim |
| 组织成员数据不一致 | 高 | 越权/误拒 | PG 为真相源；同步幂等；对账任务；敏感路径 fail-closed |
| 迁移期双轨混乱 | 中 | 旧会话被误访问 | `legacy_owner` 强制；开关审计；灰度 |
| 吊销收敛慢 | 中 | 离职用户短期可用 | TTL ≤900s；缓存 ≤30s；敏感动作实时 |
| C7 全局 token 迁移 | 中 | 读路径越权 | 先加 assertion 校验，再撤全局 orgId |
| 引擎 env 透传改造影响现有插件 | 中 | 插件缺环境变量 | 桥侧 allowlist；插件改用 `${credential:REF}` 或平台下发文件 |
| 身份密钥托管不可用 | 低 | 无法签发 | 多副本/健康检查/超时降级；只读校验可用旧公钥；不得以临时密钥签生产数据 |
| Secret 级保护低于 HSM/签名服务被攻破 | 中 | 私钥泄露或横向移动可伪造 assertion/Agent 凭据；R1 生产受 S3 控制验收约束 | 最小 RBAC、只读卷、专用 SA、访问审计、轮换/吊销、break-glass；KMS 迁移保留 `kid`/版本可回滚；S3 验收 |

### 13.5 开放项

1. 门户 JWT 的实际 claims 结构、`uid` 是否稳定、是否支持 `aud` 定制——待源码/联调确认。
2. `org_node` 深度上限、根节点命名、默认组织策略——待产品确认。
3. 成员同步是推送还是轮询、周期多少——待目录侧确认。
4. Agent 凭据是 JWT 还是 mTLS、是否支持 SPIFFE——D-22 按工程默认；mTLS/SPIFFE 仅 PoC 备选。
5. 平台签名密钥的 KMS/HSM 具体产品与接入方式——P-06 已拍板 A（Secret 起步），KMS 按需后续评估；不改变 `SigningKeyProvider`/`KeyRef` 调用方接口。
6. 旧 key 会话的保留期限与清理策略——待合规/产品确认。
7. C7 查看者 assertion 的获取方式（前端直传/后端代理）——待 C7 详细设计。
8. `revocation_epoch` 的存储与多副本一致性——本期单副本可内存+PG；多副本再评估。

---

## 14. 设计—代码差距矩阵

> 说明：本矩阵用于排期与验收，不代表任何一项已实现。责任角色为建议，最终以项目排期为准。

| 目标能力 | 目标态 | 当前实现 | 差距 | 依赖 | 责任角色 | 验收证据 |
|---|---|---|---|---|---|---|
| 门户 JWT 校验 | 验签 + `iss/aud/exp` + `uid` | 无 | 全量 | 门户 claims | 后端/身份 | 交换成功/失败用例 |
| 平台 assertion | 签发/验签/JWKS/`kid` 轮换 | 无 | 全量 | 身份密钥托管 | 后端/安全 | JWKS 契约测试；伪造用例 |
| 组织树 | `org_node` + 子树 scope | 无 | 全量 | PG | 后端 | 表约束、scope 用例 |
| 组织成员 | `org_membership` + 状态机 | 无 | 全量 | 目录/管理端 | 后端/产品 | 成员状态用例 |
| 项目/成员 | `project`/`project_member` | `fourlib_*_ownership` 单人 owner | 成员制、归档、校验接口 | PG | 后端 | 项目成员契约测试 |
| 会话绑定 | PG `session_binding` + executor/home/pod | 内存 `SessionService.handles`；C7 依赖内存 owner | 持久化、字段、读路径校验 | PG | 后端 | 重启后绑定仍可查 |
| Agent 身份 | `agent_identity` + 版本 | `agentPreset` 参数 | 全量 | 注册表 | 后端/Agent 平台 | 身份生命周期用例 |
| Agent 凭据 | 短期、轮换、吊销 | 共享 facade key | 全量 | 密钥托管 | 后端/安全 | 轮换/吊销用例 |
| OBO | 签发/校验/审计 | 无 | 全量 | Agent 凭据、下游 | 后端/安全 | OBO 正负用例 |
| 引擎边界 | 只传 `cwd/home/sessionId/modelAlias` | `metadata.env` 透传；`openSession` 收 `userId` | 删除 env、改请求体、桥 allowlist | 桥改造 | 后端/引擎 | 引擎 env 扫描为空 |
| 吊销 | epoch + 缓存 | MCP 内存吊销 | 全量 | PG/缓存 | 后端 | epoch 收敛用例 |
| 审计主体 | `actor_id/org_id/decision` | key 摘要；无 org | 字段与写入 | R2 | 后端 | 审计抽样对账 |
| C7 查看者 | assertion + binding | 全局 token + 全局 orgId | 全量 | C7 | 后端 | 跨租户 403 用例 |
| 管理端角色 | 两档 + scope | 单 token | 角色与 scope | 组织模块 | 后端/管理端 | 角色矩阵用例 |
| 内部服务身份 | assertion/工作负载 | 共享 internal token | 叠加 assertion | 部署 | 后端/运维 | 无 assertion 拒绝 |
| 迁移开关 | `legacy/shadow/enforce` | 无 | 全量 | 配置 | 后端/运维 | 灰度与回滚演练 |
