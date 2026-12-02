# 04 AaaS 前沿对齐的重新设计方案

| 项 | 内容 |
| --- | --- |
| 文档编号 | 04（AaaS 大评审材料） |
| 版本 | v1.0（可评审设计稿） |
| 日期 | 2026-11-30 |
| 定位 | 从“知道差哪些”推进到“决定怎么改”：目标设计、接口契约、迁移路径、Gate 与验收 |
| 输入 | 00 交付摘要、01 项目设计大评审、02 AaaS 前沿差距与研改清单；快照 01 基线及专项 |
| 纪律 | 只新建本文；未改 00–03、快照、源码、基线、配置或 Git；未安装依赖、启动服务、运行测试 |
| 编号说明 | 本文 R1–R9 是**重设计包**，与基线/01 中引擎组件 R1–R11 不是同一编号体系；引用时写“重设计包 R3”或“引擎 R11” |

> **核心结论：保留五层、三形态一套代码、一人一 Pod、引擎不认识用户/无状态、四库四作用域、NATS 真相源、共用审批和 owner/operator 分权。真正需要重设计的是三件事：Agent 身份模型、模型调用入口、规范事件模型与分发机制。AG-UI 只是规范事件流上的前端投影，不是架构升级本身。**

---

## 0 管理层摘要

### 0.1 一页纸决策表

| 类别 | 数量 | 含义 | 30 条研改项 | 主 R 包 | 为什么 |
| --- | ---: | --- | --- | --- | --- |
| 保留 | 5 | 方向正确，冻结并补证据/实现/回归 | A-15、A-17、A-18、A-23、A-28 | R4/R2/R6/R9 | MCP 契约、共用审批、插件准入、默认关闭采集、无 tenant 层的租户就绪契约是优势 |
| 补齐 | 17 | 方向正确但缺组件或控制 | A-01、A-02、A-03、A-04、A-05、A-06、A-08、A-09、A-11、A-13、A-20、A-21、A-22、A-24、A-26、A-27、A-29 | R1–R9 | 在既有骨架上补策略、身份、工具、记忆、trace、评估、成本与服务目录 |
| 重设计 | 3 | 现有模型不成立或与前沿/内网约束冲突 | **A-07、A-10、A-14** | R1/R3/R7 | Agent 独立身份；规范事件骨干＋持久执行；唯一模型网关 |
| 暂缓 | 5 | 本期不建设，保留触发条件与接口 | A-12、A-16、A-19、A-25、A-30 | R3/R4/R5/R9 | 高可用、A2A、边缘规模化、记忆质量平台、多租户硬隔离依赖规模或外部条件 |

**分类调整说明**：AaaS 专家初稿将 A-10 归“补齐”；按用户纠偏，规范事件模型、事件分类、标识、顺序、回放、投递语义和 schema 演进属于**事件架构重设计**，因此本稿将 A-10 调整为“重设计”。最终统计为 **保留 5／补齐 17／重设计 3／暂缓 5**。

### 0.2 A-01～A-30 逐项归类

| 编号 | 研改项 | 分类 | 优先级 | 主 R | 本期动作与理由 |
| --- | --- | --- | --- | --- | --- |
| A-01 | 策略矩阵与默认拒绝 | 补齐 | P0 | R2 | 建服务端 PDP、版本化矩阵、观察→强制、≥40 用例 |
| A-02 | 会话—用户—执行位置绑定 | 补齐 | P0 | R1 | 替代共享 key principal，落 `sid↔uid↔executor` 与 8 类越权 |
| A-03 | 工具网关参数级授权 | 补齐 | P0 | R4 | 所有工具经 MCPHub，schema/危险参数/配额/审计 |
| A-04 | 高风险动作分级审批 | 补齐 | P1 | R2 | 扩 M1 `object_type=action`，四眼、超时拒绝 |
| A-05 | 记忆治理补口 | 补齐 | P1 | R5 | 来源、读取审计、导出预留；删除边界待裁决 |
| A-06 | OAuth 2.1 资源服务器最小姿态 | 补齐 | P1 | R1 | RFC 9728/8707/9207、audience/iss、Key 双栈 |
| A-07 | Agent 独立身份与短期凭证 | **重设计** | P1 | R1 | 从集成共享 Key 改为每发布 Agent 身份＋OBO |
| A-08 | 供应链签名、SBOM、工具描述锁定 | 补齐 | P0 | R4 | 离线签名、验签、只读包目录、描述哈希 |
| A-09 | 红队与滥用测试集 | 补齐 | P1 | R6 | 15 条 ASI01–ASI10 用例并入回归 |
| A-10 | 持久执行与规范事件骨干 | **重设计** | P0 | R3 | 统一 canonical events、检查点、租约、幂等、死信；AG-UI 只是投影 |
| A-11 | RTO/RPO 与恢复演练 | 补齐 | P1 | R3 | 五类有状态组件定目标并演练 |
| A-12 | L2 副本/NATS 集群评估 | 暂缓 | P2 | R3 | 本期接受单点，触发条件出现再评估 |
| A-13 | 工具执行沙箱强化 | 补齐 | P2 | R4 | egress allowlist、最小挂载、资源/syscall 限额 |
| A-14 | 模型网关与降级 | **重设计** | P2 | R7 | 从公网 patch 直连改为唯一内网网关＋三键＋预算 |
| A-15 | MCP 无状态契约冻结 | 保留 | P1 | R4 | 只冻结契约/错误码/五工具语义，不实现服务端 |
| A-16 | A2A 最小互操作 | 暂缓 | P2 | R4 | 无真实跨组织需求；预留 Agent Card/tenant |
| A-17 | 发布审批测试证据 | 保留 | P1 | R2 | 共用状态机/队列不改，补全路径/越权/并发测试 |
| A-18 | 插件准入与两级开关验证 | 保留 | P2 | R4 | 8 条规则与只读/层标识补真实包验证 |
| A-19 | 边缘与桌面规模化交付 | 暂缓 | P2 | R9 | 多架构 CI、自动更新后置；离线接口保留 |
| A-20 | traceId 与审计列 | 补齐 | P0 | R2 | 全链路 trace、审计 v2、安全事件默认必记 |
| A-21 | 评估底座 | 补齐 | P0 | R6 | 30 黄金＋20 边界＋15 对抗、脚本与基线 |
| A-22 | 评估门禁与变更管理 | 补齐 | P1 | R6 | 五类变更触发回归，先告警后阻断 |
| A-23 | 内容采集默认关闭与脱敏 | 保留 | P1 | R6 | 默认关闭立场正确，补开关/告知/脱敏/删除 |
| A-24 | OTel GenAI 映射与版本 pin | 补齐 | P1 | R6 | 内部 schema 稳定，OTel 仅映射层 |
| A-25 | 记忆与知识质量评估 | 暂缓 | P2 | R5 | 先定指标口径，依赖 A-05/A-21 |
| A-26 | 配额与成本归因 | 补齐 | P0 | R8 | token/工具/沙箱/人工四元组，org/user/agent/task 归因 |
| A-27 | 每成功任务成本与 showback | 补齐 | P1 | R8 | 统一成功口径、月度看板、异常下钻 |
| A-28 | 租户就绪数据契约 | 保留 | P1 | R9 | 不做 tenant 层，只贯穿 orgId |
| A-29 | 服务目录、SLA、支持分级 | 补齐 | P2 | R8 | 一 Agent 一条目，只承诺已验证指标 |
| A-30 | 多租户硬隔离预研 | 暂缓 | P2 | R9 | 保留 namespace/分 Stream/分库三方案与触发条件 |

### 0.3 本期最重要的五个决定

1. **事件架构**：建立 canonical event backbone；AG-UI、REST SSE、MCP、A2A、审计、评估、成本、子智能体索引全部从同一事件流投影。
2. **身份架构**：终端用户身份不再来自共享 facade key；Agent 不复用集成服务账号。
3. **模型入口**：生产只经唯一内网模型网关，禁止公网 fallback。
4. **策略与审计**：默认拒绝、安全事件默认必记、trace 全链路。
5. **迁移纪律**：单一真相源、模式互斥、禁止业务双写；回滚只关强制、留数据、留审计。

### 0.4 本期明确不做

- 不做多租户硬隔离；只做 `orgId` 全域契约。
- 不做 A2A 生产端点；MCP 只冻结契约。
- 不做 L2 多副本/NATS 集群；接受单点但补 RTO/RPO 与演练。
- 不做边缘自动更新体系；离线包接口与版本台账保留。
- 不默认开放记忆物理删除；先预留接口与权限模型，是否开放由 D-10 裁决。

---

## 1 设计原则与前沿目标

### 1.1 目标、非目标与硬约束

**目标**：在物理隔离内网，把 Agent 做成“组织可分配、可管理、可计量、可恢复、可评估”的服务。

**非目标**：不追平云厂商托管能力；不把 A2A、多租户硬隔离、microVM 当本期交付；不承诺未实测的性能、容量、合规与模型能力。

| 硬约束 | 设计后果 |
| --- | --- |
| 物理隔离内网，不连云端大模型 | 所有依赖离线可装；模型只连内网千问；出站默认拒绝 |
| 鲲鹏 920 ARM64＋麒麟 V10 | 镜像、SDK、签名工具必须 arm64 可用；MCP SDK 待 V-80 |
| k3s ≤ v1.30、cgroup v1 | 不依赖 cgroup v2；Pod 安全上下文按旧内核能力落地 |
| 3 节点、Harbor 内网 | 单点可接受但需容量包络、备份与恢复演练 |
| 内网千问三键未知（V-88） | 模型网关必须可配置、可降级；禁止公网 Ark |
| 离线交付 | 镜像、依赖、Chart、SBOM、签名、校验和全部入离线包 |

### 1.2 十二条原则：前沿能力如何适配内网

| # | 原则 | 前沿依据 | DSH 内网适配 |
| --- | --- | --- | --- |
| P1 | 契约先于实现，协议可替换 | S01 MCP 无状态；S03 A2A v1.0；S04 tenant | canonical event 是内部契约；AG-UI/MCP/A2A/REST 都是投影 |
| P2 | 身份最小权限与 OBO | S02 OAuth 2.1；S05 每 Agent 身份 | 门户断言→会话绑定→Agent 身份→网关 OBO；引擎不认识用户 |
| P3 | 执行隔离按人/会话 | S05/S06 会话沙箱与 pinning | 保留一人一 Pod；Pod 内沙箱；`(uid,sessionId,pod)` 租约绑定 |
| P4 | 持久执行不靠长上下文 | S10 Event History/重放/补偿 | NATS 为真相源；检查点、租约、幂等、死信作为附属流/KV |
| P5 | 工具与供应链默认不可信 | S07 ASI02/ASI04/ASI05 | 工具网关、schema、危险参数、签名/SBOM、只读包目录 |
| P6 | 记忆分级治理 | S07 ASI06 | 四库四作用域不变；来源、读审计、投毒检测、导出/删除边界 |
| P7 | 评估即门禁 | S08 NIST Measure/Manage | 30/20/15 评估集；硬契约优先；变更必跑回归 |
| P8 | 可观测以内部稳定 schema 为准 | S09 OTel GenAI Development | 先定 DSH span/event；OTel 仅版本化映射 |
| P9 | 成本按成功任务计量 | S11 Unit Economics | token/工具/沙箱/人工归因；先 showback，不做计费引擎 |
| P10 | 互操作分阶段 | S03/S04 | REST 先行；MCP 冻契约；A2A 后置；不承诺跨版本 |
| P11 | 平台工程约束优先 | S05/S06/S12 | 不照搬 microVM/云 IAM/托管 OTel；用 Pod、non-root、离线物料 |
| P12 | 数据边界可证明、可收窄 | S08；01 §4.11 | 文件字节不上云；工具读取文本进内网 S2；出站白名单 |

