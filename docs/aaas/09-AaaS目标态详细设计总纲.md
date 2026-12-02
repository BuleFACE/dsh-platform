# AaaS 目标态详细设计总纲

> 文档性质：R1–R9 九份领域详细设计的整合总纲，不替代领域规格。
> 适用基线：DSH `0.2.3-alpha.3`；Node `24.22.3`；PoC 环境 Debian 13 x86_64；生产目标麒麟 V10 ARM64。
> 编写约束：本文件只做设计整合与收敛，不修改代码、不安装依赖、不启动服务、不提交/推送；未执行任何代码、测试、部署、性能或合规验证。
> 证据口径：`[事实]` 来自当前代码/部署清单/已有报告；`[设计]` 来自九份规格或本总纲收敛；`[假设]` 需后续验证；`[待确认]` 不得当作已实现或已承诺。

---

## 0. 文档信息与阅读顺序

### 0.1 文档信息

| 项 | 内容 |
| --- | --- |
| 文档编号 | 09-AaaS 总纲 |
| 版本 | v1.4（P-06 拍板 A 回写：Secret 引用起步、KMS 可插拔、S3 门禁） |
| 日期 | 2026-11-30 |
| 决策状态 | **P-01～P-06 全部已拍板（用户，2026-11-30）**：总 owner 包 6，已拍板 6，待拍板 0；P-06 采用 A（部署方 Secret 引用起步，KMS 可插拔） |
| 输入 | `04-AaaS前沿对齐的重新设计方案.md`；`09-01`～`09-09` 九份领域规格；M1/M2 当前代码与评审发现；`07-alpha3事件接缝PoC报告.md` |
| 输出关系 | 本总纲定“跨域契约与准入”；九份规格定“领域细节”；`09-决策追踪表.md` 定“决策编号与状态”；`09-设计代码差距矩阵.md` 定“设计—代码差距” |
| 不修改 | 九份领域规格、任何代码、部署清单、配置、数据库 |

### 0.2 阅读顺序

1. 先读 §1 一页纸结论与 §19 实施准入结论。
2. 再读 §4 架构收敛、§6 十个跨域决定、§17 十一项冲突收敛。
3. 需要落地时读 §8 接口总表、§9 数据所有权、§10 状态机、§16 NFR。
4. 需要排期时读 §18 分阶段计划与门禁。
5. 需要查决策编号时转 `09-决策追踪表.md`；需要查代码差距时转 `09-设计代码差距矩阵.md`。

### 0.3 状态标签

| 标签 | 含义 |
| --- | --- |
| 已实现 | 当前代码存在对应能力，且有测试或可复核证据 |
| 部分实现 | 当前代码存在部分能力，但缺关键字段、状态、隔离或真实环境验证 |
| 未实现 | 当前代码/部署中未找到对应能力 |
| 待 PoC | 设计已明确，但必须在真实 NATS/VM/ARM64/麒麟环境验证后才能宣称可用 |
| 设计目标 | 目标态契约，不得写成当前已具备 |
| 待确认 | 信息不足或需负责人拍板，不得编造 |

---

## 1. 一页纸结论

### 1.1 总体结论

九份领域规格在各自边界内基本自洽，但**不能直接拼成一套可实施的目标态**。整合后发现四类系统性问题：

1. **编号体系冲突**：04 重设计包 R1–R9、九份详细设计 R1–R9、基线引擎组件 R1–R11 是三套不同编号；04 的 R4/R5 在详细设计中互换，04 的 R6/R8 被拆分重组。若不先消歧，评审会把“R4 工具”和“R4 四库”当成同一件事。
2. **决策编号冲突**：九份规格大量使用 D-22+，同号不同义（例如 D-22 同时表示工作负载身份、会话注册表、MCP 边界、审计失败语义）。必须建立“规范编号 + 原文档别名”，不得合并同号不同决策。
3. **跨域真相源冲突**：会话注册表、审批存储、审计落点、上下文装配、R7/R8 成本边界、MCP 对外边界存在“两个真相源”风险。本总纲逐项收敛为单一真相源 + 只读投影。
4. **设计与代码差距被低估**：当前代码只覆盖 M1/M2 的一部分（C7 只读投影、四库 v1、MCP 绑定、审计 v1、归档），没有身份/组织、PDP、统一审批、审计 v2、工具网关、插件 registry、外部模型端点配置接入、评估/FinOps；真实 NATS、VM、ARM64、麒麟、非 root、备份恢复均未验证。

### 1.2 目标态一句话

**以 NATS JetStream 为会话事件唯一真相源，以平台控制面统一身份、策略、审批、审计、评估与发布，以无用户身份的无头引擎执行，以三种执行形态承载本地/云边/云 PC，以只读投影服务界面，以工具网关收口外部工具能力，模型仅按部署配置接入外部提供的端点。**

### 1.3 实施准入结论（先给结论）

| 准入类型 | 结论 | 依据 |
| --- | --- | --- |
| 设计评审准入 | **有条件通过** | 九份规格可评审；P-01～P-06 全部已拍板（2026-11-30）；P-06 采用 A（Secret 引用起步，KMS 可插拔），Secret 阶段 S3 安全控制验收前不阻塞设计评审、但 R1/R2 不能生产；11 项跨域冲突已按 §17 收敛，剩余为待 PoC/真机验证项，不得写成已实现 |
| 开发启动准入 | **R1/R2/R3 基础链路可有条件启动；R4–R9 受依赖阻塞** | 身份/策略/事件是其余域的前置；工具、插件、模型端点接入、评估、部署不得抢跑；R7 接入形态已定，但仍受 R1/R2/R8 依赖 |
| 试点准入 | **不允许直接试点** | 无真实 NATS/VM/ARM64 验证；无 PDP/审批/审计 v2；非 root/备份/RTO 未实测；外部模型端点未联调 |
| 生产准入 | **不通过** | P0 门禁（身份、策略、审批、审计、事件、非 root、ARM64、外部模型端点接入）均未闭环 |
| 对外承诺准入 | **不通过** | RTO/RPO、SLO、容量、合规结论均未实测；不得对外承诺 |

### 1.4 六个 owner 决策包（6/6 已拍板）

| 包 | 决策与状态 | 拍板结论 | 拍板后边界 |
| --- | --- | --- | --- |
| P-01 | 组织成员真相源与迁移（D-23，关联 D-06）——**已拍板（2026-11-30）** | PG `org_membership` 为运行时唯一真相；目录同步单向、不阻塞登录；旧会话/旧项目 `legacy_owner=true` 仅管理员可见；迁移与回滚脚本保留 | 多成员授权按 R1 落地；旧数据不强行回填；回滚不丢原归属 |
| P-02 | 审批在线化与统一存储（D-26、D-49，关联 D-01/D-05）——**已拍板（2026-11-30）** | 统一 `approval` 外壳＋领域表＋只读队列；在线审批为目标态；线下仅在已 approved 时受控导入，不建第二状态机 | 插件/工作台/工具审批共用外壳；本期不实现在线待办 |
| P-03 | 记忆删除/导出与合规（D-34、D-41，关联 D-10）——**已拍板（2026-11-30）** | 无用反馈只衰减；user scope 本人可删（墓碑＋审计）；assistant/project/platform 走管理员/审批；导出受控 | 不把“只衰减”扩大为所有作用域；备份删除按合规窗口 |
| P-04 | 生产可用性与安全门禁（D-74、D-73，关联 D-08/D-15）——**已拍板（2026-11-30）** | 非 root **无例外**硬门禁；接受单点但必须完成备份恢复/故障切换演练；整体 RTO 4h/RPO 1h（审计/usage 5m、NATS 1h、Mongo 24h）；独立 NAS/MinIO＋restic＋离线密钥双人 | 未达标不得上线，不设签字例外；HA 本期不承诺；RTO/RPO 仍须实测，未实测不对外 |
| P-05 | 模型侧接入形态（D-63～D-66，关联 D-80）——**已拍板（2026-11-30）** | 仅按部署配置消费外部模型端点；不自建/不采购网关，不做路由/自动协议探测/厂商管理/密钥托管/模型注册表 | 端点未提供则 R7 不可用，**不回落公网 Ark**；不做插件签名 |
| P-06 | 平台签名密钥托管（D-16、D-24；关联 P-05 边界、D-51 对照）——**用户已拍板（2026-11-30）：A** | 覆盖 R1 assertion/Agent 凭据签名与 R2 审计锚点/策略包签名；**A：部署方 Secret 引用起步，KMS 可插拔**（当前集群暂无 KMS/HSM）。平台只存 `key_ref`/`kid`、公钥/验证材料与版本；私钥由 Secret 提供，经专用签名 sidecar/服务或严格受限只读挂载使用；业务 Pod 不可直接读取、不落库、不进日志；`SigningKeyProvider`/`KeyRef` 接口；保留 `kid` 与版本，支持双签/验签过渡、轮换窗口、吊销旧 `kid` 与回滚 | Secret 阶段控制（最小 RBAC、只读卷、专用 SA、访问审计、轮换/吊销、恢复、break-glass、双人复核）须通过 S3 验收；**S3 未通过前 R1/R2 生产门禁 No-Go**（不再以拍板状态为由）；模型端点密钥仍按 P-05，插件签名仍按 D-51 取消，R9 镜像签名仍 D-72 |

> P-01～P-06 均已拍板，范围不变；**总 owner 包 6，已拍板 6，待拍板 0**。P-06 拍板为 A（部署方 Secret 引用起步，KMS 可插拔），D-16/D-24 按 Secret 基线实施，不再写成工程默认或待拍板；但拍板不等于实现，Secret 控制、KMS 迁移和 S3 验收仍待落地。D-51 已随 P-05 取消，不因 P-06 重新打开。**S3 Secret 安全控制验收通过前 R1/R2 生产门禁保持 No-Go**；可按 Secret 基线开发与预生产验证，但不得把“已拍板 A”写成“已实现/已通过验收”。其余 D-22+ 决策仍按“工程默认/待验证”推进，不得把工程默认写成已拍板或已实现。

> **历史材料口径**：`09-设计收口决策纪律与决策包模板.md` v1.0 是 2026-11-30 拍板前的治理规则与审计快照，其中关于 P-06 的拍板前记录（含 §5.4、§6 的决策包草案）已被本节 P-06 A 结论取代，不作为当前口径；引用时必须标注“已被 2026-11-30 拍板取代”。

### 1.5 十个最关键跨域决定

| # | 决定 | 收敛结论 | 规范决策号 |
| --- | --- | --- | --- |
| 1 | 会话绑定/注册表真相源 | PG `session_binding` 为唯一真相；NATS KV `dsh_session_registry` 仅作 C1 写的只读投影/缓存，带 `sourceVersion`/`projectedAt`、可重建；C1/bridge 的 Map 仅缓存；授权以 PG 为准 | D-28 |
| 2 | 会话事件真相源 | NATS JetStream `DSH_SESSIONS` 为唯一 canonical 历史；C7 只读投影 | D-19/D-20（04） |
| 3 | NATS 租户隔离 | 不用 `dsh.session.>` 兜底；采用 per-session scoped creds（推荐）或无点 sessionKey | D-78 |
| 4 | 审批存储 | 统一 `approval` 外壳 + 领域表 + 只读队列表；在线为目标是，线下只做受控导入 | D-26、D-49 |
| 5 | 审计双通道 | 安全事件同步 fail-closed；运营审计可有界缓冲/降级；两者不得混为“审计失败不阻断” | D-67、D-27 |
| 6 | 上下文装配 | 平台 `ContextAssembler` 唯一 owner；memory 插件降为 `MemoryPort`/本地适配器 | D-32 |
| 7 | MCP 边界 | 本期只做内部工具集成入口，不作为对外 API；D-18 仍只承诺 REST | D-44 |
| 8 | R7/R8 边界 | R7 只产外部模型端点调用事实与单次限制；R8 管价格、账本、组织预算、showback；`usage.recorded` 不是真相；usage 缺失标 estimated/unknown，不虚构精确成本 | D-80（随 P-05 收敛） |
| 9 | 审批中断语义 | `approval.requested` 是 run 的投影中断边界，不是 success/failure/cancel 终态；恢复开新 run | D-79 |
| 10 | 版本与生产门禁 | 设计按 alpha.3；生产镜像/运行时升级前，所有 alpha.3 行为标“待 PoC”，不得外推 | D-81 |

---

## 2. 目标、非目标、范围与版本基线

### 2.1 目标

1. **统一服务边界**：把“模型 API”升级为“模型 + Harness + 工具 + 状态 + 策略 + 评估 + 运维”的 AaaS 能力。
2. **统一真相源**：会话事件、审批、审计、四库、usage、插件 release、部署版本各有唯一真相源，其他一律只读投影/缓存。
3. **统一治理**：身份、组织、Agent 身份、OBO、PDP、审批、审计、评估门禁、发布与回滚形成闭环。
4. **统一执行形态**：本地引擎、云引擎 + X1 PC daemon、云 PC Pod + X2 sidecar 三形态共享同一契约，不复制业务逻辑。
5. **可验证交付**：每个域有验收用例、差距矩阵、回退方案；没有证据的能力不得写成已实现。

### 2.2 非目标（本期不做或明确后置）

| 非目标 | 边界 |
| --- | --- |
| 多租户硬隔离 | 不做 tenant 层/分库分 Stream；只贯穿 `org_id`，硬隔离后置 |
| A2A 跨组织互操作 | 本期不承诺；只保留 Agent Card/tenant 预留 |
| 全协议开放 | 本期只承诺 REST/SSE；MCP 仅内部工具入口；不承诺外部 SDK |
| 多 Agent 编排平台 | 不把多 Agent 作为默认答案；仅在任务可分解、接口清晰、故障可隔离时使用 |
| 持久执行全量 | Phase 1 只做事件持久化/回放；checkpoint/lease/DLQ/补偿后置（D-31） |
| 计费/chargeback | 本期 showback，不扣费；价格由财务+产品双签后激活（D-70） |
| 外部审计系统 | 生产按等保要求再接；本期 PG 追加表 + 哈希链 + WORM 归档（D-27） |
| 桌面全形态 E2E | 三形态契约统一，但桌面/X1/X2 的完整 E2E 不在本期验收 |
| 模型训练/微调 | 只做外部模型端点配置接入与调用策略，不做训练/微调 |
| 模型网关与模型管理 | 不自建/不采购模型网关；不做模型路由、跨端点自动回退、自动协议探测/转换适配层、厂商管理、模型注册表、模型密钥托管；端点由部署方提供 |

### 2.3 范围

- **纳入**：R1 身份/组织/Agent 身份/OBO；R2 策略/审批/审计/错误码；R3 会话/事件/NATS/C7/持久执行边界；R4 四库/记忆/上下文质量；R5 工具/MCP/审批/交付物；R6 插件/工作台/发布供应链；R7 外部模型端点接入/调用策略/usage 事实/降级；R8 可观测/评估/成本/FinOps；R9 部署/ARM64/麒麟/离线/备份/HA/迁移/回滚。
- **跨域纳入**：控制面/数据面/执行面分离；五层架构；三执行形态；接口总表；数据所有权；状态机；NFR；实施门禁。

### 2.4 版本基线

| 轨道 | 版本 | 用途 | 状态 |
| --- | --- | --- | --- |
| 设计基线 | DSH `0.2.3-alpha.3` | 所有目标态设计的行为基线 | `[设计]` 已统一 |
| 运行时 | Node `24.22.3` | 引擎/平台/调度器 | `[设计]`；当前仓库 `engines` 为 `>=24 <25` |
| PoC 环境 | Debian 13.7 x86_64；NATS 2.10.7 | 功能/失败注入 | `[事实]` 来自 R9；不外推性能 |
| 生产目标 | 麒麟 V10 ARM64；k3s；3 节点 | 离线交付 | `[设计]`；未实测 |
| 当前代码 | monorepo `0.1.0`；DSH 版本以镜像/闭包为准 | 现状 | `[事实]`；存在 alpha.2/alpha.3 漂移待核 |

> 版本纪律：任何“已在 alpha.3 验证”的表述，必须有镜像 digest、运行日志或测试记录；否则一律写“待 PoC”。

---

## 3. 关键假设与待确认信息

### 3.1 关键假设

| # | 假设 | 影响 | 验证方式 |
| --- | --- | --- | --- |
| A-01 | 生产模型端点由部署方提供，平台仅按部署配置接入；端点地址、模型标识、凭据引用与网络可达性由部署方保障（P-05 已拍板） | R7 配置契约、R9 网络/出口 | 部署联调 + V-07 |
| A-02 | 生产使用麒麟 V10 ARM64 + k3s，非 root **无例外**可运行全部自研 Pod（P-04 已拍板；尚未真机验证） | R9 全部 | 真机 preflight + PSA/Kyverno |
| A-03 | 身份源可由门户 JWT 换取平台签名断言；组织成员以 PG `org_membership` 为运行时真相（P-01 已拍板） | R1/R2 | 联调 + 迁移脚本 |
| A-04 | NATS JetStream 可作为会话事件唯一持久层；接受单点，但备份恢复与故障切换演练为上线前置（P-04 已拍板） | R3/R9 | 真实 NATS PoC + 故障注入 |
| A-05 | 审批可在线化；线下签批仅在已 approved 时受控导入（P-02 已拍板） | R2/R6 | 运营确认 + 导入演练 |
| A-06 | 旧会话/旧数据允许 `legacy_owner=true`，仅管理员可见，不强行回填全部历史；保留回退（P-01 已拍板） | R1/R4/R6 | 迁移方案评审 |
| A-07 | 四库向量索引可重建，条目 PG 为真相 | R4 | 重建演练 |
| A-08 | 本期不做多租户硬隔离，只做 org 逻辑隔离 | R1/R9 | 安全评审签字 |

### 3.2 已确认与待确认信息

| # | 结论/待确认 | 影响 | 状态/最晚确认点 |
| --- | --- | --- | --- |
| Q-01 | 组织成员数据源：PG `org_membership` 为运行时真相；目录同步单向；旧数据管理员可见并保留回退 | D-23；多成员授权 | **已关闭（P-01，2026-11-30）** |
| Q-02 | 审批：统一 `approval` 外壳＋领域表＋只读队列；在线为目标；线下仅导入 approved | D-26/D-49 | **已关闭（P-02，2026-11-30）** |
| Q-03 | 记忆：反馈只衰减；user scope 本人可删；其他 scope 管理员/审批；导出受控 | D-34 | **已关闭（P-03，2026-11-30）** |
| Q-04 | RTO/RPO：整体 4h/1h；审计/usage 5m、NATS 1h、Mongo 24h；接受单点但必须演练；非 root 无例外 | D-74/D-73/D-08/D-15 | **已关闭（P-04，2026-11-30）**；实测未完成 |
| Q-05 | 外部模型端点由哪个团队提供；端点地址、模型标识、凭据引用（Secret/env）与联调窗口 | R7 配置接入；不改变 P-05 接入形态 | S2 联调前 |
| Q-06 | 麒麟 ARM64 的镜像/原生依赖清单是否齐全 | R9 | 离线包冻结前 |
| Q-07 | 评估集所有者、黄金任务集来源、门禁阻断范围 | R8 | 首次 gate 前 |
| Q-08 | 服务目录/SLA 是否对外承诺 | D-71 | 服务目录发布前 |

> 处理规则：Q-01～Q-04 已随 P-01～P-04 关闭，不再作为开工阻塞；相关能力仍须按验收/PoC 证明，不得写成已实现。Q-05 只影响外部端点联调，不改变 P-05 已拍板的接入形态；Q-06～Q-08 未确认时，不得对外承诺。

---

## 4. 架构收敛

### 4.1 五层架构

```text
L1 门户/管理壳
  ├─ Portal（LibreChat 二开）：会话、市场、插件管理、工作台入口
  ├─ Admin（Arco Design React）：组织、策略、审批、审计、成本、发布
  └─ Desktop Shell：本地形态复用同一前端契约

L2 平台核心（platform-core，控制面 + 数据面）
  ├─ 接入：facade、portal JWT 校验、内部 token/mTLS
  ├─ 身份：identity/org、agent_identity、session_binding、OBO
  ├─ 治理：PDP、policy bundle、approval、audit v2
  ├─ 会话：session orchestration、C1 registry client、C7 只读投影
  ├─ 上下文：ContextAssembler、fourlib、lesson pipeline
  ├─ 工具：Tool Gateway/MCP Hub、manifest、invocation journal、artifact
  ├─ 插件：registry、verification、signature/SBOM、layer、workbench
  ├─ 模型：外部端点配置消费、调用策略、usage 事实（预算/账本归 R8）
  └─ 可观测/评估/成本：OTel、eval、finops

L3 DSH 无头引擎（headless；不认识用户）
  ├─ 执行 agent loop、工具编排、上下文消费
  ├─ 原生 NDJSON 事件 → engine-bridge
  └─ 不持有 uid/org/token；不直连四库；模型仅按部署配置访问外部端点

L4 执行层
  ├─ 形态一：本地引擎（桌面）
  ├─ 形态二：云引擎 + X1 PC daemon（用户设备执行）
  ├─ 形态三：云 PC Pod + X2 sidecar（云端桌面）
  ├─ scheduler + Kubernetes + 沙箱 + workspace
  └─ 网络策略/egress/资源配额

L5 存储与外部
  ├─ NATS JetStream（会话事件/KV/usage 队列）
  ├─ PostgreSQL（审计/四库/成本/评估/身份）
  ├─ MongoDB（门户认证/配置/索引）
  ├─ MinIO/Gitea（归档/工作区/profile）
  ├─ Secret 引用（起步）＋KMS/HSM（可插拔）（平台签名密钥；R1/R2 安全事项，不含模型凭据托管）
  └─ 外部模型端点（部署方提供）、MCP server、OTel 后端
```

### 4.2 三面分离

| 面 | 职责 | 组件 | 不做什么 |
| --- | --- | --- | --- |
| 控制面 | 注册、版本、策略、评估、发布、灰度、配额 | Registry、PDP、Approval、Eval、Release、Quota、Config | 不承载会话数据流；不直接执行工具 |
| 数据面 | 会话、run、事件、上下文、记忆、工具调用、交付物、usage | session、C7、ContextAssembler、Tool Gateway、Artifact、Metering | 不决定发布策略；不绕过 PDP |
| 执行面 | 引擎进程、沙箱、Pod/PC、workspace、网络 | engine、scheduler、sandbox、X1/X2、K8s | 不持有用户身份；不写平台业务库 |

### 4.3 三种执行形态

| 形态 | 执行位置 | 引擎 | 工作区 | 适用 | 关键约束 |
| --- | --- | --- | --- | --- | --- |
| 形态一 本地引擎 | 用户桌面 | 本地 DSH | 本地目录 | 单机、离线、低延迟 | 无平台网关时用同一 ContextAssembler 库；不双注入 |
| 形态二 云引擎 + X1 PC daemon | 云端引擎 + 用户 PC 执行工具 | 云端 | Gitea/远端 | 需要 PC 本地文件/应用 | X1 daemon 只执行受签名的工具请求；不持有平台 token |
| 形态三 云 PC Pod + X2 sidecar | 云端 PC Pod | 云端 | Gitea/PVC | 纯云端桌面 | X2 sidecar 只做桌面协议桥；Pod 非 root、网络最小化 |

> 三形态共享：同一 canonical envelope、同一工具 manifest、同一审批/审计契约、同一 ContextAssembler 算法。差异只在执行位置、凭据注入和网络策略。

### 4.4 引擎边界：不认识用户、无持久身份

目标态硬约束：

1. 引擎进程环境**不得**出现 `uid`、`org_id`、用户 token、OBO token、平台 admin token。
2. `SessionOpenRequest` 只允许 `sessionId`、`cwd`、`agentPreset`、`modelAlias`、`workspaceRef` 等执行参数；`userId` 由平台在 L2 绑定，不下传。
3. 当前代码 `dsh-bridge.adapter.ts:124` 要求 `userId` 必填，`:148` 把 `metadata.env` 透传给引擎；这是目标态的**阻断差距**，必须移除或改为平台侧受控注入。
4. 引擎不直连四库、不直连 MCP server、不内置公网模型地址；工具经平台网关，模型仅按部署配置调用外部端点（P-05）。
5. 引擎重启后不依赖本地持久状态；工作区由 Gitea/远端恢复；会话状态由事件重放。

### 4.5 事件与投影：NATS 唯一真相，C7 只读

```text
engine 原生 NDJSON
  → engine-bridge canonicalizer（单写者）
    → NATS JetStream DSH_SESSIONS（subject dsh.session.<sid>.event）
      → C7 只读消费 → snapshot/delta/SSE → Portal
      → audit/eval/cost/tree 投影（只读）
      → replay/rebuild/export（只读）
```

不可协商规则：

| # | 规则 | 违约处理 |
| --- | --- | --- |
| E-01 | canonical 历史只在 NATS stream | 内存 store 仅本地/单测；生产不得当权威 |
| E-02 | 同一 session 单写者 lease | `SESSION_WRITER_CONFLICT`；不得绕过 |
| E-03 | sequence 由 store 分配，连续 | 调用方传 sequence 只做断言；gap 拒绝 |
| E-04 | eventId 幂等，Msg-Id=sessionId:eventId | 重复返回原事件，不重复发布 |
| E-05 | 终态唯一（success/error/cancel） | 第二终态记 conflict，不覆盖 |
| E-06 | `approval.requested` 是投影中断，不是领域终态 | 恢复开新 run，新 runId |
| E-07 | C7 不写 NATS/KV/磁盘，不创造领域状态 | 重启可从 stream 重建 |
| E-08 | snapshot 是派生缓存，不是第二真相 | 丢失可全量 replay |

### 4.6 控制面/数据面接口原则

1. 工具、MCP、插件、四库、归档等外部能力经平台网关；模型不建平台网关，由执行侧按部署配置调用外部端点，端点由部署方提供。
2. 所有写操作有 `Idempotency-Key`；所有副作用有幂等键、去重、补偿/对账。
3. 所有鉴权在服务端强制；提示词不是安全边界。
4. 所有事件带 `trace_id`、`org_id`、`session_id`、`principal`；缺失则拒绝或标记。
5. 所有配置/策略/Agent/工具/插件/外部模型端点配置版本化；外部端点切换需显式配置变更 + 审计 + 回滚 + kill switch，不做运行时自动切换。

---

## 5. R1–R9 映射与编号消歧

### 5.1 三套 R 编号

| 编号体系 | 出处 | 含义 | 使用规则 |
| --- | --- | --- | --- |
| 04 重设计包 R1–R9 | `04-AaaS前沿对齐的重新设计方案.md` | 架构重设计包：R4 工具/插件，R5 记忆，R6 评估/可观测，R8 成本 | 引用时必须写“04 R4” |
| 九份详细设计 R1–R9 | `09-01`～`09-09` | 领域规格：R4 四库，R5 工具，R6 插件，R8 可观测/成本 | 引用时必须写“09 R4” |
| 基线引擎组件 R1–R11 | 设计基线 §L3 | 引擎内部组件：R1 薄驱动、R2 会话控制器、R11 事件出口 | 引用时必须写“引擎 R11” |

> 禁止裸写“R4”“R6”“R8”。评审材料中至少写到“04 R4 / 09 R4 / 引擎 R11”之一。

### 5.2 功能映射（04 → 09）