### 1.3 明确不照搬云厂商

| 云能力 | 来源 | 不照搬的原因 | DSH 替代 |
| --- | --- | --- | --- |
| 每会话 microVM | S05/S06 | 与一人一 Pod 冲突，ARM64 成本与兼容性未知 | Pod＋Pod 内沙箱＋non-root/seccomp |
| Entra 身份 | S05 | 内网无 Entra | 平台签发 Agent 身份＋短期凭证＋OBO |
| 托管 OTel/评估 | S05/S09 | 无云后端，语义约定仍 Development | 本地 Collector、内部 schema、版本 pin |
| A2A 托管端点 | S03/S04 | 无真实需求，SSRF 未验证 | 默认关闭，预留 Agent Card/tenant |
| 云账单 | S11 | 无云计费与定价口径 | usage ledger＋内部价格表＋showback |
| 不可变托管版本 | S05 | 值得借鉴但实现不同 | 镜像 digest＋离线签名＋回滚清单 |

---

## 2 目标架构

### 2.1 控制面／数据面／执行面总览

```mermaid
flowchart TB
  subgraph CP["控制面：治理与真相"]
    IDP["身份与组织<br/>用户/Agent/org/member/role"]
    PDP["策略决策点<br/>默认拒绝/版本化矩阵"]
    APR["统一审批<br/>发布/内容/规则/高风险动作"]
    EVAL["评估门禁<br/>黄金/边界/对抗"]
    QUOTA["配额与成本<br/>预算/用量/单位成本"]
  end

  subgraph DP["数据面：请求与规范事件"]
    API["门户与开放API<br/>REST / MCP契约 / AG-UI"]
    C1["C1会话编排<br/>uid/session/executor绑定"]
    NATS["S2 NATS JetStream<br/>canonical events + KV + journal"]
    C7["C7事件分发<br/>snapshot + delta + cursor"]
    S4["S4四库网关"]
    TOOL["工具网关/MCPHub<br/>schema/参数/审批/幂等"]
    MODEL["模型网关<br/>内网千问/预算/降级"]
    METER["用量计量"]
  end

  subgraph EP["执行面：一人一Pod"]
    POD["用户Pod<br/>引擎R1-R11/不认识用户"]
    SBX["X1/X2/X3-X5<br/>沙箱与执行围栏"]
    WS["工作区<br/>PC字节或内网Gitea"]
  end

  subgraph PROJ["同一事件流的投影"]
    AGUI["AG-UI前端投影"]
    SSE["REST SSE投影"]
    MCPP["MCP系统集成投影"]
    A2AP["A2A投影（暂缓）"]
    AUDIT["审计"]
    EVP["评估"]
    COST["成本"]
    TREE["子智能体索引"]
  end

  API --> C1
  IDP -.-> C1
  PDP -.-> C1
  PDP -.-> TOOL
  C1 --> POD
  POD -->|引擎原生事件| NATS
  NATS --> C7
  C7 --> AGUI
  C7 --> SSE
  C7 --> MCPP
  C7 --> A2AP
  NATS --> AUDIT
  NATS --> EVP
  NATS --> COST
  NATS --> TREE
  POD --> TOOL
  TOOL --> S4
  POD --> MODEL
  MODEL --> METER
  TOOL --> METER
  C1 --> METER
  METER --> QUOTA
  APR -.-> POD
  EVAL -.-> APR
  QUOTA -.-> C1
  POD <--> SBX
  POD <--> WS
  AGUI -->|审批/恢复命令| C1
  SSE -->|命令| C1
  MCPP -->|命令| C1
```

### 2.2 三面职责与边界

| 面 | 职责 | 不做 |
| --- | --- | --- |
| 控制面 | 身份、组织、策略、审批、评估、配额/成本、版本 | 不承载会话热路径；不直接读写用户文件 |
| 数据面 | 会话编排、canonical event、投影分发、四库、工具、模型、计量 | 不造第二真相；C7 不落盘；网关不缓存正文 |
| 执行面 | 引擎、工具/代码执行、工作区 | 引擎不认识用户、不持久化状态、不持有 Agent 凭据 |

**五层不变**：新增能力落 L2/L5；L3/L4 只通过 seam 接入。重设计包 R1–R9 不是新架构层。

### 2.3 一次任务的目标链路

1. 用户登录→门户 JWT→平台断言；C1 校验 `sid↔uid↔executor`。
2. C1 查策略与配额，绑定 `(uid, orgId, sessionId, executorId, homeId, podUid)`，写 NATS header。
3. scheduler 按 `(uid, executor)` 创建/复用 Pod；引擎只拿 home/cwd/sessionId。
4. 模型请求经唯一网关；网关做私网地址校验、预算、超时/重试，记录 usage。
5. 工具请求经 MCPHub；网关做 Agent 身份/OBO、schema、危险参数、审批、幂等。
6. 引擎原生事件由 R11/桥送入 L2 canonicalizer；规范化后追加到 NATS。
7. C7 与各投影消费者从同一流读取；审计、评估、成本、树索引不另造领域真相。
8. 用户审批/恢复输入作为 canonical command 进入 C1；校验后产生事件，绝不只改前端本地状态。
9. Pod 崩溃后从 header＋checkpoint 恢复；已完成步骤不重复，旧写者被 fencing 拒绝。
10. 发布变更先过评估与审批；成本按 task/org/agent 归因。

### 2.4 相对基线的关键变化

| Δ | 变化 | 现状证据 | 目标 | 包 |
| --- | --- | --- | --- | --- |
| Δ1 | 用户身份断言 | `facade.controller.ts:89-98,134-141` | 门户 JWT→签名断言；facade key 仅服务认证 | R1 |
| Δ2 | Agent 独立身份 | 集成 Key 内存 Map | 每发布 Agent 身份＋TTL 凭证＋OBO | R1 |
| Δ3 | PDP 策略矩阵 | 提示词/文档/人工审批 | 服务端默认拒绝、版本化、决策审计 | R2 |
| Δ4 | 统一审批扩展 | M1–M3 仅设计 | M4 高风险动作复用同一状态机/队列 | R2 |
| Δ5 | canonical event backbone | 原生事件直出，无统一信封 | L2 规范化、统一分类/标识/顺序/schema | R3 |
| Δ6 | 持久执行 | 会话级状态、内存 Map | 检查点、租约、幂等、死信、补偿 | R3 |
| Δ7 | 工具参数授权 | MCPHub 仅白名单字符串 | schema/危险参数/配额/审批/描述哈希 | R4 |
| Δ8 | 模型网关 | patch 固化公网 Ark | 唯一内网网关＋三键＋私网校验＋降级 | R7 |
| Δ9 | 评估门禁 | 无评估集 | 30/20/15、变更触发、灰度回滚 | R6 |
| Δ10 | 成本归因 | 仅并发/文件配额 | token/工具/沙箱/人工＋showback | R8 |
| Δ11 | 审计 v2 | 无 trace/org、可丢最旧 | 安全事件默认必记、trace、哈希链 | R2 |
| Δ12 | orgId 与部署安全 | 无 org 维度、uid=0 | orgId 全域、non-root、NetworkPolicy、离线复装 | R9 |

### 2.5 八项既定底线的保持方式

| 底线 | 保持方式 | 是否变化 |
| --- | --- | --- |
| 五层架构 | 新增件落 L2/L5，不新增层 | 否 |
| 三形态一套代码 | provider seam 分支，模型/工具网关同接口 | 否 |
| 一人一 Pod | 仍是隔离单元；Pod 内再沙箱化 | 否 |
| 引擎不认识用户/无状态 | uid/org/Agent 身份只在平台/桥/网关；状态在 S2 | 否 |
| 四库四作用域 | 作用域与优先级不变，只补治理 | 否 |
| NATS 真相源 | canonical events、header、journal 都在 NATS；C7 只投影 | 否 |
| 工作台/插件共用审批 | M1 状态机/队列保留；M4 扩 object_type | 扩展，需 JD-1 |
| owner/operator 分权 | 4 权/6 权不变；组织角色叠加 | 否 |

---

## 3 重设计包 R1–R9

> 每包按“现状问题→目标设计→组件变化→接口/数据变化→关键流程→迁移兼容→风险与回滚→验收标准”展开。工作量只用小/中/大，不可跨包相加。

### R1 身份、组织与 Agent 身份

- **主归属**：A-02、A-06、A-07；协同 A-01/A-26/A-28。
- **工作量**：大。
- **依赖**：D-06、门户 IdP、组织成员源（未取证）、G1 身份契约。

**（1）现状问题**

- 共享 facade key 派生 principal，终端用户不可信（01 §4.2；RV-P0-01）。
- `admin.controller.ts:40-42` 单令牌；`ownership.ts:5-16` 单 owner；无组织/项目/成员模型（RV-P0-05）。
- 桥无凭据、无 home 绑定（RV-P0-06）；集成 Key 存内存（RV-P1-07）。
- 无 Agent 级身份，下游只能共享服务账号。

**（2）目标设计**

1. 人类身份：门户登录→短时 JWT。
2. 平台断言：`POST /auth/exchange` 换签名断言，含 `sub/actor_type/org_id?/jti/iat/exp/aud/kid`；角色不放断言。
3. 会话绑定：C1 写 `(uid, org_id, session_id, executor_id, home_id, pod_uid)`；每次读/恢复/下载校验。
4. Agent 身份：每发布 Agent 稳定 `agent_id`＋会话 TTL 凭证；网关持有，引擎不持有。
5. OBO：网关以 `sub=agent_id, act={sub:uid}, aud=下游, scope=最小` 换短期令牌。
6. 组织：`org_node/org_membership/project/project_member`；D-06 前 owner-only＋fail-closed，禁止并集。

**（3）组件变化**

| 组件 | 现状 | 目标 | 类型 |
| --- | --- | --- | --- |
| 门户认证 | 无统一断言 | JWT、exchange、撤销 | 新增 |
| facade | 共享 key principal | 断言验签＋会话绑定 | 改造 |
| admin | 单 token | 角色/子树 guard＋break-glass | 改造 |
| ownership | 单 owner | ACL 服务 | 重写 |
| C5 | 无凭据链路 | 0600 emptyDir＋三元绑定＋重放 | 改造 |
| bridge | 开放 | 断言/凭据/home 校验 | 改造 |
| Agent 注册 | 无 | `agent_identity/agent_credential` | 新增 |
| OBO | 无 | 内网 token 端点 | 新增 |

**（4）接口/数据变化**

- `POST /auth/exchange`；请求头 `Authorization`、`X-DSH-Session`、`X-DSH-Agent`。
- 新表：`org_node`、`org_membership`、`project`、`project_member`、`agent_identity`、`agent_credential`、`session_binding`。
- NATS header：`org_id/project_id/agent_id/executor_id/home_id/pod_uid`。
- 错误码：`IDENTITY_*`、`SESSION_BINDING_MISMATCH`、`AGENT_CREDENTIAL_EXPIRED`、`OBO_SCOPE_DENIED`。

**（5）关键流程**

登录→exchange→C1 绑定→scheduler 打 Pod 标签→桥校验→引擎启动；跨用户访问→403＋审计；Agent→网关 OBO→下游；吊销→epoch++→新请求 401；离职→membership 失效→会话撤销。

**（6）迁移兼容**

- `identity.mode=legacy|shadow|enforce`，按组织灰度。
- 旧 `key:<digest>` 会话无法反推用户，标 `legacy_owner=true`，仅管理员可读。
- 共享 key 全量迁移后仅保留服务认证；break-glass 密封使用即审计。
- 回滚只关 enforce、退回 owner-only；**不得退回共享 key 的用户路径**。

**（7）风险与回滚**

风险：组织数据缺失、断言重放、时钟偏差、桥改造影响形态二/三。控制：`jti`+短 TTL+audience、60 秒 leeway、Node 内置 crypto、契约先行。回滚：关闭强制、保留断言日志、owner-only。

**（8）验收标准**

- 8 类越权全拒并留痕；两用户会话/产物/配额/Pod 归属互不可见。
- 两 Agent 凭证不可互用；过期/吊销后新请求立即失败。
- 引擎环境无 uid/org/token；错误 audience/iss/过期/越权 scope 均拒绝。

---

### R2 策略、治理与审计

- **主归属**：A-01、A-04、A-17、A-20；协同 A-08/A-09/A-22/A-26。
- **工作量**：大。
- **依赖**：D-01/D-03/D-04/D-05/D-07、C-19、审计字典。

**（1）现状问题**

- `001_audit_events.sql:5-19` 无 `trace_id/org_id`；安全动作枚举制、可丢最旧、告警未接（01 §4.9）。
- 安全边界在提示词/文档/人工审批，缺服务端矩阵。
- M1–M4 未实现；管理端仅 4 legacy tab。

**（2）目标设计**

- PDP：主体×动作×资源×条件→`allow/deny/require_approval/mask/rate_limit`；默认拒绝；策略 YAML 版本化。
- 审计 v2：append-only、`trace_id/span_id/org_id/project_id/agent_id/task_id/decision/payload_hash/prev_hash`；安全事件同步写，失败阻断。
- 审批：`object_type=publish|content|rule|action|memory_export`；统一状态机；禁止自批；平台级双人；超时拒绝。
- D-03 统一 `agent.*` 前缀＋1:1 映射；C-19 运营员子树、超管全量。

**（3）组件变化**

新增 PDP、审批服务、通知；审计服务升级 v2；管理端先冻结 API/角色/IA，再建 Arco。

**（4）接口/数据变化**

- `POST /policy/decide`、`GET /policy/matrix`。
- `POST /approvals`、`POST /approvals/{id}/decide`、`GET /approvals`。
- 审计按 `trace_id/org_id/actor/action/time` 查询；导出同过滤。
- 错误码：`POLICY_DENIED`、`APPROVAL_REQUIRED`、`GOVERNANCE_STATE_INVALID`、`AUDIT_WRITE_FAILED`。

**（5）关键流程**

动作→PDP→allow/deny/require_approval→执行/阻断→审计；发布/内容/规则/高风险动作进入同一队列；安全事件写失败则动作失败；看板/导出按 org 过滤。

**（6）迁移兼容**

策略先 shadow/observe；审计旧表＋v2 双写仅限副本；`trace_id` 历史填空不补造；D-01 未定时不伪造在线状态；旧动作名保留映射。

**（7）风险与回滚**

风险：矩阵误杀、审批疲劳、审计写放大、状态双真相。控制：按组织/工具灰度、只对高风险审批、异步批量＋安全同步、审批表唯一、队列仅视图。回滚：策略回上一版、关闭 M4、审计保留双写。

**（8）验收标准**

- ≥40 策略用例（≥10 越权反例）100% 符合预期。
- 安全事件 100% 留痕或业务阻断；一次任务 trace 串起策略/工具/审计。
- 审批全路径、非法跃迁、越子树、并发、超时、自批用例通过。

---

### R3 会话、规范事件与持久执行

- **主归属**：**A-10（重设计）**、A-11；协同 A-02/A-20/A-26。
- **工作量**：大。
- **依赖**：P0-01 NATS 后端、P0-14 R11→C7、A-01 可重试动作定义。

**（1）现状问题**

- `session.service.ts:24` 与桥 `runner.ts:72-73` 为内存 Map；无 NATS、C7、枚举、恢复（01 §4.1；RV-P0-02/03/14）。
- 引擎原生事件直接面向界面，缺统一信封、分类、标识、顺序、schema、投递语义。
- 无步级日志、检查点、租约、幂等、死信；长任务失败只能从头。
- 子智能体有引擎组件，但无平台会话树与跨端回放。

**（2）目标设计**

**A. 唯一真相源**

- JetStream `DSH_SESSIONS` 存 canonical events；KV `dsh_session_headers` 存归属/写者；`task_execution/task_checkpoint` 存持久执行。
- C1 索引、C7 缓存、门户、AG-UI、审计、评估、成本、树索引均为投影。
- C7 不落盘、不生成领域事件、不承担历史回放。

**B. 规范事件模型**

- L2 canonicalizer 将引擎原生事件、平台命令结果、工具/模型/审批/usage 事件统一为 canonical envelope。
- 事件分类：`lifecycle/message/model/tool/state/approval/usage/artifact/error/subagent`。
- 标识：`eventId/schemaVersion/sessionId/threadId/runId/taskId/traceId/causationId/correlationId/sequence/subagentRunId?/orgId/principal`。
- 分发：每 stream 有序追加；至少一次投递；消费者按 `eventId` 幂等；snapshot＋delta；游标回放；断线重连；保留策略；schema 兼容演进。

**C. 持久执行**

- 步级 journal、检查点、租约、fencing token、幂等键、死信、补偿。
- 已完成步骤不重复；外部副作用先登记补偿；不可重试进 DLQ。
- Pod 被杀后从最后检查点续跑；旧写者被 fencing 拒绝。

**D. 协议投影**

- AG-UI：人机交互投影。
- REST SSE：Web/客户端投影。
- MCP：系统/Agent 集成投影。
- A2A：跨 Agent 投影，暂缓。
- 审计/评估/成本/子智能体索引：内部治理投影。
- **任何投影不得创造新的领域真相，不得出现“只有适配器知道”的状态。**

**（3）组件变化**

| 组件 | 现状 | 目标 | 类型 |
| --- | --- | --- | --- |
| S2 NATS | 无 | Stream/KV/journal/ACL/限额 | 新增 |
| canonicalizer | 无 | 原生事件→canonical envelope | 新增 |
| C7 | 无 | snapshot/delta/cursor/fanout | 新增 |
| C1 | 内存 Map | header/绑定/恢复/枚举 | 改造 |
| bridge | 无枚举 | 会话枚举、事件出口、帧头 | 改造 |
| scheduler | 暖池 | session-pod、租约、忙锁 | 改造 |
| 任务内核 | 无 | 状态机/检查点/幂等/DLQ | 新增 |
| 会话树 | 无 | 元数据索引/目录 API | 新增 |
| AG-UI projector | 无 | canonical→AG-UI，命令回流 | 新增 |

**（4）接口/数据变化**

- `GET /sessions/{id}/events?cursor=`、`POST /sessions/{id}/resume`、`GET /sessions/{id}/tree`。
- `POST /commands`：审批、恢复、取消、人工输入；校验后产生 canonical event。
- 事件信封、header、journal 字段见 §4.6/§4.7。
- 错误码：`SESSION_SEQ_GAP`、`SESSION_LEASE_HELD`、`SESSION_BINDING_MISMATCH`、`EVENT_SCHEMA_UNSUPPORTED`、`COMMAND_REJECTED`。

**（5）关键流程**

1. 创建：C1 写 header→canonical `session.created` seq=0→C7/投影。
2. 运行：引擎原生事件→canonicalizer→NATS 追加→C7/投影；模型/工具事件同链。
3. 断线：客户端保存 cursor→重连取 snapshot＋delta→按 eventId 去重。
4. 命令：AG-UI/SSE/MCP 提交审批/恢复→C1 校验→canonical `command.accepted`→状态事件→投影。
5. 崩溃：租约过期→fencing++→从 checkpoint 恢复→已完成步骤不重复。
6. 子智能体：独立 session/run，通过 parent/root/subagentRunId 关联；树索引可查。

**（6）迁移兼容**

- 新会话直接写 canonical NATS；旧 JSONL 仅冷归档。
- canonicalizer 先 shadow：原生事件与 canonical event 并行**只读比较**，不双写领域状态。
- 历史会话无法补 seq 的标 `history_source=legacy_none`，不伪造。
- 投影按消费者灰度：先 C7/门户，再 AG-UI，再审计/评估/成本。
- 回滚：停新投影、NATS 转只读、旧原生通道仅用于旧会话；不删 canonical 数据。

**（7）风险与回滚**

| 风险 | 处置 |
| --- | --- |
| NATS 双写/seq 分叉 | 禁止双写；单写者；先冻写再切读；shadow 只比较 |
| canonicalizer 丢事件 | 输入/输出计数对账；死信；禁止静默丢弃 |
| 投影漂移 | 投影只读；同一 eventId/seq；golden 回放测试 |
| schema 演进破坏消费者 | `schemaVersion`；minor 加法；major 新 Stream/类型 |
| 检查点写放大 | 按任务类型开启；先长任务 |
| 租约抖动 | 续期＋fencing；接管不双跑 |
| AG-UI 泄漏内部事件 | 投影白名单＋敏感级别过滤；参数脱敏 |

**（8）验收标准**

- 杀 Pod 后从最后检查点续跑；≥3 类副作用工具幂等拦截；DLQ 可查看/重放/放弃。
- 同一 run 可从 canonical stream 完整回放并生成 AG-UI；断线后 snapshot＋delta 恢复。
- AG-UI 可映射 `RUN_STARTED/FINISHED/ERROR`、文本、工具调用、状态同步、人工中断/恢复、`subagentRunId`。
- 敏感工具参数、内部审计事件、其他用户事件不出现在前端投影。
- AG-UI 提交的审批/恢复输入必须形成 canonical command/event；不能只改前端本地状态。
- seq 连续、消费者幂等、schema 升级兼容、C7 不落盘、历史只从 S2 读。

### R3-A “只加 AG-UI 适配器”与“规范事件骨干＋AG-UI 投影”对比

| 维度 | 只加 AG-UI 适配器 | 规范事件骨干＋AG-UI 投影 |
| --- | --- | --- |
| 解决什么 | 让现有事件“看起来像 AG-UI” | 解决事件语义、顺序、恢复、治理和扩展 |
| 真相源 | 适配器/引擎本地状态 | NATS canonical events＋header/journal |
| 回放 | 依赖引擎内存或适配器缓存 | 从 S2 按 cursor 回放 |
| 断线恢复 | 各端各写一套 | snapshot＋delta＋eventId 幂等 |
| 审计/评估/成本 | 再各接一套事件 | 同一事件流投影 |
| 子智能体 | 适配器自行推断 | `subagentRunId`/parent/root 规范字段 |
| 人工审批/恢复 | 容易只改前端状态 | canonical command/event 回流 |
| schema 演进 | 适配器耦合业务 | 版本化 envelope＋投影兼容 |
| 安全 | 容易把内部事件/参数泄漏 | 敏感级别＋投影白名单＋脱敏 |
| 结论 | **接口兼容，不是架构升级** | **事件模型重建，AG-UI 才是投影** |

---

### R4 工具、插件与执行围栏