| 04 重设计包 | 主题 | 09 详细设计 | 覆盖关系 | 说明 |
| --- | --- | --- | --- | --- |
| 04 R1 | 身份、组织、Agent 身份、OBO | 09-01 R1 | 1:1 | 一致 |
| 04 R2 | 策略、治理、审批、审计 | 09-02 R2 | 1:1 | 一致 |
| 04 R3 | 会话、规范事件、持久执行 | 09-03 R3 | 1:1 | 一致 |
| 04 R4 | 工具、插件、执行围栏 | 09-05 R5（工具/MCP/交付物）+ 09-06 R6（插件/工作台/供应链） | 1:2 | 09 把工具与插件拆开 |
| 04 R5 | 记忆与上下文治理 | 09-04 R4（四库/记忆/上下文质量） | 1:1 | **编号互换** |
| 04 R6 | 评估与可观测 | 09-08 R8（可观测/评估/成本）中的评估/可观测部分 | 部分 | 09 R8 还吸收 04 R8 成本 |
| 04 R7 | 模型接入与可靠性 | 09-07 R7（外部模型端点接入/调用策略/usage 事实/降级） | 1:1+ | P-05 已拍板：不自建网关；R7 仅有单次调用限额，不承担组织配额/预算 |
| 04 R8 | 配额、成本、服务产品化 | 09-08 R8（预算/成本/FinOps/服务目录）+ 09-07 R7（调用事实） | 1:2 | 配额/预算归 R8；R7 只产调用事实 |
| 04 R9 | 多租户就绪与部署安全 | 09-09 R9（部署/ARM64/麒麟/离线/备份/HA）+ 09-01 R1（orgId） | 1:1+ | orgId 在 R1，部署安全在 R9 |

### 5.3 09 详细设计的域边界

| 09 规格 | 主题 | 主要真相源 | 主要依赖 | 不负责 |
| --- | --- | --- | --- | --- |
| 09-01 R1 | 身份/组织/Agent 身份/OBO | PG `dsh_identity`；`session_binding`；Secret 引用（`SigningKeyProvider`，KMS 可插拔） | 门户 IdP、组织源 | 策略决策、审批、会话事件 |
| 09-02 R2 | 策略/审批/审计/错误码 | PG `policy_*`、`approval*`、`dsh_audit` | R1 身份、org | 业务领域状态 |
| 09-03 R3 | 会话/事件/NATS/C7/持久执行 | NATS `DSH_SESSIONS`、KV | R1 绑定、引擎桥 | 工具/审批/插件业务 |
| 09-04 R4 | 四库/记忆/上下文质量 | PG `dsh_fourlib` | R1、R2、R8-Eval | 模型调用、工具执行 |
| 09-05 R5 | 工具/MCP/审批/交付物 | Tool Registry、Invocation Journal、Artifact | R1、R2、R3 | 插件发布、模型端点配置 |
| 09-06 R6 | 插件/工作台/发布供应链 | `plugin_*`、`preset_registry` | R1、R2、R9 | 审批引擎、会话事件 |
| 09-07 R7 | 外部模型端点接入/调用策略/usage 事实/降级 | 部署配置 `model-access`（base_url/model/client_protocol/credential_ref）、`model_call` 调用事实 | R1、R2、R8 | 模型网关、路由、自动协议探测/适配层、厂商管理、密钥托管、价格/账本/预算（R8） |
| 09-08 R8 | 可观测/评估/成本/FinOps | `dsh_audit`、`dsh_eval`、`dsh_finops` | R1、R2、R3、R7 | 业务执行、发布决策 |
| 09-09 R9 | 部署/ARM64/麒麟/离线/备份/HA | `release-manifest.json`、Git Secret、备份介质 | 全部 | 业务逻辑 |

---

## 6. 十个最关键跨域决定（详解）

### 6.1 D-28 会话绑定唯一真相源与 registry 只读投影

- **问题**：C7 重启/多副本/org 授权需要会话的 org/owner/status；当前 `session.service.ts:24` 是进程内 `Map`，`dsh-bridge.adapter.ts:70` 也是进程内 `registry`，重启即失。
- **候选**：A PG `session_binding` 为唯一真相，NATS KV `dsh_session_registry` 仅作只读投影/缓存；B 以 NATS KV 单独承载真相（不采用）；C 扩展 `dsh_session_headers`。
- **收敛**：A。平台 PG 是身份、组织、审批、审计的同域真相源，事务边界清晰；KV 与事件同基础设施，适合做 C7 的读模型，但不能承担授权真相。`session_binding` 保存 sid/org/owner/agent/status/binding 版本；C1 在绑定变更后写 KV 投影，投影携带 `sourceVersion`/`projectedAt`，可随时从 PG 重建或丢弃。
- **不变量**：PG `session_binding` 是唯一可写真相；KV 投影只含 org/owner/createdAt/status 等读模型字段，不存 token；C1/bridge 的 Map 只做 TTL 缓存；授权判定以 PG 为准；投影缺失/落后时 fail-closed 或回源 PG，不得反向覆盖 PG。
- **剩余风险**：投影与 PG 的版本一致性、多 C1 并发投影、KV 删除后重建、旧会话回填均未 PoC；当前代码仍是进程内 Map，目标 schema 未实现。

### 6.2 D-78 NATS 会话级 Subject ACL

- **问题**：subject `dsh.session.<sessionId>.event` 允许 sessionId 带点；NATS 权限按 token 通配，`dsh.session.*.event` 无法精确隔离带点 sessionId；给 `dsh.session.>` 等于允许所有会话。
- **候选**：A per-session scoped credential（精确 subject）；B 改无点 sessionKey；C 只靠应用层 writerEpoch。
- **收敛**：A。调度器签发/挂载 per-session creds；C7 只读账号；C 不满足“A 不能订阅 B”的验收。
- **剩余风险**：NATS operator/JWT 模式、凭据轮换、Pod 挂载、离线签发未 PoC。

### 6.3 D-26/D-49 审批存储与在线/离线

- **问题**：R2 推荐统一 `approval` 外壳 + 业务表；R6 需要插件/工作台领域表；基线 M1 是单表 + object_type；线下签批仍可能存在。
- **收敛**：统一 `approval`/`approval_action` 为审批状态唯一真相；`plugin_release`/`workbench_publish_request` 保留领域细节，用 `approval_id` 关联；`v_governance_queue` 只读 UNION 视图；在线审批为目标是；线下只允许导入 `approved`（`metadata.origin=offline_import`），不导入 pending，不另建状态机。
- **不变量**：同一对象版本一个非终态；hash 变化新审批；禁止自批/跳层；`approved` 不等于已发布，必须 `consume`。
- **剩余风险**：历史表迁移、双写一致性、队列视图性能未验证。

### 6.4 D-67/D-27 审计双通道

- **问题**：基线写“审计失败不阻断主流程”；R2/R8 要求安全事件 fail-closed。两者混在一起会导致安全事件被降级。
- **收敛**：
  - **安全审计**（鉴权、审批、密钥、发布、导出、删除、跨 org 查询）：同步写；失败返回 503 `AUDIT_UNAVAILABLE`，动作不执行/不完成；`security_critical=true`。
  - **运营审计**（普通读、配置变更、非安全操作）：可有界内存缓冲 + 计数 + 告警；恢复后按 `event_id` 幂等补写；缓冲满记 `dropped_total`，不得只打日志。
  - 两类共用 `audit_events` 表，但用 `security_critical`/`retention_class` 区分；查询/导出必须保留该字段。
- **剩余风险**：PG 单点、哈希链/WORM 归档、补写幂等、跨 org 查询审计未实现。

### 6.5 D-32 ContextAssembler 唯一装配 owner

- **问题**：平台 gateway 有 `assembleContextView`，memory 插件也有 prestep 注入；双注入会重复 token、重复审计、口径分叉。
- **收敛**：平台 `ContextAssembler` 是服务端唯一 owner；memory 插件在服务端 `injection.enabled=false`，只保留 `MemoryPort` 召回/写入适配；桌面/本地形态复用同一库；兼容期用 `context.owner=platform|plugin` 互斥开关，双开启动自检失败。
- **不变量**：一轮只注入一次；`injectionOwner` 必填；`ContextView` 不持久化，不是真相。
- **剩余风险**：插件改造范围、本地库同源、mnemon 写入/e2e 未验证。

### 6.6 D-44 MCP 内部边界

- **问题**：MCP 可作为工具集成入口，也可作为对外协议；04 D-18 只承诺 REST。
- **收敛**：本期 MCP 只做内部 Agent/工具集成入口，不作为对外 API/SDK 承诺；不改变 D-18 的“只 REST”对外口径；MCP ingress 只接受受控客户端，不直连 server。
- **剩余风险**：第三方 MCP server 供应链、协议版本、stdio 禁用、描述投毒未闭环。

### 6.7 D-63～D-66 外部模型端点接入（P-05 已拍板）

- **问题**：当前 `deploy/engine/patch.yml:14` 直连公网 Ark；`TokenUsage` 只有 3 字段；端点、凭据、超时、usage 均无统一配置契约。
- **拍板结论（2026-11-30）**：模型侧**不自建、不由本项目托管**；仅通过部署配置消费外部提供的模型端点。取消：薄自建模型网关、内网 Qwen 假设、模型三键作为平台配置体系、模型密钥 KMS/Vault 托管、模型厂商管理、模型路由/自动协议探测/转换适配层/模型注册表。
- **接入契约**：部署配置 `model-access` 声明 `base_url`、`model`、`client_protocol`、`credential_ref`（或 `credential_env`）；执行侧按配置调用；超时（connect/firstByte/total/streamIdle）、并发、单请求/窗口 token 上限、同端点有限重试、熔断、降级、usage 采集、审计关联均按 §8.7 的配置契约执行。
- **边界**：不做模型路由、跨端点自动回退、自动协议探测/转换适配层、厂商管理、密钥托管、模型注册表；不拥有组织预算/价格/账本（R8 唯一 owner）；端点不可用返回明确错误，不回落公网 Ark，也不自动切换到其他端点。
- **usage**：只消费外部端点返回的 usage；缺失时标 `estimated`/`unknown`，不虚构精确成本；`usage.recorded` 不是真相，R8 的 `usage_ledger` 才是。
- **剩余风险**：外部端点可达性/SLA、协议兼容性、usage 完整性、凭据注入方式、联调窗口未验证。

### 6.8 D-80 R7/R8 边界

- **问题**：R7 与 R8 都可能写 usage/成本，容易双写账本或重复计价。
- **收敛**：
  - R7：外部模型端点调用、单次调用限额、超时/重试/熔断/降级、调用事实与 usage 采集；不做价格、账本、组织预算、showback，不做模型路由。
  - R8：消费调用事实与 usage；价格表、账本、预算预留/结算、showback、对账；是预算/账本的唯一 owner；不重新定义 token 事实。
  - `usage.recorded` 不是真相；`usage_ledger` 才是。usage 缺失标 `estimated`/`unknown`，不虚构精确金额。
- **剩余风险**：端点 usage 完整性、估算口径、跨月对账、预算并发未验证。

### 6.9 D-79 审批中断与恢复语义

- **问题**：把 `approval.requested` 当 run 终态会导致恢复时同 runId 复活，C7 first-terminal-wins 误判。
- **收敛**：`approval.requested` 是 AG-UI 投影中断边界；原 run 保持 interrupted；批准后开新 run（新 runId，`resumed=true`，`causationType=command`，`causationId=approvalId`）；旧 tool attempt 以 `approval_pending` 关闭；新 attempt 新 callId，同一 invocationId/idempotencyKey。
- **剩余风险**：取消/审批竞态、旧 attempt 清理、C7 pendingInterrupts 清理未联调。

### 6.10 D-81 版本基线与生产门禁

- **问题**：alpha.2/alpha.3/rc.3/k8s1.32 存在漂移；设计按 alpha.3，但生产镜像/运行时未升级。
- **收敛**：设计按 alpha.3；生产镜像/运行时升级前，所有 alpha.3 行为标“待 PoC”；`release-manifest.json` 为版本唯一口径；镜像 label/集群实际与 manifest 不一致即 `VERSION_DRIFT`；不得多版本混跑。
- **剩余风险**：升级数据丢失窗口、旧插件兼容、ARM64 镜像未齐。

---

## 7. 组件职责、唯一真相源与禁止事项

### 7.1 组件职责表

| 组件 | 层 | 职责 | 可写真相 | 只读 | 禁止 |
| --- | --- | --- | --- | --- | --- |
| Portal | L1 | 会话、市场、插件/工作台入口 | UI 状态 | facade/C7 | 不直连引擎/四库/模型 |
| Admin | L1 | 组织、策略、审批、审计、成本、发布；不管理模型端点/厂商/密钥 | 管理操作 | 管理 API | 不绕过审批/审计；不提供模型管理 API |
| facade | L2 | 门户接入、聊天门面；不内置模型地址 | 无 | 身份、端点配置 | 不用共享 key 当用户身份；不代理模型网关 |
| Identity/Org | L2 | 用户/组织/成员/项目/Agent 身份/OBO | PG `dsh_identity` | 门户 IdP | 不把 token 下传引擎 |
| PDP | L2 | 策略决策、矩阵、版本 | `policy_*` | 身份/资源 | 不在提示词里做安全边界 |
| Approval | L2 | 审批状态机、队列、消费 | `approval*` | 领域对象 | 不建第二审批队列 |
| Audit | L2 | 审计写入/查询/导出/完整性 | `audit_events` | 业务事件 | 不用日志/trace 替代审计 |
| Session/C1 | L2 | 会话编排、绑定、registry 投影写入 | `session_binding`（唯一真相）；`dsh_session_registry`（只读投影） | 引擎桥 | 不把进程 Map 当真相；不把 KV 投影当授权真相 |
| C7 | L2 | 只读消费、normalize、投影、SSE | 进程内 Map | NATS/KV | 不写 NATS/不创造状态 |
| ContextAssembler | L2 | 唯一装配 owner、预算/脱敏/冲突 | 无（视图不持久化） | 四库、R1、R2 | 不写四库、不做审批 |
| FourLib | L2 | 四库条目、revision、幂等、墓碑 | PG `dsh_fourlib` | R1/R2 | 不维护第二审批态 |
| Lesson Pipeline | L2 | 经验候选/审核/衰减/归档 | `platform_lesson` | 四库/审计 | 不直接改规则/参数 |
| Tool Registry | L2 | manifest/版本/签名/描述哈希 | manifest 表 | — | 不从本地文件临时读 |
| Tool Gateway/MCP Hub | L2 | 鉴权、参数策略、审批编排、调用、净化 | invocation journal | manifest/approval | 不写 session stream；不维护审批态 |
| Artifact Service | L2 | 交付物字节/元数据/ACL/扫描 | artifact 表/对象存储 | invocation | 不把归档当 artifact |
| Plugin Registry | L2 | release/artifact/signature/SBOM/admission | `plugin_*` | R2 审批 | 不手改 index/层 |
| Layer Builder | L2 | 只读层、digest、两级开关 | 层产物 | registry | 不原地改层 |
| External Model Endpoint | L5（部署方） | 外部模型推理端点；非本平台组件 | 端点侧 | 调用配置 | 平台不管理厂商、不托管模型密钥、不建注册表/网关 |
| Metering/FinOps | L2 | 账本、价格、预算、showback | `usage_ledger`/`price_book`/`budget` | R7 调用事实 | 不改原始 usage；不重复计价 |
| Eval Service | L2 | 评估集/运行/baseline/gate | `dsh_eval` | R8 指标 | 不直接放行变更 |
| Scheduler | L4 | Pod 分配/回收/忙锁 | scheduler JSON | K8s | 不写会话事件 |
| Engine | L3 | agent loop、工具编排、原生事件 | 进程内/工作区 | 输入/工具结果/端点配置 | 不认识用户；不直连四库；模型仅按配置访问外部端点 |
| Engine Bridge | L3/L2 | 原生→canonical、单写者、终态收敛 | NATS stream（经 store） | 引擎 stdout/registry | 不自行分配 sequence |
| NATS | L5 | 事件/KV/usage 队列 | `DSH_SESSIONS`/KV | — | 不承载审计真相 |
| PG | L5 | 审计/四库/成本/评估/身份 | 各 schema | — | 不做事件历史 |
| Mongo | L5 | 门户认证/配置/索引 | 门户库 | — | 不做审计/账本 |
| MinIO/Gitea | L5 | 归档/工作区/profile | 对象/Git | — | 不与 local 双写 |

### 7.2 唯一真相源总则

1. 同一数据只有一个写者；其他组件只能读或派生。
2. 投影可重建；真相不可重建（除备份）。
3. 审批是真相，领域 `status` 是投影；队列是视图。
4. 审计是独立证据，不是业务状态；不能用审计反写业务。
5. `ContextView`、snapshot、market index、layer、showback 都是派生，不是真相。
6. 备份不是真相；恢复后必须校验 sequence/checksum/count。
7. 版本唯一口径是 `release-manifest.json` + 镜像 digest，不是某台机器。

### 7.3 禁止事项（跨域）

| # | 禁止 | 原因 |
| --- | --- | --- |
| X-01 | 引擎环境注入 uid/org/token | 破坏“引擎不认识用户”边界 |
| X-02 | 网关/工具直接写 `DSH_SESSIONS` | 破坏单写者/sequence |
| X-03 | C7 写 NATS/KV/磁盘 | 破坏只读投影 |
| X-04 | 审批状态存在业务表 | 双真相源 |
| X-05 | 审计失败一律降级 | 安全事件被丢 |
| X-06 | 四库插件与平台双注入 | 重复 token/审计 |
| X-07 | 用 `dsh.session.>` 做租户隔离 | 可订阅他人会话 |
| X-08 | MCP 作为对外 API 承诺 | 扩大攻击面/版本承诺 |
| X-09 | 引擎内置公网模型地址、公网回落或跨端点自动切换 | 数据边界/合规；端点只由部署配置指定 |
| X-10 | 同一对象多版本混跑 | 行为不可复现 |
| X-11 | 未验证 RTO/SLO 对外承诺 | 合同/赔付风险 |
| X-12 | 手改 market index/layer | 不可追溯 |

---

## 8. 接口总表

> 说明：`状态` 指当前代码是否有对应实现；`目标` 是九份规格的契约。路径统一 `/v1` 前缀；内部接口用 `/internal`；管理接口用 `/admin`。所有写接口要求 `Idempotency-Key` 或明确幂等键。

### 8.1 身份与组织（R1）

| 方法 | 路径 | 调用方 | 鉴权 | 幂等/顺序 | 主要错误 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| POST | `/v1/auth/exchange` | Portal | 门户 JWT | `jti` 一次性；短 TTL | `UNAUTHORIZED`/`ASSERTION_INVALID` | 未实现 |
| GET | `/.well-known/jwks.json` | 服务/网关 | 公开 | 缓存 | — | 未实现 |
| POST | `/v1/auth/obo` | 平台服务 | 服务身份 + 用户断言 | `jti`；短 TTL | `OBO_DENIED`/`SCOPE_DENIED` | 未实现 |
| POST | `/v1/auth/revoke` | 管理员/安全 | admin + 审计 | 幂等 | `REVOKE_FAILED` | 未实现 |
| POST | `/internal/sessions` | Portal/平台 | 内部 token/mTLS | `Idempotency-Key`；同 key 同 session | `SESSION_BIND_FAILED` | 部分（当前仅创建句柄） |
| GET | `/internal/sessions/{sid}/binding` | 引擎桥/网关 | 内部 token/mTLS | 读 | `SESSION_NOT_FOUND` | 未实现 |
| POST | `/internal/agents/{id}/credentials:rotate` | 管理员/CI | admin + 双人 | 幂等；`kid` 轮换 | `ROTATE_FAILED` | 未实现 |

### 8.2 会话、事件与 C7（R3）

| 方法/主题 | 路径/Subject | 调用方 | 鉴权 | 幂等/顺序 | 主要错误 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/v1/sessions/{sid}/agui/snapshot` | Portal/C7 客户端 | C7 token | 读 | `SESSION_FORBIDDEN`/`C7_DISABLED` | 已实现 |
| GET | `/v1/sessions/{sid}/agui/events` | Portal | C7 token | `afterCursor`/`afterSequence` 一致 | `CURSOR_SEQUENCE_MISMATCH` | 已实现 |
| GET | `/v1/sessions/{sid}/agui/stream` | Portal | C7 token | SSE；`Last-Event-ID`=cursor | 同上 | 已实现 |
| POST | `/internal/sessions/{sid}/turns` | Portal | 内部 token | 顺序；turnId | `ENGINE_UNAVAILABLE` | 已实现 |
| DELETE | `/internal/sessions/{sid}` | Portal/管理 | 内部 token | 幂等 | `SESSION_NOT_FOUND` | 已实现 |
| PUB | `dsh.session.<sid>.event` | engine-bridge | per-session creds | 单写者；sequence 连续 | `SESSION_WRITER_CONFLICT` | 部分（NATS store 代码，真实 NATS 待 PoC） |
| SUB | `dsh.session.<sid>.event` | C7 | C7 只读 creds | 按 sequence | `SESSION_SEQ_GAP` | 部分（mock 测试） |
| KV | `dsh_session_headers` | bridge | 写 creds | CAS/lease | `LEASE_CONFLICT` | 部分（代码，真实 NATS 待 PoC） |
| KV | `dsh_session_registry`（只读投影，可重建） | C1（投影写）/C7（读） | C1 写/C7 读 | 单写者投影 | `REGISTRY_UNAVAILABLE`（回源 PG） | 未实现 |
| KV | `dsh_session_snapshots` | Snapshotter/C7 | 平台写/C7 读 | 派生 | — | 未实现 |
| GET | `/v1/admin/c7/sessions/{sid}/diagnostics` | 运维 | admin | 读 | — | 未实现 |
| POST | `/v1/admin/c7/sessions/{sid}/resync` | 运维 | admin + 审计 | 幂等 | — | 未实现 |
| POST | `/v1/admin/c7/sessions/{sid}/quarantine/{seq}/skip` | 运维 | admin + 双人 | 幂等 | — | 未实现 |
| POST | `/v1/admin/c7/sessions/{sid}/rebuild` | 运维 | admin + 审计 | 幂等 | — | 未实现 |
| GET | `/v1/admin/sessions/{sid}/registry` | 运维 | admin | 读 | — | 未实现 |

### 8.3 策略、审批与审计（R2）

| 方法 | 路径 | 调用方 | 鉴权 | 幂等/顺序 | 主要错误 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| POST | `/v1/policy/decide` | 所有 PEP | 服务身份 + 用户断言 | `decision_request_id` 60s | `POLICY_DENY`/`POLICY_UNAVAILABLE` | 未实现 |
| GET | `/v1/policy/matrix` | 管理/审计 | admin/org_operator | 读 | `ORG_SCOPE_DENIED` | 未实现 |
| POST | `/admin/policy/bundles` | 策略管理员 | superadmin + 审批 | 版本化 | `POLICY_INVALID` | 未实现 |
| POST | `/admin/policy/bundles/{id}/validate` | 策略管理员 | superadmin | 幂等 | `POLICY_INVALID` | 未实现 |
| POST | `/admin/policy/bundles/{id}/activate` | 策略管理员 | superadmin + 双人 | 版本切换 | `POLICY_ACTIVATION_FAILED` | 未实现 |
| POST | `/admin/policy/bundles/{id}/rollback` | 策略管理员 | superadmin + 双人 | 幂等 | `POLICY_ROLLBACK_FAILED` | 未实现 |
| POST | `/v1/approvals` | 业务服务/运营 | 用户/服务身份 | `Idempotency-Key` 24h | `APPROVAL_DUPLICATE` | 未实现 |
| GET | `/v1/approvals` / `/{id}` | 审批人/发起人 | 用户/管理员 | 读；队列是视图 | `APPROVAL_NOT_FOUND` | 未实现 |
| POST | `/v1/approvals/{id}/decide` | 审批人 | 用户 + SOD | 幂等；同层重复返回原结果 | `APPROVAL_FORBIDDEN` | 未实现 |
| POST | `/v1/approvals/{id}/withdraw` | 发起人 | 用户 | 幂等 | `APPROVAL_TERMINAL` | 未实现 |
| POST | `/internal/approvals/{id}/consume` | 发布/工具/四库 | 内部 token | `(id, content_hash)` 幂等 | `APPROVAL_HASH_MISMATCH` | 未实现 |
| POST | `/internal/audit/events` | 各服务 | `X-Audit-Token` | `event_id` 幂等；批 100 | `AUDIT_UNAVAILABLE` | 部分（v1） |
| GET | `/admin/audit/events` | 管理员/审计 | admin/org_operator | 游标 `(ts,event_id)` | `ORG_SCOPE_DENIED` | 部分（v1） |
| GET | `/admin/audit/events/export` | 审计 | admin + 审批 | 异步；签名 manifest | `AUDIT_QUERY_FORBIDDEN` | 未实现 |

### 8.4 四库与上下文（R4）

| 方法 | 路径 | 调用方 | 鉴权 | 幂等/顺序 | 主要错误 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| POST | `/v1/context/assemble` | 内部服务 | mTLS/内部 token + R1 | 读；`queryHash` | `CONTEXT_SCOPE_DENIED` | 部分（gateway 有 assembleContextView） |
| POST | `/admin/context/preview` | 管理员 | admin + scope | 读 | — | 未实现 |
| GET | `/v1/fourlib/entries` | 用户/服务 | R1 + scope | 分页 | `FOURLIB_FORBIDDEN` | 部分（service 内部） |
| POST | `/v1/fourlib/entries` | 用户/服务 | R1 + 写权 | `Idempotency-Key` + `If-Match` | `FOURLIB_CONFLICT` | 部分 |
| DELETE | `/v1/fourlib/entries/{id}` | 本人/管理员 | R1 + 审计/审批 | 墓碑；幂等 | `FOURLIB_FORBIDDEN` | 未实现 |
| POST | `/v1/fourlib/entries/{id}/feedback` | 本人 | R1 | 同轮同目标唯一 | `FEEDBACK_DUPLICATE` | 未实现 |
| POST | `/v1/lessons/candidates` | 服务/工具轨迹 | 内部 + R1 | 去重 | `LESSON_REJECTED` | 未实现 |
| POST | `/v1/lessons/{id}/review` | 运营/超管 | admin | 幂等 | `LESSON_STATE_INVALID` | 未实现 |
| POST | `/v1/memory/exports` | 本人 | R1 + R2 审批 | 幂等 | `EXPORT_PENDING` | 未实现 |
| GET | `/v1/memory/exports/{id}` | 本人 | R1 + 审批 | 短 TTL | `EXPORT_EXPIRED` | 未实现 |
| POST | `/v1/memory/delete-requests` | 本人 | R1 + 审计/审批 | 幂等 | `DELETE_PENDING` | 未实现 |

### 8.5 工具、MCP 与交付物（R5）

| 方法 | 路径 | 调用方 | 鉴权 | 幂等/顺序 | 主要错误 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/v1/tools/manifests` | 引擎桥/网关 | 内部 token/mTLS | ETag 缓存 | `REGISTRY_UNAVAILABLE` | 未实现 |
| POST | `/v1/tools/{toolId}/invoke` | 引擎桥 | 内部 token/mTLS | `Idempotency-Key` 强制（非只读） | `TOOL_PARAM_DENIED`/`APPROVAL_REQUIRED` | 未实现 |
| POST | `/mcp`（ingress） | 内部 MCP client | 内部 token + manifest | JSON-RPC；无状态 | `MCP_PROTOCOL_ERROR` | 未实现 |
| POST | `/v1/artifacts`（内部） | 工具网关 | 内部 token | 内容寻址 | `ARTIFACT_REQUIRED` | 部分（archive artifacts，不是工具交付物） |
| GET | `/v1/artifacts/{id}` | 用户/服务 | R1 + ACL | 读 | `ARTIFACT_FORBIDDEN` | 未实现 |
| GET | `/v1/artifacts/{id}/content` | 用户 | R1 + ACL + scan | Range 可选 | `ARTIFACT_QUARANTINED` | 未实现 |
| POST | `/v1/artifacts/{id}/download-url` | 用户 | R1 + ACL | TTL 300s | `ARTIFACT_EXPIRED` | 未实现 |

### 8.6 插件与工作台（R6）