- **主归属**：A-03、A-08、A-13、A-15、A-18；A-16 暂缓；协同 A-01/A-06/A-07。
- **工作量**：大。
- **依赖**：D-01/D-05、V-80、P0-15、签名密钥方案。

**（1）现状问题**

MCPHub 仅白名单字符串；工具参数无策略；插件无签名/SBOM/描述哈希；容器 uid=0、无 NetworkPolicy；X1/X2 未实现（01 §3.2/§4.6/§4.10）。

**（2）目标设计**

- 工具 manifest：`tool_id/version/server/transport/schema/scopes/risk_level/approval_required/timeout/rate_limit/max_output/allowed_hosts/description_hash/sbom_ref/signature`。
- 参数级授权：JSON Schema、拒绝未知字段、路径/URL/命令/收件人/金额单独策略。
- 响应净化：不可信内容标记、大小截断、不自动执行工具输出。
- 供应链：离线签名、SBOM、验签、只读包目录、双人密钥、吊销/回滚。
- 执行围栏：non-root、只读根、drop caps、seccomp、禁 SA token、NetworkPolicy、egress allowlist、资源限额。
- MCP：冻结无状态契约；A2A 默认关闭。

**（3）组件变化**

MCPHub 重写为 PEP；新增签名服务；Pod/NetworkPolicy 改造；X1/X2/X3–X5 统一执行器接口；MCP 契约文档与测试。

**（4）接口/数据变化**

- `POST /tools/{tool_id}/invoke`；`GET /tools/manifests`。
- 插件包：`manifest.json/sbom.json/signature`。
- 错误码：`TOOL_PARAM_DENIED`、`TOOL_DESC_MISMATCH`、`PLUGIN_SIGNATURE_INVALID`、`SANDBOX_EGRESS_DENIED`。

**（5）关键流程**

Agent→网关→PDP→schema/危险参数→MCP server→净化→审计；上传插件→验签→SBOM/hash→只读解压→注册→M1 审批→可见；代码/命令→沙箱→出口/挂载/资源检查。

**（6）迁移兼容**

现有 MCP server 逐个包 manifest；白名单迁为 `allowed_hosts`；参数校验先 observe；签名先哈希白名单过渡；回滚按工具 audit-only，不关闭网关。

**（7）风险与回滚**

风险：SDK ARM64 不可用、schema 误杀、密钥托管、网关瓶颈、存量包无签名。控制：契约先行、按工具灰度、离线双人密钥、无状态扩展、过渡双模式。回滚：工具级 audit-only、插件回滚、保留 manifest 版本。

**（8）验收标准**

- 路径穿越/SSRF/命令注入/越权工具四组 100% 拦截；合法误杀率目标 ≤1%（待测试集校正）。
- 篡改描述/包体/签名三类拒绝且无半装；SBOM 可导出；离线包验签通过。
- 非 root/只读根/caps/SA token 通过；每个调用有 trace 与决策记录。

---

### R5 记忆与上下文治理

- **主归属**：A-05；A-25 暂缓；协同 A-01/A-03/A-21/A-23。
- **工作量**：中。
- **依赖**：D-03、V-31/V-35/V-47/V-60、D-10。

**（1）现状问题**

记忆无来源、读取审计、导出/删除接口；召回三缺陷：末位 scope、query 只取末条、calibrated 门槛未传；单 owner、remote client 只读；经验/投毒/脱敏多为设计（01 §4.4；RV-P1-01/02）。

**（2）目标设计**

- 四库四作用域不变；不新增 tenant 层。
- 每条记忆含 `source_session/source_turn/tool/model/created_at/confidence/freshness/scope/version_range/redaction_status`。
- 读取审计：谁、哪个会话、命中方式、是否注入。
- 召回：四 scope 并集＋去重＋优先级；query 最近 3 条用户消息、≤500 字＋任务目标；calibrated 门槛；四路检索。
- 写入：幂等键、scope 校验、PII 脱敏、跨用户拒绝。
- 经验：候选→证据/版本/脱敏/投毒闸门→M3→active→衰减→归档。
- 删除：先预留接口；默认隐藏/墓碑＋衰减；物理删除待 D-10。

**（3）组件变化**

记忆插件改造；S4 补写幂等/成员/导出删除；审计补读取事件；新增经验服务；治理页后置。

**（4）接口/数据变化**

- `POST /fourlib/recall`、`POST /fourlib/write`、`GET /memory/{id}/provenance`、`GET /memory/export`、`POST /memory/{id}/delete`（预留）。
- 错误码：`MEMORY_SCOPE_DENIED`、`MEMORY_EXPORT_FORBIDDEN`、`MEMORY_DELETE_NOT_ENABLED`。

**（5）关键流程**

用户轮次→四 scope 召回→带 provenance 组装→模型→引用；经验候选→闸门→M3→衰减；导出本人可用、跨用户 403；投毒样本标记/拒绝。

**（6）迁移兼容**

召回修复开关＋A/B；历史来源标“未知”；导出先本人；旧经验按默认 scope/version；回滚关闭新召回/导出，不删历史。

**（7）风险与回滚**

风险：质量回退、投毒、跨用户注入、删除误伤。控制：黄金集、来源信任级、跨用户自动注入在验证前禁止、删除二次确认与审计。回滚：关闭新路径，保留审计。

**（8）验收标准**

四 scope/query/门槛/四路测试通过；写读回环、成员/非成员、吊销通过；来源可追、读取可审计；导出/删除按裁决；投毒样本检出且不能改变系统指令。

---

### R6 评估与可观测

- **主归属**：A-09、A-21、A-22、A-24；A-23 保留；A-25 暂缓。
- **工作量**：大。
- **依赖**：A-20、V-88、D-17、D-21（评估门禁效力）。

**（1）现状问题**

无黄金/边界/对抗集、无回归门禁；仅 `/healthz` 与零散日志；无 trace/span；评估采集口径缺失（01 §4.9）。

**（2）目标设计**

- 评估资产：30 黄金＋20 边界＋15 对抗；版本化、不可变用例。
- 硬契约优先，LLM 评审仅辅助且固定版本。
- 五类变更必跑：模型、提示词、工具 schema、策略、插件。
- trace/span 使用内部稳定 schema；OTel 仅版本化映射。
- 采集默认关闭；开启需授权、告知、脱敏、保留期、删除。
- 门禁先告警后阻断；紧急通道双人审批。

**（3）组件变化**

新增评估仓库/runner/报告、OTel mapper、采集开关、变更门禁；审计/日志提供 trace。

**（4）接口/数据变化**

- `eval_run/eval_case/eval_result`；字段见 §4.9。
- span：`trace_id/span_id/parent_span_id/name/start/end/status/attributes`。
- 错误码：`EVAL_BASELINE_MISSING`、`EVAL_RESULT_IMMUTABLE`、`EVAL_MODEL_UNAVAILABLE`。

**（5）关键流程**

变更单→选评估集→固定模型/提示词/工具/策略版本→运行→硬检查→对比基线→门禁→灰度/回滚；失败样本下钻 trace。

**（6）迁移兼容**

先建合成数据与脱敏样本；历史演示不计基线；采集默认关闭；回滚关闭采集/门禁，保留结果。

**（7）风险与回滚**

风险：标注主观、模型评审漂移、样本泄露、门禁拖慢发布。控制：硬检查、双人标注、固定模型、默认关闭、先告警。回滚：关闭采集/门禁，不删结果证据。

**（8）验收标准**

65 条评估集版本化；重复运行硬指标 100% 一致；报告可对比、下钻 trace；15 红队有期望与结果；默认配置不采集正文；OTel 映射版本 pin。

---

### R7 模型网关与可靠性

- **主归属**：**A-14（重设计）**；协同 A-21/A-26。
- **工作量**：中。
- **依赖**：V-88/IN-23、D-13、A-26。

**（1）现状问题**

`deploy/engine/patch.yml:11-23` 固化公网 Ark；无统一网关、超时/重试/并发/token 预算；内网三键未知（01 §4.10；RV-P0-07/RV-P1-20）。

**（2）目标设计**

- 唯一模型网关：健康检查、版本 pin、私网地址校验、超时/重试预算、并发/token 限额、降级。
- 生产只连内网千问；禁止公网 fallback；开发环境也受出站策略限制。
- 调用产生统一 `model_call_id/usage`，供评估与成本消费。
- 降级：排队、只读建议、明确报错；不静默切云。

**（3）组件变化**

新增模型网关；patch 模板化；启动预检；usage producer；部署扫描。

**（4）接口/数据变化**

- 配置：`DSH__LLM__MODEL_ID/BASE_URL/API_PROTOCOL`，生产必填。
- 调用记录：`model_call_id/model_id/model_version/input_tokens/cached_input_tokens/output_tokens/cache_write_tokens/latency/status`。
- 错误码：`MODEL_ENDPOINT_FORBIDDEN`、`MODEL_BUDGET_EXCEEDED`、`MODEL_UNAVAILABLE`、`MODEL_VERSION_UNKNOWN`。

**（5）关键流程**

引擎→网关→私网校验→预算→内网模型→usage→降级/返回；端点故障进入明确降级；版本切换可回滚。

**（6）迁移兼容**

patch 去公网默认值；金丝雀 Pod 内网真调；按 Deployment 灰度；回滚只回上一内网端点/镜像 digest，不回公网。

**（7）风险与回滚**

风险：网关新单点、误限流、协议不适配。控制：直连应急旁路仅内网、软限先行、契约测试。回滚：关闭网关、恢复上一内网配置，保留 usage。

**（8）验收标准**

生产清单无公网模型地址；非私网 URL 拒启/拒连；内网工具调用/JSON ≥100 次稳定；并发/token 限额生效；故障 30 秒内进入降级（工程默认，待实测）。

---

### R8 配额、成本与服务产品化

- **主归属**：A-26、A-27、A-29。
- **工作量**：中。
- **依赖**：A-20、Q-12/V-81、A-21、价格口径。

**（1）现状问题**

配额只到并发/文件大小/全局会话；无 token、任务成本、部门归因；无服务目录/SLA（01 §4.9；02 D10/D12）。

**（2）目标设计**

- 计量：未缓存输入/输出/缓存读/缓存写 token、工具次数/时长、沙箱时长、人工升级。
- 归因：org/user/agent/task；服务账号也必须归属。
- 预算：软限告警、硬限拒绝；价格表版本化；调整记录冲正，不覆盖原记录。
- showback：每成功任务成本、重试损耗、上下文增长、人工升级；月度组织/Agent 报表。
- 服务目录：能力、限制、负责人、SLA、支持分级；只承诺已验证指标。

**（3）组件变化**

新增 usage ledger、price book、预算服务、showback、服务目录。

**（4）接口/数据变化**

- `usage_ledger/price_book/budget`；字段见 §4.10。
- `GET /costs/summary?org_id=&period=`、`GET /service-catalog`。
- 错误码：`USAGE_ATTRIBUTION_MISSING`、`BUDGET_EXCEEDED`、`PRICE_BOOK_UNKNOWN`。

**（5）关键流程**

模型/工具/沙箱→usage→归因→价格版本→成本→软/硬预算→showback；成功任务口径与评估一致。

**（6）迁移兼容**

旧并发配额保留为资源预算的一部分；先只记录不限额；价格表先内部对齐；回滚关闭硬限，不删 usage。

**（7）风险与回滚**

风险：计量误差、重复计费、预算误杀、口径争议。控制：模型 usage 为源、日对账、软限先行、调整记录。回滚：只记录不限额、修正价格版本、通知运营。

**（8）验收标准**