| 方法 | 路径 | 调用方 | 鉴权 | 幂等/顺序 | 主要错误 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| POST | `/v1/plugins/releases` | 发布者 | `plugin.publish` | 版本不可变 | `RELEASE_INVALID` | 未实现 |
| POST | `/v1/plugins/releases/{id}/artifact` | 发布者 | 发布者 | 内容寻址 | `ARTIFACT_HASH_MISMATCH` | 未实现 |
| POST | `/v1/plugins/releases/{id}/sbom` | 发布者/CI | 发布者 | hash | `SBOM_INVALID` | 未实现 |
| POST | `/v1/plugins/releases/{id}/signature` | 发布者/签名服务 | 发布者 | `kid` | `SIGNATURE_INVALID` | 未实现 |
| POST | `/v1/plugins/releases/{id}/verify` | 发布者/审核员 | 发布者 | 五步+八条 | `ADMISSION_FAILED` | 未实现 |
| POST | `/v1/plugins/releases/{id}/submit` | 发布者 | 发布者 | 创建 R2 审批 | `APPROVAL_REQUIRED` | 未实现 |
| POST | `/v1/plugins/releases/{id}/publish` | 运营/超管 | 审批 + consume | 幂等 | `RELEASE_NOT_APPROVED` | 未实现 |
| POST | `/v1/plugins/releases/{id}/revoke` | 安全/超管 | admin | 幂等 | `REVOKE_FAILED` | 未实现 |
| POST | `/v1/plugins/{id}/rollback` | 运营/超管 | admin | 幂等 | `ROLLBACK_FAILED` | 未实现 |
| GET | `/v1/plugins` / `/{id}` / `/{id}/releases` | 市场/管理 | 用户/管理员 | 读 | — | 未实现 |
| PUT | `/v1/plugins/{id}/visibility` | 运营/超管 | admin | 版本化 | `VISIBILITY_DENIED` | 未实现 |
| POST | `/v1/plugins/imports` | 双人/超管 | admin + 双人 | 幂等 | `OFFLINE_IMPORT_INVALID` | 未实现 |
| GET | `/v1/market/index` | 公开/内网 | 签名 | 派生 | — | 部分（脚本） |
| GET | `/v1/agent-presets` / `/{id}` | 用户 | 入站 Bearer | 读 | — | 未实现 |
| POST | `/v1/agent-presets/{id}/select` | 用户 | 用户 | 持久化待 D-60 | `PRESET_FORBIDDEN` | 未实现/待 PoC |
| GET/POST | `/admin/workbench/presets` | 管理员 | admin + org | 版本化 | `ORG_SCOPE_DENIED` | 未实现 |
| POST | `/admin/workbench/presets/{id}/publish` | 作者 | 作者 | 创建 R2 审批 | `APPROVAL_REQUIRED` | 未实现 |
| GET | `/admin/workbench/reviews` | 运营/超管 | admin | 只读视图 | — | 未实现 |
| PUT | `/admin/workbench/presets/{id}/visibility` | 运营/超管 | admin | 版本化 | `VISIBILITY_DENIED` | 未实现 |

### 8.7 外部模型端点接入与调用策略（R7）

> P-05 已拍板：R7 不自建/不采购模型网关，不新增平台模型管理 API。外部端点由部署方提供，平台只消费部署配置；原“模型网关”形态与相关管理接口已取消。R7 不负责模型路由、跨端点自动回退、自动协议探测/转换适配层、厂商管理、模型注册表、模型密钥托管，也不拥有组织预算/价格/账本（R8 唯一 owner）。

| 配置项 | 契约 | 约束/默认 |
| --- | --- | --- |
| `profile_id` | 部署配置 `model-access` 的 profile 标识 | 生产只允许一个 active profile；不是运行时注册表 |
| `base_url` | 外部模型端点根地址；随部署配置发布 | 由部署方提供；执行侧不得内置公网地址；未配置即 `MODEL_ENDPOINT_UNCONFIGURED` |
| `model` | 端点上的模型标识 | 由部署方与端点方约定；平台不维护模型注册表 |
| `client_protocol` | 客户端协议 | 显式配置 `openai_chat`/`anthropic_messages`；不做自动探测/协议转换适配层 |
| `credential_ref` / `credential_env` | Secret 引用或环境变量名；由部署方注入，二选一 | 平台不托管模型密钥、不提供 KMS/Vault 模型密钥管理；凭据不进入审计正文 |
| `timeout` | connect / firstByte / total / streamIdle | 超时取消并向 run 传播；错误可区分重试/不可重试 |
| `concurrency` / `token_limits` | 单端点最大并发、排队超时、单请求/窗口 token 上限 | 超限拒绝或排队；不自动切换端点 |
| `retry` / `circuit_breaker` | 同端点有限重试；连续失败熔断；半开探测 | 不跨端点自动切换；熔断按冷却/半开探测恢复；端点切换需显式配置变更并审计 |
| `degradation` | 端点不可用时的行为（`fail_closed`/`best_effort`） | 返回明确错误；不回落公网 Ark；不自动改调其他端点 |
| `usage` | 消费端点返回的 usage | 有则记录 uncached input/cache read/cache write/output；缺失标 `estimated`/`unknown`；不虚构精确成本 |
| `audit/trace` | 调用关联 | 必带 `model_call_id`、`trace_id`、`org_id`、`session_id`、`agent_id`；缺 org 标归因不完整 |

> R7 只产调用事实与 usage 事实，不写 `usage_ledger`、`price_book`、`budget`。预算判定/拒绝由 R8 提供，R7 在调用前查询；接口契约在 S2 冻结。usage 上报接口见 §8.8（R8）。

### 8.8 可观测、评估、成本与服务目录（R8）

| 方法 | 路径 | 调用方 | 鉴权 | 幂等/顺序 | 主要错误 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| POST | `/internal/audit/events` | 各服务 | `X-Audit-Token` | `event_id` 幂等 | `AUDIT_UNAVAILABLE` | 部分（v1） |
| GET | `/admin/audit/events` | 管理员/审计 | admin/org_operator | 游标 | `ORG_SCOPE_DENIED` | 部分（v1） |
| POST | `/internal/eval/runs` | 发布/评估 | 内部 token | `idempotency_key` | `EVAL_SET_NOT_FOUND` | 未实现 |
| GET | `/internal/eval/runs/{id}` | 发布/评估 | 内部 token | 读 | — | 未实现 |
| GET | `/internal/eval/runs` | 发布/评估 | 内部 token | 分页 | — | 未实现 |
| POST | `/internal/eval/gates/evaluate` | 发布 | 内部 token + 双人紧急 | 幂等 | `EVAL_GATE_BLOCKED` | 未实现 |
| POST | `/internal/eval/baselines` | 评估管理员 | admin + 双人 | 版本化 | `EVAL_BASELINE_MISSING` | 未实现 |
| POST | `/internal/usage/records` | R7/Metering | 内部 token | 幂等 | `USAGE_ATTRIBUTION_MISSING` | 未实现 |
| GET/PUT | `/admin/budgets` / `/{id}` | 管理员/财务 | admin | 版本化 | `BUDGET_CONFLICT` | 未实现 |
| GET | `/admin/costs/summary` | 管理员/财务 | admin | 读 | `ORG_SCOPE_DENIED` | 未实现 |
| GET | `/admin/costs/tasks/{taskId}` | 管理员/财务 | admin | 读 | — | 未实现 |
| GET | `/admin/costs/reconciliation/{period}` | 财务 | admin | 读 | — | 未实现 |
| GET | `/service-catalog` | 已认证用户 | 用户 | 读 | — | 未实现 |
| GET | `/admin/slo` | 管理员 | admin | 读 | — | 未实现 |

> usage 账本、价格、预算、showback 的唯一 owner 是 R8；R7 只提交调用事实与 usage。`usage_source=provider/estimated/unknown`；端点未返回 usage 时标 `estimated`/`unknown`，不虚构精确金额。预算判定/拒绝由 R8 执行，R7 不维护预算余额。

### 8.9 部署与运维（R9）

| 命令/接口 | 作用 | 调用方 | 鉴权 | 幂等 | 状态 |
| --- | --- | --- | --- | --- | --- |
| `dsh-ops preflight` | OS/内核/cgroup/磁盘/端口/Harbor | 运维 | 本机 | 是 | 未实现 |
| `dsh-ops verify-release --manifest` | manifest/镜像签名/digest/SBOM | 运维/CI | 签名 | 是 | 未实现 |
| `dsh-ops load-images --bundle` | 导入镜像并校验 digest | 运维 | 本机 | 是 | 未实现 |
| `dsh-ops install --profile prod` | 安装依赖/平台/观测/策略 | 运维 | 本机 | 是 | 部分（手工清单） |
| `dsh-ops smoke` | 健康/登录/一轮会话/审计尾字段 | 运维 | 本机 | 是 | 未实现 |
| `dsh-ops backup --component` | 备份并写 manifest | 运维/Cron | 本机 | 是 | 部分（仅审计 prune） |
| `dsh-ops restore --backup` | 恢复并写报告 | 运维 | 本机 | 是 | 未实现 |
| `dsh-ops verify-restore --report` | 校验 checks/smoke | 运维 | 本机 | 是 | 未实现 |
| `dsh-ops drift` | 镜像 digest/securityContext/版本漂移 | 运维 | 本机 | 是 | 未实现 |

### 8.10 错误码总原则

| 族 | 前缀 | 示例 | 语义 |
| --- | --- | --- | --- |
| 认证 | `UNAUTHORIZED`/`ASSERTION_*` | `ASSERTION_EXPIRED` | 身份不成立 |
| 授权 | `*_FORBIDDEN`/`ORG_SCOPE_DENIED` | `TOOL_PARAM_DENIED` | 权限/范围不足 |
| 策略 | `POLICY_*` | `POLICY_DENY`/`POLICY_UNAVAILABLE` | 默认拒绝；不可用时写路径拒绝 |
| 审批 | `APPROVAL_*` | `APPROVAL_REQUIRED`/`APPROVAL_MISMATCH` | 审批缺失/内容不一致 |
| 幂等 | `*_CONFLICT` | `IDEMPOTENCY_CONFLICT` | 同 key 不同请求 |
| 事件 | `SESSION_*`/`CURSOR_*` | `SESSION_SEQ_GAP`/`CURSOR_SEQUENCE_MISMATCH` | 顺序/游标错误 |
| 工具 | `TOOL_*` | `TOOL_TIMEOUT`/`TOOL_UPSTREAM_UNAVAILABLE` | 执行失败；区分可重试 |
| 模型端点 | `MODEL_*` | `MODEL_ENDPOINT_UNCONFIGURED`/`MODEL_TIMEOUT`/`MODEL_UNAVAILABLE`/`MODEL_STREAM_INTERRUPTED` | 外部端点未配置/超时/不可用/断流；区分可重试与不可重放 |
| 预算 | `BUDGET_*`/`MODEL_BUDGET_EXCEEDED` | `BUDGET_EXCEEDED`（R8 判定）/`MODEL_BUDGET_EXCEEDED`（R7 对外映射） | 组织预算硬限拒绝 |
| 审计 | `AUDIT_*` | `AUDIT_UNAVAILABLE` | 安全审计 fail-closed |
| 部署 | `IMAGE_*`/`BACKUP_*`/`VERSION_DRIFT` | `IMAGE_SIGNATURE_INVALID` | 准入/恢复/漂移 |

> 统一错误体：`{code, http_status, message, trace_id, retryable, retry_after?, details?}`。错误码稳定，不随 HTTP 状态耦合。

---

## 9. 数据所有权矩阵

| # | 数据 | 唯一真相源 | 写者 | 派生/缓存 | 保留/备份 | 所有者 |
| --- | --- | --- | --- | --- | --- | --- |
| DATA-01 | 用户/组织/成员/项目 | PG `dsh_identity`（目标；当前无） | Identity/Org | 门户会话、C7 缓存 | 按合规；备份 | R1 |
| DATA-02 | Agent 定义/身份/凭据 | PG `dsh_identity` + Secret 引用/`key_ref`（KMS 可插拔） | Identity/Org | 网关缓存 | `kid` 轮换；备份 | R1 |
| DATA-03 | 会话绑定 `sid↔uid↔agent↔executor` | PG `session_binding` | Session/C1 | 断言、缓存 | 会话期+审计 | R1/R3 |
| DATA-04 | 会话注册表（org/owner/status） | PG `session_binding`（唯一真相） | C1 | NATS KV `dsh_session_registry` 只读投影（`sourceVersion`/`projectedAt`）；C7/bridge Map 仅缓存 | 随 PG 备份；KV 可重建 | R3 |
| DATA-05 | canonical 会话事件 | NATS `DSH_SESSIONS` | engine-bridge（单写者） | C7 投影、审计/成本投影 | stream backup；RPO 1h 目标 | R3 |
| DATA-06 | writer header/lease | NATS KV `dsh_session_headers` | bridge | — | KV backup | R3 |
| DATA-07 | snapshot | NATS KV `dsh_session_snapshots` | Snapshotter | C7 | 可重建 | R3 |
| DATA-08 | 审批单/动作 | PG `approval`/`approval_action` | Approval | 队列视图、领域 status | 按合规；备份 | R2 |
| DATA-09 | 策略包/规则 | PG `policy_bundle`/`policy_rule` | PDP 管理员 | PDP 内存缓存 | 版本化；备份 | R2 |
| DATA-10 | 审计事件 | PG `dsh_audit.audit_events` | Audit | 报表/采样 | 哈希链/WORM；RPO 5m 目标 | R2/R8 |
| DATA-11 | 四库条目 | PG `dsh_fourlib.fourlib_resource` | FourLib | 向量索引、ContextView | 备份；墓碑 | R4 |
| DATA-12 | 平台经验 lesson | PG `platform_lesson` | Lesson Pipeline | 召回索引 | 备份 | R4 |
| DATA-13 | 反馈 | PG `memory_feedback` | FourLib | 物化列/缓存 | 备份 | R4 |
| DATA-14 | 工具 manifest | Tool Registry（PG/KV） | 发布者/审核 | 网关缓存 | 版本化；备份 | R5 |
| DATA-15 | 工具调用 journal | PG invocation journal | Tool Gateway | C7 投影 | TTL/保留；备份 | R5 |
| DATA-16 | 交付物 artifact | Artifact Service（对象存储 + PG 元数据） | Tool Gateway/Artifact | C7 只带 ref | 内容寻址；备份 | R5 |
| DATA-17 | 插件 release/artifact/signature/SBOM | PG `plugin_*` + 对象存储 | Plugin Registry | market index/layer | 不可变；备份 | R6 |
| DATA-18 | 工作台 preset/发布 | PG `preset_registry`/`workbench_publish_request` | Workbench | 代理缓存 | 版本化；备份 | R6 |
| DATA-19 | 外部模型端点配置（`model-access`：base_url/model/client_protocol/credential_ref/超时等） | 部署配置（Git/ConfigMap + Secret 引用） | 运维/部署方 | 执行侧只读缓存 | 随 `release-manifest.json` 版本化；凭据只在 Secret | R9/R7 |
| DATA-20 | 模型调用/usage 事实 | PG `model_call`（仅调用事实，不是账本） | R7 | usage 投影 | 按账本保留；备份 | R7 |
| DATA-21 | usage 账本 | PG `dsh_finops.usage_ledger` | R8 Metering | showback、对账 | 只追加；备份 | R8 |
| DATA-22 | 价格/预算 | PG `dsh_finops.price_book`/`budget` | R8 FinOps | 看板 | 版本化；备份 | R8 |
| DATA-23 | 评估集/运行/baseline | Gitea `dsh-eval` + PG `dsh_eval` | Eval | 报告 | 不可变；备份 | R8 |
| DATA-24 | 归档对象 | MinIO `dsh-archive` 或 `/data/archive` 二选一 | platform-core | 索引 | 备份；禁止双写 | R9 |
| DATA-25 | 工作区/profile | Gitea | 引擎/用户 | 本地缓存 | Git/LFS 备份 | R9 |
| DATA-26 | 部署版本/配置/Secret（含外部模型端点凭据引用） | Git（SOPS/SealedSecret）+ `release-manifest.json` | 运维/CI | 集群实际 | Git + 备份 | R9 |
| DATA-27 | 备份 manifest/恢复报告 | 备份介质 + `backup-manifest.json` | 备份 Job | — | 按保留 | R9 |
| DATA-28 | 遥测 | Prometheus/Loki/Tempo | OTel | 看板/告警 | 可丢；非真相 | R8 |

> 归档二选一：`local` 与 `minio` 不得同时写同一对象；生产必须在 `release-manifest.json` 锁定。若 `local`，`/data` 是归档真相源，必须备份；若 `minio`，`/data` 只保留运行态。

---

## 10. 状态机总表

| # | 对象 | 状态 | 终态/不可逆 | 关键不变量 | 规格 |
| --- | --- | --- | --- | --- | --- |
| S-01 | run | `running → cancelling → cancelled`；`running → completed/failed`；`running → interrupted` | completed/failed/cancelled | 每 run 最多一个 terminal；`approval.requested` 是投影中断，不是领域终态；恢复开新 run | R3 §7.1 |
| S-02 | C7 会话投影 | `idle → running → completed/cancelled/failed/interrupted` | 投影终态可被新 run 重置 | 投影不写 NATS；重启可重建 | R3 §7.2 |
| S-03 | ingest/sequence | `applied/duplicate/gap/resyncing/conflict` | 无 | seq 连续；gap 触发 catch-up；毒消息隔离 | R3 §7.3 |
| S-04 | writer lease | `active/pending → takeover` | 旧 epoch 被 fence | CAS 接管；epoch+1；pending 恢复 | R3 §7.4 |
| S-05 | C7 consumer | `starting/live/resyncing` | 无 | 只有完整 catch-up 才清 resync | R3 §7.5 |
| S-06 | 审批 | `draft → submitted → in_review → approved/rejected/withdrawn/expired/superseded` | 终态不可逆 | 同对象版本一个非终态；禁止自批/跳层；hash 变化新审批 | R2/R6 |
| S-07 | 工具 invocation | `requested → authorized → executing → succeeded/failed/denied/timed_out/cancelled/unknown/approval_pending` | succeeded/failed/denied/cancelled | `approval_pending` 不执行；`unknown` 不自动重试非幂等 | R5 §7.2 |
| S-08 | 副作用 | `not_started → in_flight → committed/failed/unknown/compensated` | committed/compensated | 与 invocation 正交；不得谎称未执行 | R5 §7.2 |
| S-09 | artifact | `created → pending → available → deleted`；`quarantined` | deleted/quarantined | 仅 available 可下载；软删保留哈希 | R5 §7.4 |
| S-10 | 插件 release | `draft → verified → published → superseded/revoked` | revoked/superseded | published ≠ approval.approved；必须 consume+层 | R6 §7.2 |
| S-11 | 工作台发布展示 | `draft/pending/approved_level/published/rejected/withdrawn` | 展示态 | 由 R2 + published_at 计算；禁止业务代码推进 | R6 §7.3 |
| S-12 | 插件 trial | `not_started → trial → expired/converted` | expired/converted | 与 release 正交；仅 sandbox；默认 7 天 | R6 §7.5 |
| S-13 | 记忆 lesson | `unverified → active → hidden/pending_version_review/archived/removed` | removed | 三道闸；版本变更复核；可恢复 | R4 §7.5 |
| S-14 | 四库条目 | 按库：memory `active/hidden/archived/deleted`；knowledge `unverified/active/rejected/archived`；rule `draft/approved/retired`；param `active/retired` | deleted/retired | 审批态在 R2；业务态不混审批 | R4 §7.1-7.4 |
| S-15 | eval run | `queued → running → passed/failed/error/cancelled` | 终态不可变 | 不跨版本混 baseline；error 不判 pass | R8 §7.1 |
| S-16 | eval gate | `evaluating → pass/block/approved_emergency → consumed/expired` | consumed/expired | 缺 run/baseline 即 block；紧急双人 24h | R8 §7.2 |
| S-17 | usage | `provider/estimated/unknown → confirmed → reconciled → reversed` | reversed | 只追加；差异 adjustment；不改原记录；缺失 usage 标 estimated/unknown，不虚构精确金额 | R8 §7.3 |
| S-18 | budget | `normal → soft_breached → hard_breached` | 周期重置 | 软告警、硬拒绝；不自动退款；预算归 R8 唯一 owner | R8 §7.4 |
| S-19 | 审计写入 | `intent/committed/buffered/dropped/archived` | archived | 安全同步；运营可缓冲；不静默丢 | R8 §7.5 |
| S-20 | 部署发布 | `built → scanned → signed → verified → staged → canary → active → rolled_back/retired` | retired | manifest+digest；金丝雀；旧 digest 保留 | R9 §7.1 |
| S-21 | 节点 | `provisioning → baseline_installed → joined → ready → cordoned → draining → maintenance → rejoined → decommissioned` | decommissioned | 排空需无运行会话；PVC 先备份 | R9 §7.2 |
| S-22 | 备份/恢复 | 备份 `scheduled → running → completed/failed → verified/expired`；恢复 `requested → validated → quiesced → restoring → verifying → cutover/rolled_back` | closed/rolled_back | 不重叠；校验 checksum/count；恢复演练 | R9 §7.3 |
| S-23 | 迁移 | `planned → backup_verified → frozen → migrated → canary → promoted → unfrozen → closed` | closed/aborted | 双写即 abort；冻结后停写 | R9 §7.4 |

---

## 11. 身份、权限、租户隔离与审计

### 11.1 身份链

```text
Portal JWT
  → POST /v1/auth/exchange
    → 平台签名 assertion（sub=uid, org, roles, sid, agent_id, exp, jti）
      → session_binding（sid ↔ uid ↔ org ↔ agent ↔ executor）
        → agent_identity/agent_credential（每发布 Agent 独立身份）
          → OBO（sub=agent, act.sub=uid, aud, scope, jti, exp）
            → 下游资源（工具/四库/归档）
```

- 禁止共享 `facade.apiKey` 派生 `key:<digest>` 作为用户身份；它只能做服务认证。
- 禁止把用户 token 放进引擎环境；引擎只拿执行参数。
- OBO 短期、单 audience、最小 scope；下游必须校验 `aud`/`iss`/`exp`/`jti`。
- 外部模型端点不使用用户 OBO；执行侧使用部署方提供的端点凭据（Secret/env），凭据不进入审计正文。
- 撤销用 `revocation_epoch` + 短期 token；不等长 TTL。

### 11.2 组织模型

- `org_node`：组织树；`org_membership`：成员关系；`project`/`project_member`：项目授权。
- D-06 过渡：当前 owner-only；目标 `org_membership`；任何阶段 fail-closed。
- 旧会话：`legacy_owner=true`，仅管理员可见/可管理；不得自动授予新成员。
- 角色：`superadmin`、`org_operator`；无角色 → 403 `ROLE_REQUIRED`；越 scope → `ORG_SCOPE_DENIED`。

### 11.3 租户隔离

- 本期只做 `org_id` 逻辑隔离，不做 tenant 层/分库/分 Stream。
- 所有表/事件/审计/usage 必带 `org_id`；缺失拒绝或标记 `attribution_status=incomplete`。
- NATS 必须 per-session scoped creds；不得用 `dsh.session.>` 兜底。
- 管理查询服务端强制 org scope；跨 org 仅 superadmin + 审计。
- 多租户硬隔离后置；触发条件：客户要求物理隔离/等保/规模。

### 11.4 审计

- `audit_events` append-only；字段含 `event_id/ts/actor/org/scope/action/resource/decision/status/trace/session/task/approval/policy_version/security_critical/payload_hash/prev_hash/event_hash/retention_class`。
- 安全事件同步 fail-closed；运营事件有界缓冲 + 计数 + 告警；两类不得混。
- 查询/导出按 org scope；跨 org 查询本身写安全审计。
- 哈希链 + 定期 WORM 归档；外部审计系统按等保后接。

---

## 12. 安全威胁与防护（跨域）

| # | 威胁 | 场景 | 防护层 | 检测 | 剩余风险 |
| --- | --- | --- | --- | --- | --- |
| T-01 | 提示注入 | 工具结果/网页/记忆含指令 | 结果净化、指令/数据分离、工具参数策略、输出编码 | 注入特征、异常工具调用 | 新型注入无法全防 |
| T-02 | 工具输出污染 | 工具返回伪造审批/系统消息 | 工具结果不作为控制指令；审批只认 R2；schema 校验 | 事件类型/来源校验 | 上游 server 被控 |
| T-03 | 记忆投毒 | 恶意写入长期记忆 | 写入三道闸、来源/证据链、审核、作用域隔离 | 异常写入/低置信度 | 内部人员滥用 |
| T-04 | 越权调用 | 低权限用户调高权限工具 | PDP 默认拒绝、参数级策略、OBO scope、网关 PEP | 403/策略决策审计 | 策略配置错误 |
| T-05 | 凭证泄露 | token 进日志/引擎 env/事件 | 不进 env、不进事件、日志脱敏、短期凭据、Secret 引用＋最小 RBAC/只读挂载、KMS 可插拔 | secret 扫描、异常使用 | 内存 dump/供应链 |
| T-06 | 多租户串读 | 跨 org 查会话/审计/成本 | 服务端 org scope、NATS ACL、查询强制过滤 | 跨 org 403/审计 | 配置错误 |
| T-07 | MCP 供应链 | 恶意 server/manifest 篡改 | manifest 签名、描述哈希、SBOM、allowlist、无状态 HTTP | 验签失败/描述漂移 | 第三方 server 漏洞 |
| T-08 | 浏览器/计算机使用 | 钓鱼/误导/敏感操作 | 域 allowlist、下载扫描、敏感操作审批、人工接管 | 异常导航/下载 | 用户主动绕过 |
| T-09 | 多 Agent 级联 | 子 Agent 权限放大/失败传播 | 每 Agent 独立身份、scope 收敛、超时/预算、故障隔离 | trace/级联错误 | 复杂编排 |
| T-10 | 恶意用户诱导 | 诱导 Agent 超范围执行 | 最小自主性、审批、参数策略、kill switch | 行为基线/告警 | 社会工程 |
| T-11 | 审计篡改 | 删/改审计 | append-only、哈希链、WORM、双人 | 链校验/锚点 | 高权限运维 |
| T-12 | 模型数据外泄 | 端点配置错误/公网直连/跨端点切换 | 部署配置固定外部端点、网络 egress 白名单、禁止引擎内置公网地址 | 配置审计/egress 告警 | 部署方网络边界 |

---

## 13. 可靠性与恢复

### 13.1 状态分层

| 层 | 内容 | 真相 | 恢复 |
| --- | --- | --- | --- |
| 会话状态 | sid/org/owner/status | PG `session_binding` | 从 PG/备份恢复；NATS KV registry 投影重建 |
| 执行状态 | run/tool/approval | NATS stream + R2 approval + journal | 事件重放 + 审批/journas 对账 |
| 业务状态 | 四库/插件/成本/评估 | PG | 备份 + 迁移 |
| 工作区 | 文件/Git | Gitea/远端 | Git 恢复 |
| 投影 | C7/snapshot/showback | 派生 | 重建 |

### 13.2 超时与重试

| 层 | 超时 | 重试 | 说明 |
| --- | --- | --- | --- |
| 外部模型端点 | connect/firstByte/total/streamIdle | 同端点有限重试；不自动跨端点切换 | 流式取消传播；切换需显式改配置 |
| 工具 | 按 manifest `timeoutMs` | 只读≤2；幂等写同 key；非幂等不自动 | 超时副作用未知 → unknown |
| 沙箱/Pod | 调度/启动/执行 | 有限；失败释放 | 不重复建 Pod |
| 任务 | 总预算 | 不无限重试 | 超预算终止/升级 |

### 13.3 幂等与副作用