任一任务可算成本四元组；超硬限拒绝并审计；月度按 org/agent 汇总；与模型 usage 对账可解释；服务账号配额生效；目录/SLA 有测量方式。

---

### R9 多租户就绪与部署安全

- **主归属**：A-28 保留、A-19/A-30 暂缓；协同 R1/R4/R7。
- **工作量**：大（部署安全）；租户硬隔离不在本期。
- **依赖**：D-06/D-08/D-09/D-11/D-14/D-15/D-16、V-20/V-23。

**（1）现状问题**

无 orgId 全域；S2/Mongo 存储层无鉴权；NetworkPolicy 待补；uid=0；离线物料缺 NATS/Gitea/Arco；无镜像签名/摘要固定（01 §3.3/§4.10/§4.11）。

**（2）目标设计**

- `orgId` 贯穿请求、会话 header、审计、导出、配额、成本；不引入 tenant 层。
- 未来迁移路径：namespace 级、按 org 分 Stream/KV、按 org 分库；本期只预研。
- 部署安全：non-root、只读根、drop caps、seccomp、禁 SA token、NetworkPolicy 默认拒绝。
- NATS 分账号/最小 subject 权限；引擎不得直连 S2。
- 离线：镜像 digest、签名、SBOM、校验和、干净集群复装、备份恢复。

**（3）组件变化**

组织契约、NATS ACL、NetworkPolicy、安全上下文、签名流水线、离线 manifest、恢复演练。

**（4）接口/数据变化**

- 请求/header/audit/usage 增加 `org_id/resource_org_id`。
- NATS 账号策略：引擎仅 publish 本 Pod session；C7 独立；其他服务最小权限。
- 错误码：`ORG_SCOPE_DENIED`、`NATS_SUBJECT_FORBIDDEN`、`EGRESS_DENIED`、`IMAGE_SIGNATURE_INVALID`。

**（5）关键流程**

请求→org 校验→资源 scope→NATS ACL/NetworkPolicy→审计；部署→验签→digest→安全上下文→离线安装；恢复→备份→校验→回切。

**（6）迁移兼容**

orgId 只加不删，历史空；NATS 先 shadow ACL 再强制；NetworkPolicy 先 observe 再 deny；镜像先 digest 记录再验签；回滚保留旧 digest，不降低数据面权限。

**（7）风险与回滚**

风险：跨租户泄露、非 root 启动失败、离线缺件、密钥丢失。控制：fail-closed、ARM64 先验、全依赖入包、双人密钥。回滚：deny-all、轮换凭据、回上一离线包；安全事件先处置再恢复。

**（8）验收标准**

A 账号不能订阅 B subject；Pod 不能访问 PG/Mongo/他人 Pod；非 root/只读根/caps/SA token 通过；干净麒麟/ARM64 离线复装通过；orgId 过滤/导出一致；镜像未签名/摘要不符拒绝。

---

## 4 关键接口与数据契约草案

> 以下均为**草案，待 G1 评审冻结**。不写伪代码；字段类型、必填、语义、真相源和错误码可直接转 OpenAPI/JSON Schema/数据库迁移。

### 4.0 通用约定

- ID：ULID/UUIDv7，不透明；时间 RFC3339 UTC；seq int64。
- 写接口支持 `Idempotency-Key`；同 key 同请求返回同结果，同 key 不同请求 `409 IDEMPOTENCY_KEY_REUSED`。
- token、金额、时长用整数最小单位；禁止浮点累计。
- `schema_version=major.minor`；minor 只加字段；consumer 忽略未知字段；授权枚举未知值拒绝。
- 破坏性变更升 major，使用新路由/新事件类型/新 Stream；旧版本只读。
- 统一错误体：`code/http_status/message/trace_id/retryable/retry_after?/details`；`details` 不含密钥、正文、SQL、堆栈。
- 身份、策略、审批、安全审计失败 fail-closed；非安全遥测可缓冲但不得静默丢。

### 4.1 身份断言

| 字段 | 类型 | 必填 | 语义 | 真相源 |
| --- | --- | --- | --- | --- |
| `schema_version` | string | 是 | `1.0` | 平台契约 |
| `assertion_id` | ULID | 是 | 断言 ID | 门户 |
| `iss` | string | 是 | 签发方 | 门户配置 |
| `aud` | string | 是 | `dsh-platform` | 门户配置 |
| `sub` | string | 是 | `user:<id>`/`agent:<id>` | 门户/Agent 台账 |
| `actor_type` | enum | 是 | `user/service/agent` | 注册源 |
| `delegated_for` | string | 否 | OBO 被代表用户 | 服务端策略复核 |
| `auth_time/iat/exp` | RFC3339 | 是 | 认证/签发/过期 | 门户 |
| `jti` | string | 是 | 防重放 | 门户 |
| `org_id` | string | 条件 | 组织上下文 | 组织服务 |
| `session_id` | string | 否 | 会话提示，不用于授权 | 门户 |
| `trace_id` | string | 否 | 链路 | 网关 |
| `kid/alg/signature` | string/enum | 是 | 签名密钥与签名 | 门户密钥注册表 |
| `roles/scopes` | — | 否 | **不放入断言** | 平台按成员/策略解析 |

不变量：`sub` 只来自签名；请求体 uid 忽略；org 必须有效成员；`jti` 缓存到 exp；密钥按 kid 轮换；失败必审计。

错误码：`IDENTITY_MISSING/SIGNATURE_INVALID/EXPIRED/AUDIENCE_MISMATCH/REPLAY/ORG_FORBIDDEN/KEY_UNKNOWN`。

### 4.2 组织成员

| 字段 | 类型 | 必填 | 语义 | 真相源 |
| --- | --- | --- | --- | --- |
| `membership_id` | ULID | 是 | 关系 ID | 组织服务 |
| `org_id/user_id` | string | 是 | 组织与门户用户 | 组织/门户 |
| `role` | enum | 是 | `org_operator/member` | 组织服务 |
| `scope_path` | string | 是 | 子树路径，无通配符 | 组织服务 |
| `status` | enum | 是 | `active/suspended/removed` | 组织服务 |
| `valid_from/valid_to` | RFC3339 | 否 | 生效区间 | 组织服务 |
| `source_system/source_version` | enum/string | 是/否 | 单一写入通道与幂等 | 组织服务 |
| `version` | int64 | 是 | 乐观锁 | 组织服务 |
| `created_at/updated_at/deleted_at` | RFC3339 | 是/是/否 | 生命周期 | 组织服务 |
| `created_by/updated_by/trace_id` | string | 是/是/否 | 操作与链路 | 组织服务 |

不变量：唯一 `(org_id,user_id)`；superadmin 平台级不在此表；IdP 与 manual 不双写；软删除；owner-only 与 org 模式互斥，禁止 OR 并集。

错误码：`ORG_MEMBERSHIP_NOT_FOUND/SUSPENDED/SCOPE_OUT_OF_RANGE/VERSION_CONFLICT/MODE_MISMATCH/SOURCE_CONFLICT`。

### 4.3 策略决策

请求：`decision_request_id/trace_id/subject_type/subject_id/org_id?/subject_roles/action/resource_type/resource_id/resource_owner_id?/resource_org_id?/scope_path?/context/expected_policy_version?/requested_at`。

响应：`decision_id/decision/reason_code/matched_policy_id?/policy_version/obligations/ttl_seconds/decided_at`。

不变量：默认拒绝；未知 action/resource/role 拒绝；PDP 唯一判定；缓存带版本，过期拒绝；`require_approval` 必须带审批要求；义务必须执行并审计。

错误码：`POLICY_DENIED/NOT_FOUND/VERSION_MISMATCH/CONTEXT_INVALID/APPROVAL_REQUIRED/UNAVAILABLE`。

### 4.4 审批

| 字段 | 类型 | 必填 | 语义 | 真相源 |
| --- | --- | --- | --- | --- |
| `approval_id` | ULID | 是 | 审批单 | 审批服务 |
| `object_type/object_id/object_version` | string | 是 | 被批对象与不可变版本 | 对象服务 |
| `content_hash` | sha256 | 是 | 绑定具体版本 | 审批服务 |
| `org_id/project_id?/scope_path` | string | 是/否/是 | 范围 | 组织服务 |
| `initiator_id` | string | 是 | 发起人 | 断言 |
| `state` | enum | 是 | `draft/submitted/in_review/approved/rejected/withdrawn/expired/superseded` | 审批服务 |
| `current_tier/total_tiers/required_approvals_per_tier` | int | 是 | 层级与票数 | 审批服务 |
| `approvals[]` | array | 是 | tier/actor/role/decision/comment/time/signature? | 审批服务 |
| `separation_of_duties/deadline_at/decided_at` | bool/RFC3339 | 是/否/否 | 四眼与超时 | 审批服务 |
| `policy_version/trace_id/created_at/updated_at` | string/RFC3339 | 是 | 规则与链路 | 策略/审批 |

不变量：同一对象版本只能一个活跃单；hash 变化即新单；禁止跳层/自批/重复票；终态不可改；队列仅视图；线下签批也必须落表。

错误码：`APPROVAL_STATE_INVALID/TIER_SKIP/SELF_NOT_ALLOWED/CONTENT_CHANGED/EXPIRED/CONFLICT/QUORUM_NOT_MET`。

### 4.5 审计与 Trace

字段：`event_id/trace_id/span_id?/parent_span_id?/ts/actor_type/actor_id/org_id?/action/resource_type/resource_id/scope?/decision?/status/latency_ms?/session_id?/task_id?/approval_id?/request_id?/policy_version?/payload_redacted?/schema_version`。

不变量：安全事件必记；写失败阻断；append-only；trace 缺失填空不补造；payload 仅白名单；查询/导出按 org 过滤；action 遵循 D-03。

错误码：`AUDIT_WRITE_FAILED/QUERY_FORBIDDEN/TRACE_NOT_FOUND/SCHEMA_UNSUPPORTED`。

### 4.6 canonical event（规范事件信封）

| 字段 | 类型 | 必填 | 语义 | 来源 |
| --- | --- | --- | --- | --- |
| `event_id` | ULID | 是 | 全局唯一事件 ID | producer |
| `schema_version` | string | 是 | 事件契约版本 | registry |
| `event_type` | enum | 是 | lifecycle/message/model/tool/state/approval/usage/artifact/error/subagent | canonicalizer |
| `event_version` | int | 是 | 事件类型小版本 | registry |
| `stream_id` | string | 是 | 有序流，通常 sessionId/runId | C1 |
| `sequence` | int64 | 是 | stream 内从 0 连续 | S2 |
| `session_id/thread_id/run_id/task_id` | string | 条件 | 层级标识 | C1/task |
| `parent_session_id/root_session_id/subagent_run_id` | string | 否 | 子智能体归属 | 引擎 |
| `trace_id/correlation_id/causation_id` | string | 是/否/否 | 链路与因果 | 入口/producer |
| `org_id` | string | 条件 | 组织边界 | 身份/header |
| `principal_type/principal_id` | enum/string | 是 | 事件责任主体 | 断言 |
| `agent_id` | string | 否 | Agent 身份 | Agent 台账 |
| `occurred_at/recorded_at` | RFC3339 | 是 | 发生/入库时间 | producer/S2 |
| `sensitivity` | enum | 是 | `public/internal/sensitive/restricted` | canonicalizer |
| `payload_ref` | string | 否 | 大载荷/敏感载荷引用 | payload store |
| `payload_inline` | object | 否 | 仅小型白名单载荷 | producer |
| `idempotency_key` | string | 否 | 命令/副作用幂等 | caller |
| `producer/writer_epoch` | string/int64 | 是 | 生产者与 fencing | producer/C1 |
| `prev_event_hash/event_hash` | sha256 | 否 | 完整性链 | S2 |