- 所有非只读工具强制 `Idempotency-Key`；保留≥7 天或覆盖最大重试+审批窗口。
- 同 key 同参数返回原结果；同 key 不同参数 409。
- 下单/支付/发消息等非幂等写：不自动重试；超时 `unknown`；人工对账/补偿。
- 审批批准后参数变化：contentHash 不匹配拒绝；旧审批 superseded。
- 删除/导出：幂等 + 墓碑 + 审计；物理删除按合规。

### 13.4 降级矩阵

| 故障 | 读路径 | 写路径 | 会话 | 告警 |
| --- | --- | --- | --- | --- |
| PDP 不可用 | 允许 last-known-good（≤5min，标记 stale；敏感读不降级） | 一律拒绝 | 可读不可写 | P1 |
| 审批不可用 | 队列只读 | 需审批动作拒绝 | 挂起 | P1 |
| 审计不可用 | 查询降级 | 安全事件拒绝；运营缓冲 | 高危动作阻断 | P0 |
| NATS 不可用 | C7 用最后 snapshot | 事件写失败；不伪造成功 | 中断/重连 | P0 |
| 外部模型端点不可用 | 返回明确错误 | 不直连其他端点/公网 | run 失败/重试 | P1 |
| 工具网关不可用 | manifest 缓存只读 | 调用拒绝 | 工具步骤失败 | P1 |
| PG 不可用 | 缓存/只读 | 审计/四库/成本写失败 | 受限 | P0/P1 |
| MinIO/归档不可用 | 元数据可读 | 上传失败 | 交付物降级 | P1 |

---

## 14. 评估、可观测性与 SLO

### 14.1 评估

- 评估集：黄金 30 + 边界 20 + 对抗 15（R8 建议；具体用例待定）。
- 五类变更触发 gate：模型端点/模型版本、提示词、工具、策略、Agent 版本。
- `shadow` 只记录；`gate` 阻断；紧急双人 24h + 72h 补跑。
- baseline 必须 active；结果不可变；跨版本不混 baseline。
- 评估采集默认关闭；开启只采摘要/哈希，不采正文；按租户配置。

### 14.2 可观测

- 端到端 trace：portal → facade → session → engine → bridge → NATS → C7 → tool/external model → audit/cost。
- 指标：run 成功率、投影延迟、工具成功率/审批等待、外部模型 TTFT/token、usage 入账延迟、审计失败、预算拒绝。
- 日志：结构化；不记录 token/正文；敏感字段脱敏。
- 保留建议：metrics 90d、logs 30d、traces 7d；审计按合规。均为建议值，未验证。

### 14.3 SLO（建议值，工程默认；未实测）

| SLO | SLI | 目标 | 窗口 | 状态 |
| --- | --- | --- | --- | --- |
| Facade 可用性 | 非 5xx / 总请求 | 99.5% | 30d | 建议，未实测 |
| Run 成功率 | 成功 run / 总 run | 95% | 30d | 建议，未实测 |
| 投影新鲜度 | `projection_lag` P95 | ≤2s | 30d | 建议，未实测 |
| 审计安全事件完整性 | 已提交或已拒绝 / 尝试 | 100% 可解释，0 静默丢 | 30d | 硬目标 |
| usage 入账及时性 | 15min 内入账比例 | ≥99.9% | 30d | 建议 |
| 对账一致率 | 匹配金额 / 账单金额 | ≥99.5% | 月 | 建议 |
| Eval 门禁覆盖 | 五类变更有 gate 记录 | 100% | 月 | 硬目标 |
| 告警送达 | 成功送达 / 触发 | ≥99% | 30d | 建议 |

> 对外 SLA 只引用已验证 SLO；未验证前只做内部目标（D-71）。

---

## 15. 成本模型与预算

### 15.1 成本四元组

- 模型：uncached input、cache read、cache write、output；`usage_source=provider/estimated/unknown`；只消费外部端点返回的 usage。
- 工具：调用次数、时长、输入/输出字节、egress。
- 沙箱：CPU/内存/时长/存储。
- 人工：审批等待、人工接管、补偿。
- 基础设施：NATS/PG/Mongo/MinIO/观测。

### 15.2 归因

- 必填：`org_id`、`user_id`、`agent_id`、`task_id`、`model_call_id`/`invocation_id`。
- 缺失：`USAGE_ATTRIBUTION_MISSING`；不静默写 unknown。端点未返回 usage 时由 R7 标 `estimated`/`unknown`，R8 不得据此虚构精确金额。
- 账本只追加；对账差异用 adjustment；不改原始记录。

### 15.3 预算

- 默认 org 月预算 + project/agent 可选子预算；软 80%、硬 100%；不结转（D-65）。预算、价格、账本、showback 归 R8 唯一 owner；R7 不维护预算余额。
- 超硬限：拒绝新预留；已有调用可结算。
- 每成功任务成本 = 总成本 / 成功任务数；按 org/agent/task 三级看板。usage 缺失的任务标 `unknown`，不纳入精确成本分母。
- 本期 showback，不扣费；价格由财务+产品双签后激活。

---

## 16. NFR

| 类别 | 目标/约束 | 状态 | 验证 |
| --- | --- | --- | --- |
| 安全 | 默认拒绝；非 root **无例外**硬门禁；平台签名密钥托管采用 **P-06 A（Secret 引用起步，KMS 可插拔）**，平台只存 `key_ref`/`kid`/公钥/版本，私钥不进 env/事件、不落库、业务 Pod 不可读；禁止引擎内置公网模型地址；模型凭据按部署方 Secret/env 注入且不写审计；审计安全事件 fail-closed | P-04/P-06 已拍板；设计目标，未实测 | PSA/Kyverno、secret 扫描、红队；S3 完成 Secret RBAC/只读/专用 SA/轮换/吊销/恢复演练与签名验签验证 |
| 可用性 | Phase 1 接受单点，但备份恢复与故障切换演练为上线前置；不承诺 HA；Facade 99.5% 建议 | P-04 已拍板；未验证 | 故障注入/演练 |
| RTO | 整体 4h；审计/usage 5m；NATS 1h；Mongo 24h | P-04 已拍板目标；未演练 | 恢复演练；未达标不得上线 |
| RPO | 整体 1h；审计/usage 5m；NATS 1h；Mongo 24h | P-04 已拍板目标；未演练 | 备份校验；未达标不得上线 |
| 容量 | 30 并发/50 用户/8 子 Agent；NATS 20Gi；PG/ Mongo/ MinIO 按规划 | 未压测 | ARM64 压测 |
| 性能 | 投影延迟 P95 ≤2s；模型 TTFT 按端点；工具超时按 manifest | 未实测 | 基准/压测 |
| 可观测 | trace/metrics/logs 全覆盖；审计可下钻 | 部分（v1） | OTel 联调 |
| 离线 | 无公网；镜像/SBOM/签名均内网；外部模型端点由部署方提供并可达；离线导入受控 | 未验证 | 离线复装 |
| ARM64 | 麒麟 V10 ARM64；所有镜像 multi-arch；native 依赖覆盖 | 未验证 | 真机 preflight |
| 回滚 | `release-manifest.json` + 旧 digest；DB additive；无双重写 | 未验证 | 回滚演练 |
| 合规 | 审计保留/删除/导出；等保按需接外部审计 | 待确认 | 合规评审 |

---

## 17. 十一项跨域冲突收敛结论

### C-01 R 编号冲突

- **冲突**：04 R4=工具/插件、R5=记忆；09 R4=四库、R5=工具；基线引擎 R1–R11 又是另一套。
- **收敛**：见 §5；所有文档引用必须带前缀“04/09/引擎”；不重定义 04，不把 09 R4 写成 04 R4。
- **落点**：本总纲 §5；决策表 §0.2。
- **剩余**：历史文档中的裸 R 编号需在评审前批量标注。

### C-02 审批存储

- **冲突**：基线单表 + object_type；R2 统一外壳 + 业务表；R6 工作台分表；线下签批可能保留。
- **收敛**：统一 `approval` 外壳 + 领域表 + `v_governance_queue` 只读视图；在线为目标是；线下只导入 approved，不建第二状态机。见 §6.3。
- **落点**：D-26、D-49；R2 §6/R6 §4.3。
- **剩余**：历史 `workbench_publish_request` 迁移、队列视图性能、线下签批法律效力。

### C-03 审计失败语义

- **冲突**：基线“审计失败不阻断主流程”；R2/R8 安全事件 fail-closed。
- **收敛**：安全/运营双通道；安全同步 fail-closed；运营有界缓冲+告警；不得混写。见 §6.4。
- **落点**：D-67、D-27；R8 §8.1。
- **剩余**：PG 单点、哈希链、WORM、补写幂等。

### C-04 `approval.requested` 语义

- **冲突**：C7 把 `approval.requested` 当 run 终态；R3 说它是投影中断；恢复若同 runId 会冲突。
- **收敛**：投影中断边界；原 run 保持 interrupted；恢复开新 run（新 runId）；旧 tool attempt 以 `approval_pending` 关闭。见 §6.9。
- **落点**：D-79；R3 §7.1/R5 §4.4。
- **剩余**：取消/审批竞态、旧 attempt 清理、C7 pending 清理。

### C-05 四库上下文双注入

- **冲突**：平台 `assembleContextView` 与 memory 插件 prestep 都可能注入。
- **收敛**：平台 ContextAssembler 唯一 owner；插件降为 MemoryPort/本地适配器；互斥开关；`injectionOwner` 必填。见 §6.5。
- **落点**：D-32；R4 §4.2。
- **剩余**：插件改造、本地库同源、mnemon 写入/e2e。

### C-06 R7/R8 边界

- **冲突**：R7 与 R8 都写 usage/成本；可能双写账本/重复计价。
- **收敛**：R7 只产外部端点调用事实与单次限制；R8 管价格/账本/预算/showback；`usage.recorded` 不是真相；usage 缺失标 estimated/unknown，不虚构精确成本。见 §6.8。
- **落点**：D-80；R7 §13.3/R8 §4.2。
- **剩余**：端点 usage 完整性、估算/对账口径、跨月、预算并发。

### C-07 会话绑定与注册表

- **冲突**：C1/bridge 进程 Map；C7 重启丢失；org 授权无真相。
- **收敛**：PG `session_binding` 为唯一真相；NATS KV `dsh_session_registry` 仅 C1 写的只读投影/缓存，带 `sourceVersion`/`projectedAt`、可重建；Map 仅缓存；授权以 PG 为准。见 §6.1。
- **落点**：D-28；R3 §4.5。
- **剩余**：投影/PG 版本一致性、KV 重建、多 C1 并发、旧会话回填。

### C-08 NATS dotted sessionId

- **冲突**：subject 允许点；`dsh.session.*.event` 无法精确隔离；`dsh.session.>` 等于全开。
- **收敛**：per-session scoped creds（推荐）或无点 sessionKey；未完成 PoC 前不得宣称租户隔离。见 §6.2。
- **落点**：D-78；R9 §6.3。
- **剩余**：operator/JWT、轮换、离线签发。

### C-09 MCP 边界

- **冲突**：MCP 可作为对外协议；04 D-18 只承诺 REST。
- **收敛**：本期 MCP 仅内部工具集成入口；不对外 SDK/兼容承诺。见 §6.6。
- **落点**：D-44；R5 §2.2。
- **剩余**：第三方 server 供应链、协议版本、stdio 禁用。

### C-10 版本基线

- **冲突**：设计 alpha.3；生产镜像/运行时可能 alpha.2/rc.3；k8s 1.32 漂移。
- **收敛**：设计按 alpha.3；升级前所有行为标待 PoC；`release-manifest.json` 唯一口径。见 §6.10。
- **落点**：D-81；R9 §5.2。
- **剩余**：升级数据丢失窗口、旧插件兼容、ARM64 镜像。

### C-11 非 root/HA/RTO/RPO

- **冲突**：D-08 非 root 硬门禁；当前部署无 securityContext；D-15 接受单点；RTO/RPO 原未定。
- **收敛（P-04 已拍板）**：非 root 为**无例外**生产硬门禁，取消“非凭据负载+负责人签字”例外，未达标不得上线；接受单点，但必须完成备份恢复与故障切换演练；整体 RTO 4h/RPO 1h，审计/usage 5m、NATS 1h、Mongo 24h；备份使用独立 NAS/MinIO＋restic＋离线密钥双人。HA 本期不承诺。见 §16。
- **落点**：D-74、D-73、D-08、D-15；R9 §9/§11。
- **剩余**：真机非 root、PSA/Kyverno、备份恢复、RTO/RPO 实测、HA 方案。

> **对 `09-10` 交叉评审 P0 的回写**：P0-05（R7/R8 usage 与 budget 双真相）在本总纲口径下关闭——R8 是 `usage_ledger`、价格、预算、showback 的唯一 owner，R7 不建 budget/ledger 表、不再提供 `/admin/budgets`，只产调用事实与 usage 事实；P0-07（事件类型与 `usage.recorded` 通道）仅关闭 `model.*`/`usage.recorded` 相关部分——不新增 canonical `model.*` 会话事件，`usage.recorded` 不是会话历史真相、只走 R8 独立 usage 通道；`command.*` 事件分层仍开放，**不得将 P0-07 整体标为关闭**。上述为设计口径，R3/R8 规格正文与代码回写仍需对应 owner 完成。

---

## 18. 分阶段实施计划与门禁

### 18.1 阶段划分

| 阶段 | 目标 | 交付物 | 验收门禁 | 回退 |
| --- | --- | --- | --- | --- |
| S0 设计冻结 | 冻结九份规格 + 本总纲 + 决策表 + 差距矩阵 | 三份整合文档；6 个 owner 决策包（P-01～P-06 全部已拍板） | 评审通过；D-22+ 映射无歧义；冲突 C-01–C-11 有结论；P-01～P-06 结论已回写；P-06 记录 A（Secret 引用起步，KMS 可插拔） | 退回领域规格修订 |
| S1 基础闭环 | 身份/组织、PDP 骨架、审计 v2、NATS 真实链路、C1 registry | R1/R2/R3 最小可用；PoC 报告 | 真实 NATS 单写者/重放/故障注入；身份链 8 类越权；审计安全 fail-closed | 保留旧 facade key；C7 只读回退 |
| S2 受控试点 | 审批、工具网关、外部模型端点接入、四库装配、插件 registry 最小集 | 试点租户；SLO 基线；审批/工具/端点调用证据 | 审批四眼/超时；工具幂等/参数策略；外部端点配置/超时重试/usage；无双注入 | 关闭新能力开关；回退旧路径 |
| S3 生产就绪 | R9 ARM64/麒麟/离线/非 root/备份/RTO；R8 评估/观测/FinOps；R1/R2 平台签名密钥托管（Secret 基线） | 生产 release manifest；恢复演练报告；评估 gate；P-06 Secret 控制验收记录 | 非 root 全 Pod 无例外；ARM64 真机；备份恢复实测达 4h/1h；评估 gate 五类变更；**P-06 Secret 阶段安全控制验收通过并完成签名/验签/轮换/吊销/恢复验证；未通过则 R1/R2 生产 No-Go** | 回退上一 release；保留旧 digest |
| S4 规模化 | 插件市场/工作台、HA、多租户预研、A2A 预留 | 市场/工作台；HA 评估；容量报告 | 市场签名/吊销；HA 演练；容量压测 | 关闭市场；回退单点 |

### 18.2 门禁清单（P0/P1）

| 门禁 | 内容 | 级别 | 当前 |
| --- | --- | --- | --- |
| G-01 | 身份链：无共享 key 当用户；8 类越权拒绝 | P0 | 未通过 |
| G-02 | PDP 默认拒绝；策略版本/回滚；决策审计 | P0 | 未通过 |
| G-03 | 统一审批：四眼/禁自批/超时拒绝/消费 hash | P0 | 未通过 |
| G-04 | 审计 v2：安全 fail-closed；trace/org/decision；哈希链 | P0 | 未通过 |
| G-05 | NATS：真实单写者/sequence/重放/毒消息/租约 | P0 | 待 PoC |
| G-06 | 外部模型端点：配置注入/超时重试/熔断/usage 采集/无公网直连；不自建网关 | P0 | 未通过 |
| G-07 | 工具网关：manifest/参数策略/幂等/审批/artifact | P0 | 未通过 |
| G-08 | 四库：ContextAssembler 唯一 owner；无双注入；删除/导出 | P1 | 未通过 |
| G-09 | 插件完整性：摘要/SBOM/来源校验/准入/吊销/离线导入（签名不在本期） | P1 | 未通过 |
| G-10 | 非 root（无例外）/PSA/Kyverno；无特权容器 | P0 | 未通过 |
| G-11 | ARM64/麒麟/离线复装；镜像 multi-arch | P0 | 未通过 |
| G-12 | 独立介质备份/恢复演练；整体 RTO 4h/RPO 1h（审计/usage 5m、NATS 1h、Mongo 24h）；未达标不得上线 | P0 | 未通过 |
| G-13 | 评估 gate 五类变更；baseline active | P1 | 未通过 |
| G-14 | FinOps：usage 账本/价格/预算/showback | P1 | 未通过 |
| G-15 | 可观测：trace/metrics/logs/告警/on-call | P1 | 部分 |
| G-16 | P-06 平台签名密钥托管：已拍板 A（Secret 引用起步，KMS 可插拔）；按 Secret 基线完成 `key_ref`/`kid`/公钥/版本、签名/验签/轮换/吊销/恢复与访问审计；S3 未通过 R1/R2 生产 No-Go | P0 | 已拍板，未实施/未验收 |

> 门禁规则：P0 未过不得进入生产；P1 未过不得对外承诺对应能力。门禁证据必须可复核（日志、报告、测试记录），不得用“设计已写”代替。**P-06 已拍板 A，R1/R2 可按 Secret 基线开发与预生产验证；S3 Secret 安全控制（最小 RBAC/只读卷/专用 SA/访问审计/轮换/吊销/恢复/break-glass）未通过前，R1/R2 生产门禁保持 No-Go，不得以临时密钥签生产数据。**

---

## 19. 实施准入结论

### 19.1 结论

**设计评审：有条件通过；开发：R3 可有条件启动，R1/R2 可按 P-06 A 的 Secret 基线实施并做预生产验证；试点：不允许直接开始；生产：不通过（S3 Secret 安全控制未验收及其他 P0 未闭环）；对外承诺：不通过。**

### 19.2 条件

1. P-01～P-06 共 6 个 owner 决策包已于 2026-11-30 全部拍板，按各自结论执行；**P-06 采用 A（部署方 Secret 引用起步，KMS 可插拔），总 owner 包 6，已拍板 6，待拍板 0**。S3 Secret 安全控制验收前 R1/R2 生产门禁 No-Go；按各自结论回写、验收与实测仍须完成。
2. C-01～C-11 的收敛结论写入评审纪要；任何偏离必须回到决策表登记，不得口头变更。
3. S1 的真实 NATS PoC 必须先于 C7 多副本/registry/租约承诺；未过 PoC 不得宣称“事件持久化已完成”。
4. R9 的非 root/ARM64/备份恢复必须作为生产硬门禁：非 root 无例外；整体 RTO 4h/RPO 1h 须实测；未达标不得上线，不允许负责人签字例外。
5. 所有“已实现”表述必须能指向代码/测试/部署证据；否则写“部分实现/未实现/待 PoC”。
6. P-06 已拍板 A：R1/R2 按 Secret 基线实施，`SigningKeyProvider`/`KeyRef` 接口、`key_ref`/`kid`/公钥/版本、签名 sidecar/服务或受限只读挂载、最小 RBAC 与访问审计须落地；**S3 Secret 安全控制验收通过前 R1/R2 生产门禁 No-Go**，不得以临时密钥签生产数据；KMS 迁移保留 `kid`/版本、双签过渡与回滚。其他 P0 门禁继续按既有规则关闭。

### 19.3 不允许的推进方式

- 不允许以“先上线再补审计/审批/非 root”推进。
- 不允许以“MCP 已支持”对外承诺。
- 不允许以“设计已覆盖”替代 PoC/演练。
- 不允许把 R7 usage 事实与 R8 账本合并成一套双写。
- 不允许把九份规格的 D-22+ 当作全局编号直接引用。

---

## 20. 风险、未覆盖项与回退

### 20.1 主要风险

| # | 风险 | 概率/影响 | 缓解 | 回退 |
| --- | --- | --- | --- | --- |
| R-01 | 真实 NATS 与 mock 行为不一致 | 中/高 | 先做单写者/重放/故障注入 PoC | 保留内存 store 仅测试；生产不上 |
| R-02 | 麒麟 ARM64 镜像/原生依赖缺失 | 高/高 | 离线包冻结前全量扫描；multi-arch CI | 回退 x86 PoC；生产延期 |
| R-03 | 非 root 导致引擎/调度器不可运行 | 中/高 | P-04 已拍板：非 root 无例外；真机 PSA/Kyverno，无法运行则修镜像/配置或不上线 | 不上生产；不用 root 兜底；不设签字例外 |
| R-04 | 组织成员源不清导致授权错 | 高/高 | P-01 已拍板：PG 为真相、目录单向、旧会话 legacy admin-only、保留回退 | 关闭多成员；owner-only |
| R-05 | 审批在线化改变运营流程 | 中/中 | 线下导入过渡；双人演练 | 保留线下导入，不建第二状态机 |
| R-06 | 外部模型端点性能/兼容/可用性不足 | 中/高 | 配置化超时/重试/熔断/降级；端点由部署方保障；联调与压测；显式配置切换 | 回退到明确错误；不直连公网 Ark；不自动切换端点 |
| R-07 | 四库双注入导致 token 翻倍 | 中/中 | ContextAssembler 唯一 owner；互斥开关 | 关闭插件注入 |
| R-08 | 审计 v2 迁移锁表/丢事件 | 中/高 | additive 迁移；双写/回填；维护窗口 | 保留 v1 查询；不删旧列 |
| R-09 | 插件供应链摘要/SBOM 不齐 | 高/中 | 离线包准入；legacy_unverified 限期补证 | 禁用市场；只保留 builtin |
| R-10 | 成本账本与供应商账单不一致 | 中/中 | usage_source 标记；月度对账 adjustment | showback 只做参考；不扣费 |
| R-11 | Secret 阶段签名密钥保护强度低于 HSM：私钥泄露/签名服务被攻破/横向移动可伪造 assertion 或审计锚点 | 高/高 | 平台只存 `key_ref`/`kid`/公钥/版本；私钥仅签名服务可见；最小 RBAC、只读卷、专用 SA、访问审计、轮换/吊销、break-glass；S3 验收 | 吊销 `kid` 并轮换；回滚上一密钥版本；不以业务 Pod 直读 Secret 兜底 |
| R-12 | KMS 迁移破坏 `kid`/版本兼容，导致验签失败或旧数据不可验 | 中/高 | 保留 `kid` 与密钥版本；双签/验签过渡；轮换窗口；吊销旧 `kid` 前确认无流量；回滚策略；不一次性更换全部密钥 | 恢复旧 `kid` 验签；暂停迁移；保留双签直到收敛 |

### 20.2 未覆盖项

| # | 未覆盖 | 影响 | 建议 |
| --- | --- | --- | --- |
| U-01 | 真实 NATS/VM/ARM64/麒麟 E2E | 不能宣称生产可用 | S1/S3 必做 |
| U-02 | 性能/容量压测 | 不能承诺 SLO/容量 | ARM64 压测 |
| U-03 | 备份恢复演练/RTO/RPO | 不能承诺可用性 | S3 必做 |
| U-04 | 等保/合规审计 | 不能对外承诺合规 | 合规评审 |
| U-05 | 外部 IdP/SSO 实接 | 组织成员源仍手工 | P-01 后补 |
| U-06 | 计费/chargeback | 只做 showback | 后置 |
| U-07 | A2A/多 Agent 编排 | 不承诺 | 后置 |
| U-08 | 桌面三形态 E2E | 形态契约未验证 | 后置 |
| U-09 | 第三方 MCP server 供应链 | 只内部受控 | 后置 |
| U-10 | 数据分类分级/DLP | 脱敏清单有限 | 合规补 |
| U-11 | 插件市场运营流程 | 市场未闭环 | S4 |
| U-12 | HA/多副本 | 单点接受 | 后置评估 |
| U-13 | 外部模型端点联调/SLA/usage 完整性 | 端点不可用则 R7 不可用；不能以公网回落 | S2 前完成联调与责任边界 |
| U-14 | P-06 Secret 基线实现与 KMS 迁移能力 | Secret 控制未实现/S3 未验收前，R1/R2 不能合法生产签名；KMS/HSM 具体产品与接入方式未评估 | 按 A 完成 Secret 基线（`key_ref`/`kid`/公钥/版本、签名服务、RBAC/只读/审计、轮换/吊销/恢复），S3 验收；KMS 按需评估，不改调用方接口 |

### 20.3 回退原则

1. 新能力默认开关关闭；灰度按 org/百分比；失败回退旧路径。
2. DB 迁移 additive；不删旧列；回滚保留旧读写开关。
3. 事件 schema 向后兼容；未知事件跳过并记录，不阻断整条流。
4. 模型端点配置/工具/插件/策略/Agent 均版本化；回退到上一稳定版本。
5. 部署回退保留旧 digest/备份；禁止双写；回退前先停写。

---

## 21. 附录

### 21.1 术语

| 术语 | 含义 |
| --- | --- |
| AaaS | Agent as a Service：模型 + Harness + 工具 + 状态 + 策略 + 评估 + 运维 |
| canonical event | 平台统一信封的会话事件，NATS 为唯一历史 |
| C7 | 只读 AG-UI 投影服务 |
| C1 | 会话注册/编排组件 |
| PDP/PEP | 策略决策点/策略执行点 |
| OBO | On-Behalf-Of，代表用户访问下游 |
| ContextAssembler | 平台唯一上下文装配器 |
| MemoryPort | 记忆插件降级后的端口适配层 |
| 外部模型端点 | 由部署方提供的模型推理 API；平台只按部署配置调用，不建网关、不托管密钥 |
| RTO/RPO | 恢复时间目标/恢复点目标 |
| SBOM | 软件物料清单 |
| showback | 成本展示，不扣费 |

### 21.2 引用文件

| 文件 | 用途 |
| --- | --- |
| `04-AaaS前沿对齐的重新设计方案.md` | D-01–D-21；04 R1–R9 |
| `09-01-R1身份组织Agent身份与OBO详细设计.md` | R1 领域 |
| `09-02-R2策略治理审批审计错误码详细设计.md` | R2 领域 |
| `09-03-R3会话事件NATSC7持久执行详细设计.md` | R3 领域 |
| `09-04-R4四库记忆上下文质量详细设计.md` | R4 领域 |
| `09-05-R5工具MCP审批交付物详细设计.md` | R5 领域 |
| `09-06-R6插件工作台发布供应链详细设计.md` | R6 领域 |
| `09-07-R7模型网关配额Usage降级详细设计.md` | R7 领域（文件名为历史名；正文已按 P-05 修订为外部模型端点接入与调用策略） |
| `09-08-R8可观测评估成本FinOps详细设计.md` | R8 领域 |
| `09-09-R9部署ARM64麒麟离线备份HA迁移回滚详细设计.md` | R9 领域 |
| `07-alpha3事件接缝PoC报告.md` | 事件接缝 PoC 证据 |
| `09-决策追踪表.md` | 决策编号/状态/owner |
| `09-设计代码差距矩阵.md` | 设计—代码差距/验收证据 |

### 21.3 证据声明

本文件未执行代码、测试、部署、性能验证或合规审计。所有“当前实现”均来自仓库代码/部署清单/已有报告的静态核对；所有“目标态”均为设计契约，不代表已实现。涉及真实 NATS、VM、ARM64、麒麟、非 root、备份恢复、RTO/RPO、SLO 的结论，一律以 PoC/演练报告为准。