事件类型首版：`session.created/resumed/closed`、`run.started/finished/error/interrupted/resumed`、`message.delta`、`model.request/response`、`tool.call/result`、`state.snapshot/delta`、`approval.requested/decided`、`usage.recorded`、`artifact.created`、`subagent.spawned/completed`、`command.accepted/rejected`。

不变量：stream 内 sequence 连续；每会话单写者；历史只从 S2；投影不得新增领域状态；消费者按 eventId 幂等；major schema 使用新 Stream/类型。

### 4.7 持久执行

字段：`task_id/session_id/org_id?/user_id/agent_id/state/step_id/step_seq/attempt/checkpoint_seq/checkpoint_ref/lease_owner?/lease_epoch/lease_expires_at?/idempotency_key/side_effect_class/compensation?/last_error_code?/trace_id/created_at/updated_at/deadline_at?/result_ref?`。

状态：`queued/running/waiting_approval/paused/succeeded/failed/dead_letter/cancelled`。

不变量：单租约；epoch fencing；已完成 step 不重跑；副作用必须幂等；补偿先登记；任务表唯一真相；检查点 append-only；每步检查预算。

错误码：`TASK_LEASE_CONFLICT/IDEMPOTENCY_CONFLICT/CHECKPOINT_INVALID/STATE_INVALID/RETRY_EXHAUSTED/DEAD_LETTER/BUDGET_EXCEEDED`。

### 4.8 工具调用

字段：`invocation_id/trace_id/session_id/task_id?/step_id?/tool_name/tool_version/schema_hash/description_hash?/caller_type/caller_id/arguments/argument_hash/policy_decision_id/approval_id?/idempotency_key?/side_effect_class/executor_id?/transport/timeout_ms/status/result_summary?/result_ref?/error_code?/started_at?/ended_at?`。

不变量：工具注册表唯一 schema/版本真相；所有调用经网关；危险参数单独策略；副作用幂等；大结果只回引用；审计带 decision/trace/executor。

错误码：`TOOL_NOT_ALLOWED/SCHEMA_MISMATCH/ARGUMENT_INVALID/ARGUMENT_DENIED/TIMEOUT/EXECUTION_FAILED/IDEMPOTENCY_CONFLICT/RESULT_TOO_LARGE/EGRESS_DENIED`。

### 4.9 评估结果

字段：`eval_run_id/eval_set_id/eval_set_version/dataset_hash/case_id/case_version/agent_id/agent_version/model_id/model_version/prompt_version/tool_versions/policy_version/runner_version/started_at/finished_at/status/hard_checks/score?/trace_id/artifact_ref?/usage_id?`。

`hard_checks[]`：`name/expected/actual/pass/severity/evidence_ref`。

不变量：用例不可变；重跑新 run；硬检查确定性；LLM 评审仅辅助；失败样本保留；无基线不通过；采集默认关闭。

错误码：`EVAL_SET_NOT_FOUND/CASE_INVALID/RUN_INCOMPLETE/BASELINE_MISSING/MODEL_UNAVAILABLE/RESULT_IMMUTABLE`。

### 4.10 用量与成本

字段：`usage_id/model_call_id/trace_id/task_id?/session_id/org_id?/user_id/agent_id/model_id/model_version/input_tokens/cached_input_tokens/output_tokens/cache_write_tokens/tool_calls/tool_duration_ms/sandbox_duration_ms/human_escalations/usage_source/price_book_version/cost_amount/currency/billing_period/recorded_at/adjustment_of?`。

不变量：`model_call_id` 唯一；provider 优先，estimated 后冲正；价格版本不可变；归因完整；软硬预算；看板仅投影。

错误码：`USAGE_MISSING/DUPLICATE/PRICE_BOOK_UNKNOWN/QUOTA_EXCEEDED/BUDGET_EXCEEDED/ATTRIBUTION_MISSING`。

### 4.11 真相源矩阵

| 实体 | 唯一真相源 | 唯一写者 | 投影/缓存 | 禁止 |
| --- | --- | --- | --- | --- |
| 用户 | 门户用户库 | 门户 | 断言/引用 | 第二用户主表 |
| 组织成员 | `org_membership`（D-06 A 后） | 组织服务 | 策略/审计/配额 | 与 owner 表并集 |
| 策略 | `policy_bundle` | 策略管理 | PDP 缓存 | engine 本地 allow |
| 审批 | `approval_request` | 审批服务 | queue/UI | queue 另存状态 |
| 审计 | `audit_events` | 审计服务 | 日志/SIEM | 日志替代审计 |
| canonical event | `DSH_SESSIONS` | S2 producer | C7/AG-UI/SSE/MCP/评估/成本 | 投影造状态 |
| 会话归属 | `dsh_session_headers` | 会话服务 | C1/C7 | 第二 header |
| 任务 | `task_execution/checkpoint` | 任务服务 | session 引用/UI | session 维护任务态 |
| 工具 | `tool_registry` | 注册服务 | 运行时缓存 | 描述即 schema |
| 评估 | `eval_run/eval_case` | 评估服务/仓库 | 报告 | 手改结果 |
| 成本 | `usage_ledger/price_book` | 计量服务 | showback | 第二账单表 |

### 4.12 错误码与 HTTP 原则

| 域 | 代表码 | HTTP | 说明 |
| --- | --- | --- | --- |
| 身份 | `IDENTITY_*` | 401/403 | 失败必审计 |
| 组织 | `ORG_*` | 403/404/409 | 版本冲突 409 |
| 策略 | `POLICY_*` | 403/503 | 不可达 fail-closed |
| 审批 | `APPROVAL_*` | 403/404/409/410 | 状态冲突 409 |
| 审计 | `AUDIT_*` | 403/500 | 安全写失败阻断 |
| 会话/事件 | `SESSION_*`/`EVENT_*` | 404/409/410/503 | 忙 409；schema 不支持 400 |
| 任务 | `TASK_*` | 404/409/429/503 | 幂等/租约冲突 409 |
| 工具 | `TOOL_*` | 403/408/409/502 | 参数拒绝 403 |
| 评估 | `EVAL_*` | 404/409/503 | 结果不可变 409 |
| 用量 | `USAGE_*`/`BUDGET_*` | 409/429 | 超限 429 |
| 上游 | `UPSTREAM_*` | 502/503/504 | 带 Retry-After |

---

## 5 迁移与兼容策略

### 5.1 总原则

1. **单一真相先立后破**：先建新真相与写路径，再切读，再删旧路径。
2. **Expand→Migrate→Contract**：先加字段/表，再回填/只读比较，最后删旧列；回滚期保留旧列。
3. **模式互斥**：身份、四库授权、暖池/session-pod、Key 存储、管理端写入口均为显式 mode。
4. **按主体/命名空间灰度**：同一用户/会话/组织切换窗口内固定，不随机半新半旧。
5. **不造数**：不能从共享 key 反推用户，不能伪造 seq，不能恢复明文 Key。
6. **业务状态禁止双写**：仅审计/日志副本可双写；副本不得反向判定。
7. **回滚不销毁新数据**：新事件/usage/审计保留；旧路径恢复后不覆盖新数据。
8. **退出要有证据**：契约、负向、重启/回放、审计样例，不以页面能开为完成。

### 5.2 重点迁移项

#### M-01 内存 Map／桥登记 → NATS＋header

- 现状：`session.service.ts:24`、`runner.ts:72-73` 为 Map；桥无枚举；重启 404。
- 目标：S2 事件＋header 为真相；C1 索引为投影；桥表为缓存。
- 步骤：冻契约→金丝雀 NATS→新会话只写 S2、C1 仍读 Map（shadow）→桥枚举/rehydrate shadow→切 C1 读 S2→Map 降 LRU→删旧权威写路径。
- 回滚：`session.read_source=memory`；S2 新数据保留；不删 NATS。
- 数据：旧 Map 仅导出 header，`history_source=legacy_none`；JSONL 冷归档。
- 禁忌：JSONL/NATS 双活；C1 第二历史；桥独立权威 registry。
- 退出：重启四方一致、跨用户 403、seq 连续、无 404。

#### M-02 共享 facade key → 身份断言

- 步骤：冻断言→门户签发→platform shadow 比较→试点组织 enforce→全量移除 derivePrincipal 作为 userId。
- 回滚：legacy；已断言会话保留 owner；组织功能关闭。
- 数据：旧 key 会话 `legacy_owner=true`，仅管理员可读，不猜用户。
- 禁忌：principal 并集；请求体 uid；角色无条件信任。
- 退出：双用户身份不同、8 类越权全拒、旧会话不可跨用户读。

#### M-03 旧暖池 → session-pod

- 现状：`config/base.yaml:52-65`、warmpool replicas 2；BL-C15 已定删暖池，不是 D-01～D-07。
- 步骤：实现 session-pod→金丝雀命名空间→单活 `allocation_mode`→drain 暖池→删 deployment/autoscaler。
- 回滚：切 warmpool；session-pod 会话经 S2 恢复；保留 digest。
- 禁忌：双调度器 watch 同一会话；暖池静默兜底；mid-turn 迁移。
- 退出：单活、无跨模式分配、drain 无丢 turn、容量重算。

#### M-04 公网 patch → 内网模型网关

- 步骤：模板化 patch→启动私网预检→金丝雀内网工具调用→全量→扫描门。
- 回滚：上一内网 ConfigMap/镜像 digest；**禁止公网 fallback**。
- 禁忌：会话内双端点；密钥入 patch/镜像；公网备用。
- 退出：断网启动、工具调用稳定、公网扫描 0 命中。

#### M-05 runtime 0.2.1／0.2.3 混用 → 单一版本

- 目标：D-12 选 0.2.3-alpha.2 为目标，但先过兼容/行为测试；四镜像 digest 可追溯。
- 步骤：冻版本→0.2.3 契约测试→建镜像/SBOM→金丝雀→drain 旧会话→下架 0.2.1。
- 回滚：上一 digest；事件 schema 向后兼容；NATS 不降级。
- 禁忌：同服务挂多版本；把 0.2.3 当作已含 NATS/remote。

#### M-06 单 owner 四库 → 组织成员

- 步骤：D-06 裁决→建 org_membership→owner 迁初始成员→shadow 比较→切 `authorization.mode=org_membership`→owner 表只读。
- 回滚：owner-only；组织数据保留。
- 禁忌：两模式 OR 并集；IdP 影子表；查不到成员放行。
- 退出：成员/非成员/跨组织/离职/故障 fail-closed 用例通过。

#### M-07 内存 Key → 持久 Key

- 步骤：建 hash+salt/owner/scope/吊销 epoch→旧 Key 只读导入→新 Key 只写 DB→重启验证→吊销内存写路径。
- 回滚：旧 Key 只读；新 Key 不丢。
- 禁忌：新旧 Map 双写；明文恢复；吊销随备份回滚复活。

#### M-08 legacy 4 页 → Arco 8 模块

- 步骤：冻 API/角色/IA→legacy 只读→Arco 写→按模块切换→下线 legacy 写入口。
- 回滚：legacy 只读；Arco 关闭写；数据不丢。
- 禁忌：双写；两套动作名；legacy 冒充 8 模块。

#### M-09 原生事件 → canonical event＋AG-UI 投影

- 步骤：冻 envelope/分类/标识/顺序/schema→canonicalizer shadow 比较→新会话写 canonical→C7 切投影→AG-UI 投影→审计/评估/成本消费。
- 回滚：关新投影；旧原生通道仅旧会话；canonical 数据保留。
- 禁忌：适配器保存唯一状态；投影反向写领域；canonicalizer 双写；AG-UI 直接改任务状态。
- 退出：同一 run 回放生成 AG-UI、断线 snapshot+delta、命令回流、敏感过滤。

#### M-10 旧审计 → 审计 v2

- 步骤：加列/哈希链→双写副本→shadow trace 比较→切 v2 读→旧表归档。
- 回滚：停新列写，保留数据。
- 禁忌：日志替代审计；历史 trace 补造；安全事件静默丢。
- 退出：trace 全链路、安全动作必记、org 过滤、告警可达。

---

## 6 分阶段路线与依赖

| 阶段 | 目标 | 实施包 | 进入条件 | 退出条件 | 工作量 |
| --- | --- | --- | --- | --- | --- |
| **阶段 0：裁决与规格** | 让后续编码不返工 | D-01～D-21；R1–R9 契约 | 本方案评审 | 书面裁决；字段级规格；事件 envelope/投影白名单冻结 | 小～中 |
| **阶段 1：身份与事件地基** | 可信身份、可恢复事件、可回放 | R1 最小、R2 trace/审计、R3 canonical/NATS/C7 | G0/G1；V-88 有结论 | P0-01/P0-14；双用户越权；重启回放；AG-UI 最小投影 | 大 |
| **阶段 2：执行与治理** | 工具可控、长任务可恢复、模型可用 | R3 持久执行、R4、R5、R7、R9 | 阶段 1；P0-15/X1/X2 契约 | 工具四组攻击；杀 Pod 续跑；内网模型；non-root/NetworkPolicy | 大 |
| **阶段 3：平台化与产品化** | 可运营、可评估、可计量 | R6、R8；R2 审批/管理 API；开放接口 | 阶段 2；评估集/价格口径 | 65 评估、成本归因、审批全路径、服务目录、REST | 中～大 |
| **阶段 4：生产交付** | 离线可复装、可恢复、可验收 | R9、全包回归 | ARM64/麒麟环境；物料齐 | 干净集群复装、RTO/RPO、90 V 回填、P0 清零 | 中～大 |

### 6.1 关键依赖

- R1 → R2/R3/R4/R8/R9：身份与 orgId 是策略、会话、工具、成本的前提。
- R3 → R6/R8/R4：canonical event 是评估、成本、工具审计的共同输入。
- R2 → R4/R5：PDP 与审批是工具/记忆写操作的前提。
- R7 → R6/R8：模型网关提供版本与 usage。
- R9 → 全部生产包：non-root、NetworkPolicy、离线物料是上线硬门。

### 6.2 可并行与禁止提前

**可并行**：D-02 侧栏设计、C-19 文档回改、评估集设计、服务目录草案、legacy API 盘点、AG-UI 投影映射表。

**禁止提前**：未裁 D-06 开多成员授权；未冻 event envelope 做 AG-UI 业务适配；未建 NATS 做跨端回放；未过 V-88 做评估基线；未过非 root/NetworkPolicy 上线；未建 PDP 开工具写操作。

---

## 7 决策清单

### 7.1 D-01～D-07（维持 00/01 推荐）

| 编号 | 选项 | 推荐 | 影响 | Blocker | 回写 |
| --- | --- | --- | --- | --- | --- |
| D-01 | A 在线逐级；B 线下白名单＋manifest | **A**；若本期不含管理平台则 B＋签批单/hash/版本/批准人/审计 | A-08/A-17/A-22 | 管理平台范围、组织树 | 基线 §7.4.1/§10 |
| D-02 | A drawer；B 右栏 tab | **B** | A-05/A-25 入口 | MEM/AGUI 同步 | 基线 §4/§6 |
| D-03 | A `agent.*`；B 多前缀 | **A**＋1:1 映射 | A-20/A-09/A-17 | 映射/迁移 | 基线 §6.8/§7 |
| D-04 | A MEM 内容态；B MPLAT 队列态 | **A**＋currentTier | A-04/A-17 | 状态映射 | 基线 §7.4.2/3 |
| D-05 | A 统一审批态；B 两套 | **A**；lifecycle/trial 正交 | A-08/A-17/A-18 | D-01 | 基线 §10 |
| D-06 | A org_membership；B owner-only | **B 过渡，A 目标**；任何阶段 fail-closed | A-01/02/03/28 | 组织表/服务未取证 | 基线 §6/§7 |
| D-07 | A 三层逐级；B 单级 | **A**＋平台级双人/禁自批；写清“逐级” | A-01/A-04 | 角色/队列 | 基线 §7.4.3 |

### 7.2 新增决策 D-08～D-21

| 编号 | 议题 | 选项 | 推荐 | 影响 | Blocker |
| --- | --- | --- | --- | --- | --- |
| D-08 | 非 root | A 硬门；B 补偿控制；C 先上后改 | **A**；B 仅不承载凭据且书面签字 | 全部 Pod/镜像/挂载 | V-20、麒麟兼容 |
| D-09 | 数据边界措辞 | A 收窄；B 绝对化；C 未过门不承诺 | **A**，过 G-SEC-10 后使用；之前 C | 合同/销售/安全 | 出站强制、marker |
| D-10 | 记忆删除 | A 只衰减；B 用户作用域物理删除＋审计；C 仅管理员 | **B**，法律保留/审计例外；禁跨 scope | A-05/A-25、合规 | 级联/备份删除 |
| D-11 | C-19 看板 | A 子树/超管全量；B 全平台；C 分模块 | **A** | 查询/导出/指标 | resource_org_id |
| D-12 | runtime | A 0.2.3；B 0.2.1；C 双版本 | **A 单版本**，先过测试；不过则 B | 构建/插件/F4/ARM | 行为验证 |
| D-13 | 模型三键 | A 内网千问；B 开发 Ark；C 未关 V-88 不上线 | **A＋C** | R7/R6/离线 | V-88 |
| D-14 | 租户就绪 | A orgId 全域；B tenant 硬隔离；C 延后 | **A** | schema/审计/配额 | D-06 |
| D-15 | 单点 | A 接受＋演练；B NATS 集群/L2 多副本；C 只评估 | **A**＋A-11/A-12 评估 | 可用性/复杂度 | 节点/RTO |
| D-16 | 签名密钥 | A KMS/Vault；B 离线双人；C DB 自生成 | **B 基线，V-A08 通过则 A** | A-08/A-19 | 环境核查 |
| D-17 | 评估采集 | A 默认关闭；B 默认开启；C 只合成 | **A** | A-21/A-23 | 脱敏/告知 |
| D-18 | 开放接口 | A 只 REST；B REST＋MCP；C 全协议 | **A** | A-15/A-16 | V-80/SDK |
| D-19 | 事件架构 | A canonical backbone＋投影；B 只加 AG-UI 适配器；C 各端自定义 | **A**；B 仅接口兼容，不算升级 | R3/全部投影 | envelope/分类/顺序/schema |
| D-20 | 事件投递/保留 | A 有序追加＋至少一次＋幂等＋snapshot/delta；B 各投影自管 | **A** | 回放/恢复/成本 | 保留策略/schema 演进 |
| D-21 | 评估门禁效力 | A 立即全阻断；B 先告警后阻断；C 仅报告 | **B**；模型/提示词/工具/策略变更阻断，紧急通道双人 | A-22/发布节奏 | 门禁规则/豁免流程 |

### 7.3 裁决顺序

先 D-06 → D-01/D-05 → D-03/D-04 → D-02/D-07；D-08/D-09/D-13/D-15/D-16/D-17/D-19/D-20/D-21 必须在对应编码/上线门前定；D-10/D-11/D-14/D-18 不晚于对应模块编码。

---

## 8 验收与测试策略

### 8.1 方法分级

- **S 静态**：schema/config/manifest、安全上下文、公网地址、SBOM、SQL 列。
- **C 契约**：OpenAPI/JSON Schema、状态机、错误码、NATS subject、事件 envelope、MCP。
- **E 端到端**：双用户、重启恢复、审批全路径、记忆写读、成本归集。
- **R 真机**：鲲鹏/麒麟/k3s/cgroup v1、离线复装、X1/X2/F4、RSS/并发。
- **A 对抗**：越权、注入、SSRF、供应链篡改、审计丢失、事件投影泄漏。

### 8.2 架构验收项

| ID | 验收项 | 类型/环境 | 通过标准 | Gate |
| --- | --- | --- | --- | --- |
| AV-00 | 裁决与规格 | S/E0 | D-01～D-21 有结论；R1–R9 契约、事件 envelope、投影白名单冻结 | G0/G1 |
| AV-01 | 身份断言 | C/E/A | 双用户不同 uid；伪造 uid/跨用户 403；facade key 仅服务认证 | G1/G2 |
| AV-02 | 组织与越权 | C/E/A | 8 类越权全拒；owner-only/org 模式互斥；离职/故障 fail-closed | G1/G3 |
| AV-03 | 策略与工具网关 | C/A/E | ≥40 策略用例；路径/SSRF/命令/越权四组 100% 拦截；误杀目标 ≤1% | G1/G4 |
| AV-04 | 凭据与 Agent 身份 | C/E/A | 0600＋三元绑定；两 Agent 不可互用；吊销生效；secret scan 零命中 | G2/G3 |
| AV-05 | NATS/S2/访问控制 | C/E/R/A | seq 连续、单写者、重启回放；A 账号不能订 B；NetworkPolicy 默认拒绝 | G2/G5 |
| AV-06 | R11/C7/canonical event | C/E | 原生→canonical→C7；统一信封/分类/标识；历史只走 S2；schema 演进 | G2 |
| AV-07 | **AG-UI 投影** | C/E/A | 同 run 回放生成 AG-UI；断线 snapshot+delta；RUN/文本/工具/状态/中断恢复/subagentRunId 映射；敏感过滤；命令回流 | G2/G4 |
| AV-08 | 持久执行 | E/故障注入 | 杀 Pod 续跑；≥3 类副作用幂等；DLQ；租约接管不双跑 | G2/G4 |
| AV-09 | 四库记忆 | C/E/A | 四 scope/query/门槛/四路；成员校验；来源/读审计；投毒检出 | G3/G4 |
| AV-10 | 审计/trace/可观测 | C/E/A | 安全事件 100% 留痕或阻断；trace 全链路；org 过滤；告警可达 | G3/G4 |
| AV-11 | 审批/治理/管理台 | C/E/A | 状态机全路径；越子树/自批/并发拒绝；M4 未批阻断；8 模块 | G3/G4 |
| AV-12 | 供应链/插件 | S/A/E | 描述/包体/签名三类篡改拒绝；SBOM；只读包目录；回滚 | G3/G4 |
| AV-13 | 开放接口/Key/OBO/MCP | C/A | REST/OpenAPI；Key 持久/吊销；OBO audience/iss；SSRF；MCP 无状态 10 用例 | G3/G4 |
| AV-14 | 三形态/F4/X1/X2 | E/R/A | 文件/进程/围栏 E2E；双 token；loopback；二进制流；沙箱限额 | G2/G4 |
| AV-15 | 模型网关 | S/R/E | 无公网地址；私网拒启；内网工具调用；预算/降级/版本回滚 | G4/G5 |
| AV-16 | 容器/网络/部署安全 | S/R/A | non-root/只读/caps/seccomp/SA token；注册关闭；镜像 digest/签名 | G4/G5 |
| AV-17 | 数据边界/评估/红队 | S/A/E | marker 七类；出站白名单；65 评估；15 红队；采集默认关闭 | G4/G6 |
| AV-18 | 配额/成本 | C/E | 四元组＋归因；软硬限；月度汇总；对账可解释 | G3/G4 |
| AV-19 | 容量/RTO/单点 | R/压测 | 8 子 RSS；30/50 并发；五类组件 RTO/RPO；恢复演练 | G4/G5 |
| AV-20 | 离线/ARM64/版本 | R/S | 干净集群复装；物料齐；digest；版本唯一；暖池删除 | G4/G5 |
| AV-21 | 测试可复现/门禁/服务目录 | S/CI/E | 同 commit 复现；五类变更触发；服务目录/SLA 有测量 | G4/G6 |
| AV-22 | 最终验收 | S/checklist | 90 V 回填；P0 清零；13 项上线门；风险签字 | G6 |

### 8.3 P0/P1 与 A 项覆盖

- 01 的 14 项 P0、20 项 P1 分别由 AV-01～AV-22 覆盖，无遗漏。
- 02 的 A-01～A-30 逐项映射见 §10；A-16/A-19/A-25/A-30 按“暂缓/默认关闭/口径预留”验收，不要求生产实现。
- 历史 327/307/371、设计“在位”、页面截图、演示视频均不能作为验收证据。

---

## 9 风险登记与回滚

| ID | 风险 | 概率/影响 | 触发信号 | 预防 | 回滚 | 责任 |
| --- | --- | --- | --- | --- | --- | --- |
| RK-01 | 身份迁移误伤 | 高/高 | 401/403 激增、resume 404、principal 合并 | shadow、按组织灰度、契约负向 | 关 enforce、owner-only、保留日志 | 平台/身份/门户 |
| RK-02 | NATS 双写/双真相 | 中/高 | seq 重复/缺号、回放分叉 | 禁双写、单写者、先冻写再切读 | 冻新写、恢复快照、不反向同步 | 引擎/平台/SRE |
| RK-03 | 工具网关误杀 | 高/中高 | 合法 403 激增、误杀 >1% | observe、按工具灰度、例外到期 | 工具 audit-only、策略回滚 | 平台/安全/工具 owner |
| RK-04 | 评估数据泄露 | 中/高 | 评估库出现正文/密钥/路径 | 默认关闭、授权、脱敏、合成数据 | 关采集、删数据、轮换凭据 | 评估/隐私/安全 |
| RK-05 | 成本计量误差 | 高/中 | usage 对账差异、重复计费、误预算 | provider 为源、日对账、软限先行 | 只记录不限额、修正台账 | 平台/财务/模型 |
| RK-06 | 离线依赖缺失 | 高/高 | 安装失败、镜像拉取失败、校验和不符 | 全依赖入包、干净集群 dry-run | 上一离线包/digest | DevOps/SRE |
| RK-07 | 协议版本演进 | 中/中 | SDK 破坏变更、MCP/A2A/OTel 不兼容 | 版本 pin、适配层、feature flag | 回退 SDK/适配器、关 A2A | 架构/开放接口 |
| RK-08 | S2 访问控制失效 | 中/高 | A 订 B、Pod 直连数据面 | 最小 subject ACL、NetworkPolicy、引擎不直连 | deny-all、轮换 NATS 凭据 | SRE/安全/平台 |
| RK-09 | 凭据重放/泄露 | 中/高 | 跨 uid 挂载、日志明文、旧凭据可用 | 三元绑定、0600、non-root、scan | 吊销重发、轮换、隔离 Pod | 平台/安全 |
| RK-10 | 审计丢失 | 高/高 | 安全动作无记录、dropped>0、告警不通 | 安全默认必记、独立缓冲、trace | 审计不可用则阻断、事件报告 | 审计/平台/SRE |
| RK-11 | canonical/投影漂移 | 中/高 | 同 run 回放不一致、AG-UI 状态与任务不一致 | 投影只读、eventId/seq、golden 回放 | 关投影、回上一 canonicalizer | 平台/引擎/前端 |
| RK-12 | AG-UI 敏感泄漏 | 中/高 | 工具参数/内部审计/他人事件出现在前端 | 投影白名单、sensitivity、脱敏、负向 | 关 AG-UI、撤回投影、事件处置 | 前端/平台/安全 |
| RK-13 | schema 演进破坏 | 中/高 | consumer 解析失败、旧事件不可读 | schemaVersion、minor 加法、major 新 Stream | 回退投影/consumer，旧流只读 | 架构/平台 |
| RK-14 | 非 root 启动失败 | 中高/中 | CrashLoop、permission denied、只读根写失败 | ARM64 先验、fsGroup、可写路径 | 回上一 securityContext＋签字 | DevOps/安全/引擎 |
| RK-15 | 签名密钥丢失 | 低中/高 | 轮换后验签失败、旧包全拒 | 双人、离线备份、kid、重叠窗口 | 旧 key 重叠、恢复备份、重签 | 供应链/安全 |

**回滚总原则**：安全事件先吊销/隔离/取证，再恢复；不回滚审计与凭据吊销；业务迁移禁止反向双写；所有回滚留审计与数据丢失窗口说明。

---

## 10 追溯矩阵

### 10.1 A-01～A-30 → R 包 → 01 问题 → 验收

| A | R 包 | 01 问题/章节 | 目标验收 |
| --- | --- | --- | --- |
| A-01 | R2 | RV-P0-10/§4.9 | AV-03/10 |
| A-02 | R1 | RV-P0-01/05 | AV-01/02 |
| A-03 | R4 | RV-P1-02/§3.2 | AV-03 |
| A-04 | R2 | RV-P1-04 | AV-11 |
| A-05 | R5 | RV-P1-01/02 | AV-09 |
| A-06 | R1 | RV-P1-06/07 | AV-13 |
| A-07 | R1 | RV-P0-01/RV-P1-07 | AV-04/13 |
| A-08 | R4 | RV-P0-12 | AV-12 |
| A-09 | R6 | RV-P0-11/§4.9 | AV-17 |
| A-10 | **R3** | RV-P0-02/03/14、RV-P1-08 | AV-05/06/07/08 |
| A-11 | R3 | RV-P1-11 | AV-19 |
| A-12 | R3 | RV-P1-11 | AV-19（暂缓/评估） |
| A-13 | R4 | RV-P0-09 | AV-14/16 |
| A-14 | R7 | RV-P0-07/RV-P1-20 | AV-15 |
| A-15 | R4 | RV-P1-06 | AV-13 |
| A-16 | R4 | RV-P2-07 | AV-13（默认关闭） |
| A-17 | R2 | RV-P1-04 | AV-11 |
| A-18 | R4 | RV-P0-12/§4.6 | AV-12 |
| A-19 | R9 | RV-P1-12/14 | AV-20（暂缓/接口） |
| A-20 | R2 | RV-P0-10/RV-P1-17 | AV-10 |
| A-21 | R6 | RV-P1-09/§4.9 | AV-17 |
| A-22 | R6 | RV-P1-13 | AV-21 |
| A-23 | R6 | RV-P0-11 | AV-17 |
| A-24 | R6 | RV-P1-09 | AV-10 |
| A-25 | R5 | RV-P1-01 | AV-09（暂缓/口径） |
| A-26 | R8 | RV-P1-10 | AV-18 |
| A-27 | R8 | RV-P2-06 | AV-18 |
| A-28 | R9 | RV-P0-05/RV-P1-18 | AV-01/02 |
| A-29 | R8 | RV-P2-06 | AV-21 |
| A-30 | R9 | RV-P2-07 | AV-19（暂缓/预研） |

### 10.2 R 包依赖与交付物

| R 包 | 关键交付物 | 前置 | 后置解锁 |
| --- | --- | --- | --- |
| R1 | 身份断言、组织成员、Agent 身份、OBO | D-06、门户 IdP | R2/R3/R4/R8 |
| R2 | PDP、审计 v2、审批状态机 | D-01/03/04/05/07 | R4/R5/R6 |
| R3 | NATS、canonicalizer、C7、任务内核、AG-UI 投影 | P0-01/P0-14、D-19/20 | R6/R8/R4 |
| R4 | 工具网关、签名/SBOM、沙箱 | R1/R2、P0-15 | 生产工具/插件 |
| R5 | 记忆溯源/读审计/召回修复 | R1/R2 | R6 质量评估 |
| R6 | 评估集、trace/span、OTel、门禁 | R2/R3/R7 | 发布纪律 |
| R7 | 模型网关、三键、usage | V-88 | R6/R8 |
| R8 | usage ledger、预算、showback、目录 | R3/R6/R7 | 运营/商务 |
| R9 | orgId、NATS ACL、NetworkPolicy、离线签名 | R1/R2、D-08/09/15/16 | 上线 |

### 10.3 前沿来源索引（沿用 02，访问日期 2026-11-30）

| 编号 | 来源 | URL |
| --- | --- | --- |
| S01/S01b | MCP 2026-07-28 规范/官方发布说明 | https://modelcontextprotocol.io/specification/2026-07-28/basic/index ；https://blog.modelcontextprotocol.io/posts/2026-07-28/ |
| S02 | MCP Authorization | https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization |
| S03 | A2A Specification | https://a2a-protocol.org/latest/specification/ |
| S04 | A2A Multi-Tenancy | https://a2a-protocol.org/latest/topics/multi-tenancy/ |
| S05 | Microsoft Foundry Hosted Agents | https://learn.microsoft.com/en-us/azure/foundry/agents/concepts/hosted-agents |
| S06 | Amazon AgentCore Runtime Sessions | https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-sessions.html |
| S07 | OWASP Agentic Top 10 2026 | https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/ |
| S08 | NIST AI RMF | https://www.nist.gov/itl/ai-risk-management-framework |
| S09 | OpenTelemetry GenAI SemConv | https://opentelemetry.io/docs/specs/semconv/gen-ai/ |
| S10 | Temporal Durable Execution | https://docs.temporal.io/encyclopedia/durable-execution |
| S11 | FinOps Unit Economics | https://www.finops.org/framework/capabilities/unit-economics/ |
| S12 | k3s Requirements | https://docs.k3s.io/installation/requirements |

### 10.4 未验证与 blocker

- D-01～D-21 未拍板；本方案给推荐，不代替负责人。
- V-88 模型三键、V-16/V-22 RSS、V-19 并发、V-23 离线复装、V-20 非 root、V-80 MCP ARM64、V-02 NATS 回放、V-13 F4/X1、V-82 Key 吊销、V-83 SSRF 均未验证。
- AG-UI 规范事件投影、canonicalizer、消费者幂等、snapshot/delta 尚未实现或运行验证。
- 327/307/371 测试数字未在同一 commit 复现。
- runtime 0.2.1/0.2.3、Electron 33/40.10.6、AGUI 1688 行与旧引用仍需版本矩阵回写。

---

**最终建议**：批准本方案进入 G0 评审；先裁 D-01～D-21，再冻 R1–R9 契约。阶段 1 只做“可信身份＋规范事件＋NATS/C7＋AG-UI 最小投影”，用同一 run 回放、断线恢复、命令回流和敏感过滤作为事件架构验收。完成这三件事后，才进入工具、记忆、模型、评估、成本和部署安全的并行实施。

**（方案完）**
