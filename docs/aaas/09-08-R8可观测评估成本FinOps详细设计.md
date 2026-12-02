# R8 可观测、评估、成本与 FinOps 详细设计

> 文档编号：09-08
> 所属评审：AaaS 大评审 · 全量目标态详细设计
> 版本：v0.4（P-01～P-06 口径回写；P-06 拍板 A：Secret 引用起步、KMS 可插拔；评审稿）
> 日期：2026-11-30
> 作者：DSH Agent专家团 · 测试/验收架构师（代码审查员）
> 适用基线：DSH `0.2.3-alpha.3`；Node `24.22.3`；Debian 13 x86 PoC；Kylin V10 ARM64 生产目标
> 上游依据：`04-AaaS前沿对齐的重新设计方案.md`（R6/R8、§4.5/§4.9/§4.10/§4.11/§4.12、D-17/D-21）；`01-项目设计大评审报告.md` §4.9；`02-AaaS前沿差距与设计研改清单.md` A-21/A-22/A-23/A-24/A-26/A-27/A-29；`06-最小可用规范事件骨干与AG-UI投影重建设计.md`；`DSH Agent-设计基线-v1.md`。
> P-01～P-05 口径（均已拍板，2026-11-30）：模型侧不由本项目自建/管理；R7 只通过部署配置消费外部模型端点。本文的 usage/cost 设计只消费 R7 提交的 usage 事实，不假设存在平台侧模型代理、模型注册表或模型密钥托管。P-04 对 R8 的约束：非 root 无例外；接受单点但备份恢复/故障切换演练为上线前置；整体 RTO 4h/RPO 1h（审计/usage 5m、NATS 1h、Mongo 24h）；R8 的审计/usage 复用 R9 的独立备份介质，不自建第二套。
> **P-06（平台签名密钥托管）已由用户拍板为 A（2026-11-30）：部署方 Secret 引用起步，KMS 可插拔。** R8 的审计每日摘要/HMAC 等签名统一通过 `SigningKeyProvider`/`KeyRef` 产生；平台只存 `key_ref`/`kid`/公钥/版本，私钥由 Secret 提供、经专用签名服务或受限只读挂载使用，不落库、不进日志。Secret 阶段安全控制（最小 RBAC/只读/专用 SA/访问审计/轮换/吊销/恢复）须通过 S3 验收；**S3 未通过前 R1/R2 生产 No-Go（不再以拍板状态为由）**。R8 的 `D-24` 别名是 SLO（规范 D-69），不是 P-06 的凭据密钥决策。

---

## 0. 文档信息、版本基线、状态定义与证据来源

### 0.1 文档目的

本文把 R6（可观测与评估）和 R8（配额、成本与服务产品化）收敛成一套可实现的详细设计，覆盖三条链：

1. **执行链**：一次请求从门户到引擎、模型、工具、沙箱，能被 trace/span 串起来。
2. **证据链**：安全审计、评估结果、成本流水都能被追溯、导出、复核，不依赖某个 Pod 的内存。
3. **成本链**：每次模型/工具/沙箱/人工升级的用量，能归因到 org/user/agent/task，能按价格表版本计价、对账、冲正、showback。

### 0.2 版本与范围基线

| 项 | 基线 | 说明 |
| --- | --- | --- |
| 产品版本 | DSH `0.2.3-alpha.3` | 目标态；当前 ARM64 交付镜像仍为 `0.2.3-alpha.2`，见 R9 |
| Node | `24.22.3` | 目标运行时；镜像内历史注释仍有 `24.22.1`，以发布清单锁定为准 |
| PoC 环境 | Debian 13 x86_64 | 只用于功能与失败注入，不外推生产性能 |
| 生产目标 | Kylin V10 ARM64 / k3s `v1.30.14+k3s1` / cgroup v1 | 部署细节见 R9 |
| 事件骨干 | canonical envelope `schemaVersion=1.0`；`DSH_SESSIONS` | R3 的真相源，不在本文重复设计 |
| 审计 | PostgreSQL `audit_events` | 现有实现；本文做增量契约 |
| 评估/成本 | 本文新增 | 当前无实现，见 §3 |

### 0.3 状态标签

| 标签 | 含义 |
| --- | --- |
| `已实现` | 当前工作区代码/清单可验证存在，且有测试或运行证据 |
| `部分实现` | 有骨架或局部能力，但未满足本文契约 |
| `未实现` | 当前无代码/清单/配置 |
| `待 PoC` | 设计已给出，但必须在目标环境实测后才能判定 |

### 0.4 证据等级

| 标记 | 含义 |
| --- | --- |
| `[事实]` | 来自当前工作区文件、清单、测试或已记录实测；给出路径/行号 |
| `[推断]` | 由事实和设计约束推导，尚未运行验证 |
| `[未验证]` | 需要目标环境或真实依赖验证；不得写成已通过 |

### 0.5 证据来源

- `packages/platform-core/src/audit/migrations/schema.ts:9-23`：`audit_events` 现有列。
- `packages/platform-core/src/audit/audit.service.ts:48-52,129-169`：审计降级与非阻断语义。
- `packages/platform-core/src/audit/audit.interceptor.ts:26,35-52`：HTTP 审计 actor/payload 来源。
- `packages/platform-core/src/audit/audit.controller.ts:34-84`：审计写入/查询接口。
- `packages/engine-bridge/src/runner.ts:867-881,1210-1225`：`step.finished` 携带 `raw.usage`；`traceId=runId`。
- `packages/shared/src/events/types.ts:15-37,100-122`：canonical 类型与 `traceId` 必填。
- `packages/platform-core/src/c7/normalize.ts:207-210,431`：C7 对 `usage.recorded` 清空/不投影。
- `packages/platform-core/src/main.ts:14,29`；`packages/platform-core/src/health/health.controller.ts:28`：仅有 `/healthz`。
- `packages/portal/librechat/packages/api/src/app/metrics.ts:433`：门户 fork 保留 `/metrics` 能力，但部署层未接采集。
- `deploy/` 下无 OTel/Prometheus/Loki/Tempo/Alertmanager、无 eval、无 usage/price 表迁移。
- `packages/*/package.json` 未发现 `@opentelemetry/*` 运行时依赖。

---

## 1. 问题与后果

### 1.1 当前真正的问题

**问题一：出了事无法按一次请求还原现场。**

- canonical envelope 有 `traceId` 字段，但 `engine-bridge` 把 `traceId` 直接赋值为 `runId`（`runner.ts:1221`）。这不是分布式 trace ID，也没有 span/parent-span，无法把“门户请求 → 平台鉴权 → 调度分配 → 引擎绑定 → 模型调用 → 工具调用 → 沙箱 → 审计”串成一棵树。
- 审计表没有 `trace_id/span_id/org_id/policy_version/decision` 列（`schema.ts:9-23`）。即使事件里有 traceId，审计查询也无法按 trace 下钻。
- C7 投影明确不保留 `trace/org/principal/usage/cost`（`c7/state.ts:67`；`c7/wire.test.ts:59`）。这是 UI 安全边界，正确；但它意味着**不能把 C7 投影当可观测真相源**。
- 平台只有 `/healthz`（`main.ts:14`），没有指标端点；门户虽有 `/metrics` 代码，但部署层没有采集。

**问题二：安全审计可能被静默丢弃，和设计契约冲突。**

- `audit.service.ts:50-52` 的类注释写的是“写入失败只记日志、不抛异常（审计降级不阻断主流程）”；`:157-169` 在 PG 失败时写入有界内存缓冲，若 `memory.enabled=false`，事件只打印 WARN 后丢失。
- `04` §4.5/§4.0 要求“安全事件必记；写失败阻断；非安全遥测可缓冲但不得静默丢”。当前实现把“安全审计”和“业务审计”混在同一条降级路径里，**安全事件也会被降级/丢弃**。
- `audit.interceptor.ts:26` 的 actor 来自 `x-user-id` 或 `body.user`，fallback 为 `anonymous`；而 facade 已改为服务端派生 principal（`facade.controller.ts:90,135`）。两条路径不一致，存在伪造 actor、重复记账、审计主体不可信的风险。
- `/admin/audit/events` 没有 org 过滤（`audit.controller.ts:59-84`），多 org 后无法证明“A 不能看 B 的审计”。

**问题三：没有评估闭环，模型/提示词/工具/策略变更没有回归门禁。**

- 当前无黄金集、边界集、对抗集，无 runner、无 baseline、无 gate。`04` R6 要求的 30+20+15 条、硬检查优先、LLM 评审辅助、五类变更必跑、先告警后阻断，全部未实现。
- 没有评估就无法回答“这次模型/提示词变更是否让工具调用、权限拒绝、文件产出变差”，也无法给服务目录/SLA 提供可验证证据。

**问题四：成本不可解释，配额只到并发/文件大小/会话数。**

- `usage.recorded` 只是 canonical 类型（`types.ts:33`），bridge 只把 `raw.usage` 塞进 `step.finished` 的 payload（`runner.ts:867-881`），C7 又清空/不投影 usage（`normalize.ts:207-210,431`）。**没有一条链路把 usage 落到可查询的账本**。
- 没有 `usage_ledger/price_book/budget/showback`，没有 org/user/agent/task 归因，没有工具/沙箱/人工升级计量，没有价格版本、对账、冲正。
- 结果是：月度无法按 org/agent 汇总；模型账单和平台账对不上；硬预算无法拒绝；服务账号没有配额；服务目录/SLA 没有测量方式。

### 1.2 后果

| 场景 | 后果 | 严重度 |
| --- | --- | --- |
| 安全事件后审计 PG 抖动 | 关键审计事件丢失或只留在内存，Pod 重启即失；无法定责 | P0 |
| 跨 org 审计查询 | 管理员可看其他 org 的审计/导出，违反租户边界 | P0 |
| 模型/提示词变更无评估 | 工具误调用、权限绕过、输出质量回退直接进生产 | P1 |
| 模型账单与平台账不一致 | 无法解释成本、无法分摊、无法做预算 | P1 |
| 任务成本不可算 | 无法回答“这个任务花了多少”，服务产品化/SLA 无依据 | P1 |
| 无 trace/span | 故障定位靠日志拼凑，MTTR 不可控 | P1 |
| 无 SLO/告警/值守 | 故障靠用户报障；审计/成本异常无人发现 | P1 |

### 1.3 不解决会阻塞什么

- 阻塞生产验收中的“审计可追溯、评估门禁、成本可解释、SLO 可测量”。
- 阻塞服务目录/SLA 对外承诺；没有已验证指标，不允许写 SLA。
- 阻塞 R9 的“安全审计不可静默丢”验收；R9 的部署安全再强，审计语义不对仍然不达标。

---

## 2. 目标、非目标、范围与硬约束

### 2.1 目标

| 编号 | 目标 | 可验收结果 |
| --- | --- | --- |
| G1 | 统一关联 | trace/span/metric/log/audit 共享 `trace_id` 与 `request_id`；审计可按 trace 下钻 |
| G2 | 审计不静默丢 | 安全审计同步、fail-closed；非安全审计有界缓冲、丢弃计数、告警 |
| G3 | 评估闭环 | 65 条版本化评估集；硬检查确定性；baseline；五类变更 gate |
| G4 | 成本四元组 | 每个任务可算未缓存输入/输出/缓存读/缓存写 token，以及工具/沙箱/人工升级 |
| G5 | 归因与预算 | org/user/agent/task 归因完整；软限告警、硬限拒绝并审计；服务账号配额 |
| G6 | 价格与对账 | 价格表版本不可变；provider usage 对账；调整/冲正不覆盖原记录 |
| G7 | showback 与服务目录 | 月度 org/agent 报表；每成功任务成本、重试损耗、上下文增长、人工升级；目录/SLA 只写已验证指标 |
| G8 | SLO 与值守 | SLO/错误预算/告警/on-call/runbook 可执行；告警通道有 dead-man 检查 |

### 2.2 非目标

- 不做全量 APM/分布式追踪平台替换；不自研时序数据库/日志库。
- 不做 chargeback（真实扣费/开票）；本期只做 showback（成本展示与分摊）。
- 不做模型质量“通用排行榜”；评估只针对 DSH 固定任务集与变更门禁。
- 不默认采集 prompt/模型输出/工具结果正文；采集默认关闭。
- 不把 eval/usage 写入 canonical `DSH_SESSIONS` 流；不新增 canonical 事件类型来承载成本/评估。
- 不用 NATS 承载审计持久化（沿用基线：审计走 PostgreSQL）。
- 不做跨 org 的审计/成本聚合给普通管理员；只有明确授权的平台超级管理员可跨 org。
- 不做实时计费/秒级扣费；成本允许分钟级延迟，月结以对账为准。

### 2.3 范围

**纳入：**

- 审计事件 v2（增量列、同步/异步语义、查询/导出、脱敏、保留）。
- OTel trace/span、指标、结构化日志、告警、SLO、runbook。
- 评估集/用例/运行/结果/baseline/gate。
- usage ledger、price book、budget、showback、service catalog。
- 迁移、兼容、灰度、回滚、验收测试。

**不纳入：**

- R1 身份断言/组织服务的实现（本文只消费其 `org_id/principal`）。
- R3 canonical 事件骨干本身（本文只消费 `traceId/sessionId/runId`）。
- R7 外部模型端点接入/调用策略实现（本文只消费其提交的 usage 与模型元数据）。
- R9 的部署/备份/NetworkPolicy 实现（本文只给依赖与验收接口）。

### 2.4 硬约束

| 编号 | 约束 | 说明 |
| --- | --- | --- |
| C1 | 安全审计不可静默丢 | 安全事件同步写；失败拒绝请求或进入明确的事故态；禁止只打日志 |
| C2 | 缺失不伪造 | trace/span/org 缺失时留空并标记，不生成假 ID、不推断 org |
| C3 | 内容默认不采集 | prompt/输出/工具结果默认不进 trace/metric/log；eval 采集默认关闭 |
| C4 | 内部 schema 优先 | span/audit/eval/usage 先定内部稳定字段；OTel 只是版本化映射 |
| C5 | 硬检查优先 | eval 通过与否由确定性 hard checks 决定；LLM judge 只辅助 |
| C6 | 无 baseline 不通过 | 没有已批准 baseline 的 eval run 不得作为 gate 通过依据 |
| C7 | 账本金额不可变 | `usage_ledger` 的 token/成本/价格快照不 UPDATE；状态可推进；修正用 `adjustment_of` 新记录 |
| C8 | 价格版本不可变 | 已激活 price book 不可改；新价格新版本；按 `occurred_at` 选版本 |
| C9 | 归因完整 | 计费记录必须有 org/user/agent + task（无 task 用 run_id 并标 incomplete）；缺失即 `USAGE_ATTRIBUTION_MISSING` |
| C10 | 金额整数 | 金额用最小货币单位整数（micros），禁止浮点累计 |
| C11 | 不污染 canonical | eval/usage 不进 `DSH_SESSIONS`；如启用 `usage.recorded` 只做通知，真相在 ledger |
| C12 | 可回滚 | 所有新能力有 feature flag；回滚不删除审计/账本/评估证据 |

---

## 3. 当前实现与差距

### 3.1 能力盘点

| 能力 | 当前证据 | 状态 | 差距 |
| --- | --- | --- | --- |
| 审计表 | `schema.ts:9-23`：id/ts/actor/scope/action/resource/request/session/status/latency/payload | `部分实现` | 无 trace/span/org/policy/decision/security_critical/retention_class；无 append-only 角色约束 |
| 审计写入语义 | `audit.service.ts:50-52,157-169`：失败降级、可丢弃 | `部分实现` | 与 C1 冲突；无 security-critical 同步路径 |
| 审计 actor | `audit.interceptor.ts:26`：`x-user-id`/`body.user`/anonymous | `部分实现` | 可伪造；未统一到 R1 服务端 principal |
| 审计 payload | `audit.interceptor.ts:35-38`：仅 model/messageCount；service 有 key 脱敏 | `部分实现` | 无字段白名单/大小上限；ingest 接受任意 payload |
| 审计查询 | `audit.controller.ts:59-84`：时间/actor/action/session/resource + 分页 | `部分实现` | 无 org/trace/decision 过滤；无游标；无导出 |
| 审计保留 | `cronjob-audit-prune.yaml`；`config.loader.ts:504` 默认 0 | `部分实现` | 默认不清理；无归档/法务保留 |
| 指标 | 平台仅 `/healthz`；门户有 `/metrics` 代码但未接采集 | `未实现` | 无统一 `/metrics`、无 Prometheus、无 SLO |
| Trace/span | 无 OTel SDK；`traceId=runId` | `未实现` | 无 span 树、无 W3C 传播、无采样 |
| 日志 | Nest/console 日志；无统一 JSON schema | `部分实现` | 无 trace 关联、无保留/脱敏策略 |
| 评估 | 无 eval 代码/表/runner | `未实现` | 65 条集、baseline、gate 全缺 |
| usage | `usage.recorded` 类型存在；bridge 把 `raw.usage` 放 step payload；C7 清空 | `部分实现` | 无账本、无归因、无计价、无对账 |
| 预算 | 仅并发/文件/全局会话配额 | `部分实现` | 无 token/成本预算、无硬限拒绝 |
| showback/服务目录/SLO | 无 | `未实现` | 全缺 |

### 3.2 关键代码事实

1. **`traceId=runId` 不是 trace**：`runner.ts:1221` 把 envelope 的 `traceId` 赋为 `runId`；`CanonicalEventInput.traceId` 是必填（`types.ts:112`），但语义被复用。不能把它当 OTel trace_id。
2. **usage 没有独立事件**：`runner.ts:867-881` 只在 `status=step_end` 时把 `raw.usage` 放入 `step.finished` payload；没有 `usage.recorded` 发射。`normalize.ts:209` 对 `usage.recorded` 直接返回 payload，但 `normalize.ts:431` 又标记 `usage-event-not-projected`；C7 不投影 usage。
3. **审计与业务同库但不同语义**：审计 PG 与四库 PG 是同一实例的不同 database（`deploy/deps/postgres.yaml:28-29` 创建 `dsh_fourlib`/`dsh_audit`）。R8 新增 `dsh_eval`/`dsh_finops` 时应同实例分库，避免新组件。
4. **门户指标不是平台指标**：`packages/portal/librechat/.../metrics.ts:433` 是 LibreChat 自带能力；不能据此认为 DSH 平台已有指标。

### 3.3 差距结论

- **P0**：审计安全事件可丢；审计 actor 可伪造；审计无 org/trace；usage 无账本。
- **P1**：无 trace/metrics/log 统一；无 eval；无预算/对账/showback；无 SLO/告警。
- **P2**：保留期默认 0、无归档；门户指标未接；无成本容量模型。

---

## 4. 组件职责、数据归属与单一真相源

### 4.1 逻辑组件与物理落点

| 逻辑组件 | 物理落点（v1） | 职责 | 不负责 |
| --- | --- | --- | --- |
| Audit Service | platform-core 现有模块 + `dsh_audit` PG | 审计写入/查询/脱敏/保留/完整性摘要 | 不做业务鉴权；不承载 trace 存储 |
| OTel SDK/Mapper | platform-core、scheduler、engine-bridge、portal | 生成 span/metric/log，注入 trace context | 不决定采样策略（Collector 决定） |
| OTel Collector | `dsh-observability` DaemonSet + Gateway Deployment | 接收 OTLP、批处理、尾采样、导出 | 不持久化业务真相 |
| Metrics Store | Prometheus（`dsh-observability`） | 指标存储/查询/告警规则 | 不做账本 |
| Log Store | Loki（`dsh-observability`） | 结构化日志存储/查询 | 不存审计真相 |
| Trace Store | Tempo（`dsh-observability`） | span 存储/查询 | 不存审计真相 |
| Alertmanager | `dsh-observability` | 去重/抑制/路由/升级 | 不生成业务事件 |
| Eval Runner | Kubernetes Job（同平台镜像，CLI） | 拉取用例、执行 agent、硬检查、写结果 | 不改 baseline；不直接放行变更 |
| Eval Service | platform-core 模块 + `dsh_eval` PG | 用例/运行/结果/baseline/gate API | 不做模型推理 |
| Metering Writer | platform-core worker + `DSH_USAGE` 队列 + `dsh_finops` PG | 消费 usage、幂等写账本 | 不做预算决策 |
| Budget Service | platform-core 模块 + `dsh_finops` PG | 预算配置、预留、结算、拒绝 | 不改价格表 |
| Price Book | `dsh_finops` PG + 管理 API | 价格版本、审批、生效 | 不做扣费 |
| Showback | 定时 Job + `dsh_finops` 物化视图 | 日/月汇总、成功任务成本 | 不做对外开票 |
| Service Catalog | 配置 + `dsh_finops` 表 + 只读 API | 能力/限制/负责人/SLA 引用 | 不承诺未验证指标 |
| SLO Engine | Prometheus rules + Grafana/Alertmanager | SLI/SLO/错误预算/告警 | 不做业务补偿 |

> 设计取舍：v1 不新增常驻微服务。Eval Runner 用 Job；Metering/Budget/Showback 作为 platform-core 内模块和定时任务。这样避免在单点已经很多的部署里再加单点；后续量级上来再拆。

### 4.2 数据归属与单一真相源

| 数据 | 真相源 | 可重建性 | 备份要求 | 备注 |
| --- | --- | --- | --- | --- |
| 安全/业务审计 | PG `dsh_audit.audit_events` | 不可重建 | 必须，RPO 见 R9 | append-only；NATS 不承载 |
| canonical 会话事件 | NATS `DSH_SESSIONS` | 不可重建（除备份） | 必须 | R3 真相源；R8 只读 traceId |
| 评估用例 | Gitea `dsh-eval` 仓库 + commit | 可从 Git 重建 | 必须 | `dataset_hash` 锁定 commit |
| 评估运行/结果 | PG `dsh_eval.eval_run/eval_result` | 不可重建（证据） | 必须 | 结果不可变 |
| 评估 baseline | PG `dsh_eval.eval_baseline` | 可从 run 重建但需审批 | 必须 | 只有 active 可作 gate 依据 |
| usage 流水 | PG `dsh_finops.usage_ledger` | 不可重建 | 必须 | 只追加；NATS `DSH_USAGE` 只是队列 |
| 价格表 | PG `dsh_finops.price_book` | 不可重建（审计对象） | 必须 | 版本不可变 |
| 预算 | PG `dsh_finops.budget` | 可重建配置，但消费额不可 | 必须 | 预留/结算要事务 |
| showback | 物化视图/汇总表 | 可从 ledger 重建 | 可选 | 投影，不是真相 |
| 指标 | Prometheus TSDB | 可丢弃 | 可选 | 不是业务真相 |
| 日志 | Loki | 可丢弃 | 可选 | 不是审计真相 |
| trace | Tempo | 可丢弃 | 可选 | 审计保留 trace_id 即可下钻；trace 过期不影响审计 |
| SLO | Prometheus 计算 | 可重建 | 可选 | 只从已验证指标计算 |
| 服务目录 | 配置 + PG 表 | 可重建 | 可选 | SLA 引用 SLO |

### 4.3 单一真相源规则

1. **审计只认 `audit_events`**。日志、trace、NATS 都不能替代审计；审计查询不得从 Loki/Tempo 拼。
2. **usage 只认 `usage_ledger`**。`DSH_USAGE` 队列、`usage.recorded` 通知、showback 视图都不是真相。
3. **eval 只认 `eval_run/eval_result` + `dataset_hash`**。报告 PDF/HTML 是投影；gate 必须查表。
4. **价格只认已激活的 `price_book` 版本**。配置里的默认价格只能用于草稿，不得直接计价。
5. **trace/metric/log 是遥测，不是域状态**。任何投影/告警不得反向创建审计/账本/评估记录。
6. **org 只认 R1 的服务端断言/会话 header**。不从请求体、URL、日志推断 org；缺失留空并标记。

---

## 5. 字段级契约

### 5.1 通用关联上下文 `TelemetryContext`

所有 span、日志、审计、usage、eval run 共享以下字段（不必全部出现在每条记录，但出现时语义一致）：

| 字段 | 类型 | 必填 | 语义 | 约束 |
| --- | --- | --- | --- | --- |
| `trace_id` | string(32 hex) | 条件 | W3C trace-id | 缺失留空，不伪造；安全审计允许空但必须标 `trace_missing=true` |
| `span_id` | string(16 hex) | 否 | 当前 span | 与 trace_id 同时出现 |
| `parent_span_id` | string(16 hex) | 否 | 父 span | 根 span 为空 |
| `request_id` | string(ULID/UUID) | 是 | 单次外部请求 | 门户/网关生成，向下传播 |
| `org_id` | string | 条件 | 组织 | 来自 R1 断言；缺失不推断 |
| `session_id` | string | 条件 | 会话 | 与 canonical 一致 |
| `task_id` | string | 条件 | 任务/定时任务 | 无则为空 |
| `run_id` | string | 条件 | 一次 agent run | 与 canonical 一致 |
| `agent_id` | string | 条件 | agent 定义 ID | 服务账号也必须有 |
| `principal_type` | enum | 是 | user/agent/service/system | 与 R1 一致 |
| `principal_id` | string | 是 | 主体 ID | 不携带 token/secret |
| `schema_version` | string | 是 | `1.0` | minor 只加字段 |

**不变量：**

- `trace_id` 必须是 W3C 兼容的 32 hex；不得再用 `runId` 冒充。
- 缺失时字段为空 + `trace_missing/org_missing` 标记；不得生成随机 trace 或从 session 猜 org。
- 任何字段不得包含 token、cookie、Authorization、密码、私钥、完整 prompt、完整工具结果。

### 5.2 审计事件 v2 `audit_events`

在现有表上**只加列，不删列**。现有 `actor` 保留兼容；新增结构化主体。

| 字段 | 类型 | 必填 | 语义 | 约束/索引 |
| --- | --- | --- | --- | --- |
| `event_id` | string(ULID) | 是 | 审计事件 ID | 唯一；幂等键 |
| `ts` | timestamptz | 是 | 事件发生时间 | UTC；分区键 |
| `recorded_at` | timestamptz | 是 | 落库时间 | 默认 now() |
| `actor_type` | enum | 是 | user/agent/service/system | 未知拒绝 |
| `actor_id` | string | 是 | 主体 ID | 不接受客户端自报；由 R1 上下文派生 |
| `actor` | text | 是 | 兼容旧字段 | 建议 `type:id`；旧数据保留 |
| `org_id` | string | 条件 | 组织 | 安全审计尽量必填；历史可空 |
| `scope` | enum | 是 | platform/assistant/user/project | 沿用现有 |
| `action` | string | 是 | 稳定动作名 | 建议 `resource.verb`，不拼 URL |
| `resource_type` | string | 是 | 资源类型 | 如 session/tool/policy/key |
| `resource_id` | string | 条件 | 资源 ID | 不存正文 |
| `decision` | enum | 条件 | allow/deny/error | 鉴权/审批类必填 |
| `status` | enum | 是 | success/failure/denied | 与 HTTP 状态解耦 |
| `latency_ms` | int | 否 | 耗时 | >=0 |
| `session_id` | string | 否 | 会话 | 索引 |
| `task_id` | string | 否 | 任务 | 索引 |
| `approval_id` | string | 否 | 审批 ID | 审批类必填 |
| `request_id` | string | 是 | 请求 ID | 索引 |
| `trace_id` | string(32 hex) | 否 | trace | 索引；缺失标 `trace_missing` |
| `span_id` | string(16 hex) | 否 | span | 与 trace 同时 |
| `parent_span_id` | string(16 hex) | 否 | 父 span | 可空 |
| `policy_version` | string | 条件 | 策略版本 | 鉴权/审批类必填 |
| `security_critical` | boolean | 是 | 是否安全关键 | 默认 false；安全事件必须 true |
| `payload` | jsonb | 否 | 脱敏载荷 | 白名单 + 大小上限 |
| `payload_redacted` | boolean | 是 | 是否发生脱敏 | 默认 true |
| `retention_class` | enum | 是 | standard/security/legal | 决定保留/删除 |
| `ingest_source` | string | 是 | platform/portal/engine/ops | 来源 |
| `schema_version` | string | 是 | `2.0` | 旧事件 `1.0` |
| `prev_hash` | string(64 hex) | 否 | 完整性链 | v1 可选，见 §8.6 |
| `event_hash` | string(64 hex) | 否 | 完整性链 | v1 可选 |

**索引：**

- `(ts)`、`(org_id, ts)`、`(trace_id)`、`(session_id, ts)`、`(actor_id, ts)`、`(action, ts)`、`(security_critical, ts)`。
- 分区：按月 `ts`；保留 `audit_events_default` 兜底。已有非分区表升级需维护窗口，沿用 `schema.ts:5-7` 的说明。

**不变量：**

- `security_critical=true` 的事件必须同步写入；失败不得返回成功（见 §8.1）。
- `event_id` 幂等；重复 ingest 返回 accepted 但不重复插入。
- `payload` 只允许白名单键；嵌套深度 <=4；单事件 payload <=16KiB；超限拒绝或截断并标 `payload_truncated=true`。
- 审计记录 append-only：应用角色只有 INSERT/SELECT；UPDATE/DELETE 只给保留期 Job 的独立角色。
- 脱敏在写入前完成；查询返回的 `payload` 已是脱敏后内容。

### 5.3 评估实体

#### `eval_set`

| 字段 | 类型 | 必填 | 语义 |
| --- | --- | --- | --- |
| `eval_set_id` | string | 是 | 稳定 ID，如 `dsh-core` |
| `name` | string | 是 | 展示名 |
| `version` | string | 是 | 语义版本 |
| `status` | enum | 是 | draft/active/retired |
| `owner` | string | 是 | 负责人/团队 |
| `dataset_ref` | string | 是 | `git+ssh://...@commit` 或 OCI artifact |
| `dataset_hash` | string(64 hex) | 是 | 规范化 JSONL 的 SHA256 |
| `case_count` | int | 是 | 65（30/20/15） |
| `sensitivity` | enum | 是 | internal/sensitive/restricted |
| `consent_required` | boolean | 是 | 是否含真实用户数据 |
| `created_at/activated_at` | timestamptz | 是 | 时间 |

#### `eval_case`（不可变）

| 字段 | 类型 | 必填 | 语义 |
| --- | --- | --- | --- |
| `case_id` | string | 是 | 稳定 ID |
| `eval_set_id/eval_set_version` | string | 是 | 归属 |
| `case_version` | int | 是 | 用例版本；修改即新版本 |
| `category` | enum | 是 | golden/boundary/adversarial |
| `input_ref` | string | 是 | 输入载荷引用（MinIO/artifact），不直接存正文 |
| `input_hash` | string(64 hex) | 是 | 输入哈希 |
| `expected` | jsonb | 是 | 硬检查期望 |
| `severity` | enum | 是 | blocker/major/minor |
| `tags` | string[] | 否 | 能力/风险标签 |
| `source` | enum | 是 | synthetic/deidentified/redteam |
| `immutable` | boolean | 是 | 固定 true |

#### `eval_run`

在 `04` §4.9 字段基础上补齐执行环境：

`eval_run_id, eval_set_id, eval_set_version, dataset_hash, case_id?（run 是集合级，case 结果在 result）, agent_id, agent_version, model_id, model_version, prompt_version, tool_versions, policy_version, runner_version, git_commit, environment, started_at, finished_at, status, hard_checks_summary, score?, trace_id, artifact_ref?, usage_id?, gate_id?`

- `status`：`queued/running/passed/failed/error/cancelled`。
- `score` 只作辅助；`passed/failed` 由 hard checks 决定。
- `environment`：`poc-x86|prod-arm64`；不同环境 baseline 不混用。

#### `eval_result`

`eval_run_id, case_id, case_version, status, hard_checks[], score?, judge_model_id?, judge_model_version?, judge_prompt_version?, trace_id?, artifact_ref?, error_code?, started_at, finished_at`

`hard_checks[]` 每项：`name, expected, actual, pass, severity, evidence_ref`。

**不变量：**

- 用例不可变；改用例 = 新 `case_version` + 新 `dataset_hash`。
- 重跑 = 新 `eval_run_id`；不得覆盖旧结果。
- hard check 必须确定性：同一输入/版本重复运行结果一致；不允许 LLM 参与 hard check 判定。
- LLM judge 只输出 `score/理由`，不得单独决定 `passed`；judge 失败不影响 hard checks 结论，但 run 标 `judge_error`。
- 失败样本保留 `artifact_ref/trace_id`，至少保留到 baseline 退役 + 90 天。
- 没有 active baseline 的 run 不得作为 gate `pass` 依据（`EVAL_BASELINE_MISSING`）。

#### `eval_baseline`

`baseline_id, eval_set_id, eval_set_version, agent_version, model_version, prompt_version, tool_versions, policy_version, run_id, status(candidate/active/retired), approved_by, approved_at, retired_at, notes`

- 同一 `eval_set + environment` 同时只有一个 active baseline。
- baseline 只能由双人审批激活（评估 owner + 发布 owner）。
- baseline 退役不删除历史 run。

#### `eval_gate`

`gate_id, change_type(model/prompt/tool_schema/policy/plugin), change_ref, requested_by, eval_run_ids[], required_sets[], decision(pass/warn/block/approved_emergency), reason, approvers[], expires_at, created_at`

- `decision` 由服务端根据 run 结果计算，不接受调用方自报。
- 紧急通道必须双人审批；`expires_at` 默认 24h；事后 72h 内补跑并归档。

### 5.4 成本账本

#### `usage_ledger`（金额只追加）

| 字段 | 类型 | 必填 | 语义 | 约束 |
| --- | --- | --- | --- | --- |
| `usage_id` | string(ULID) | 是 | 账本记录 ID | 唯一 |
| `model_call_id` | string | 条件 | 模型调用 ID | 模型 usage 必填；唯一 |
| `trace_id` | string | 条件 | trace | 与审计/日志关联 |
| `task_id` | string | 条件 | 任务 | 缺失用 `run_id` 归因并标 `attribution_status=incomplete` |
| `session_id` | string | 是 | 会话 | |
| `org_id` | string | 是 | 组织 | 缺失即拒绝 |
| `user_id` | string | 是 | 用户 | 服务账号用 `service:<id>` |
| `agent_id` | string | 是 | agent | |
| `model_id/model_version` | string | 条件 | 模型 | 模型 usage 必填 |
| `provider` | string | 条件 | 提供方 | 外部端点标识/协议；不猜测 |
| `input_tokens` | int | 条件 | 未缓存输入 | provider/estimated 必填；unknown 为空 |
| `cached_input_tokens` | int | 条件 | 缓存读 | provider/estimated 必填；unknown 为空 |
| `output_tokens` | int | 条件 | 输出 | provider/estimated 必填；unknown 为空 |
| `cache_write_tokens` | int | 条件 | 缓存写 | provider/estimated 必填；unknown 为空 |
| `tool_calls` | int | 是 | 工具调用次数 | >=0 |
| `tool_duration_ms` | int | 是 | 工具总耗时 | >=0 |
| `sandbox_duration_ms` | int | 是 | 沙箱总耗时 | >=0 |
| `human_escalations` | int | 是 | 人工升级次数 | >=0 |
| `usage_source` | enum | 是 | provider/estimated/unknown | 外部端点返回才可 provider；无 usage 标 estimated 或 unknown |
| `status` | enum | 是 | estimated/confirmed/unknown/reconciled/reversed | 不可删除；unknown 不得伪造为 confirmed |
| `price_book_version` | string | 条件 | 价格版本 | 仅 provider/estimated 且命中价格簿时必填 |
| `unit_price_snapshot` | jsonb | 条件 | 单价快照 | 已计价必填；不可变 |
| `cost_micros` | int | 条件 | 成本（micros） | 可为空；unknown 必须为空；已计价才填；可为负（冲正） |
| `currency` | string(3) | 条件 | ISO 4217 | 已计价时与价格表一致 |
| `billing_period` | string(7) | 是 | `YYYY-MM` | UTC |
| `occurred_at` | timestamptz | 是 | 用量发生 | 选价格版本 |
| `recorded_at` | timestamptz | 是 | 入账 | |
| `adjustment_of` | string | 否 | 原 usage_id | 冲正/调整必填 |
| `idempotency_key` | string | 是 | 幂等键 | 唯一 |
| `attribution_status` | enum | 是 | complete/incomplete | incomplete 进隔离并告警 |

**不变量：**

- `model_call_id` 唯一；同 ID 重复上报只推进状态（estimated→confirmed、unknown→estimated/confirmed），不得重复加钱。
- `usage_source=unknown` 时，token 四元组与 `cost_micros/currency/price_book_version/unit_price_snapshot` 必须为空；不得写 0 冒充“零用量/零成本”。
- `usage_source=estimated` 时，token 为本地估算；可估算成本但必须保留 estimated 状态，provider 数据到达后转 `confirmed/reconciled` 并生成 adjustment。
- `usage_source=provider` 才表示外部端点返回的 usage；`cost_micros` 只有在价格簿命中时才计算，否则留空并标 `PRICE_BOOK_UNKNOWN`。
- 已写入的 `cost_micros/unit_price_snapshot` 不 UPDATE；修正用负/正 `adjustment_of`。
- 价格版本按 `occurred_at` 落在 `[effective_from, effective_to)` 选择；找不到即 `PRICE_BOOK_UNKNOWN`，记录 `status=estimated/unknown` 并告警，不猜价格。
- `billing_period` 按 UTC；月结后迟到 usage 记入下一期并标 `late=true`，不重开已结期。
- 同一 `usage_id` 幂等；同 `idempotency_key` 不同请求 → 409 `IDEMPOTENCY_KEY_REUSED`。

#### `price_book`

| 字段 | 类型 | 必填 | 语义 |
| --- | --- | --- | --- |
| `price_book_version` | string | 是 | 如 `2026-11.1` |
| `currency` | string(3) | 是 | 单版本单币种；多币种多版本 |
| `effective_from/effective_to` | timestamptz | 是 | 半开区间 |
| `status` | enum | 是 | draft/active/retired |
| `entries` | jsonb | 是 | 模型/工具/沙箱/人工升级单价 |
| `approved_by` | string | 是 | 财务 + 产品双签 |
| `approved_at` | timestamptz | 是 | |
| `created_at` | timestamptz | 是 | |

`entries` 每项：`meter_kind(model/tool/sandbox/human), model_id?, model_version?, unit(input_token/output_token/cached_input_token/cache_write_token/tool_call/tool_second/sandbox_second/human_escalation), price_micros, cache_multiplier?`。

**不变量：**

- active 版本不可改；改价 = 新 draft → 审批 → active；旧版本 retired 但保留。
- 价格单位必须能覆盖四元组；缺项即该 meter 不可计价，run 标 `PRICE_INCOMPLETE`。
- 价格表变更写审计（`security_critical=false`，但 `retention_class=legal`）。

#### `budget` 与 `budget_reservation`

`budget`：`budget_id, scope_type(org/user/agent/service_account), scope_id, period(day/month), currency, soft_limit_micros, hard_limit_micros, enforcement(observe/warn/reject), consumed_micros, reserved_micros, version, updated_at`。

`budget_reservation`：`reservation_id, budget_id, usage_id?, model_call_id?, amount_micros, state(held/settled/released/expired), created_at, expires_at`。

**不变量：**

- **唯一所有权**：`usage_ledger`、`price_book`、`budget`/`budget_reservation` 只由 R8 写；R7 不写账本、不写预算、不写 `cost_amount`/`cost_micros`。R7 只通过内部 API 提交 usage，或按 §6.4 的预算 API 申请/结算预留。
- **R7 本地限额不是预算**：R7 的超时、并发、单请求/窗口 token 限制属于调用保护；组织级金额预算、价格、预留/结算、showback 只在 R8。
- `hard_limit_micros=0` 表示不限；否则 `consumed+reserved+amount <= hard_limit` 必须原子成立。
- 预算检查在模型调用前做预留；调用结束结算实际金额，释放差额；失败释放。
- **unknown/未计价不按 0 结算**：usage 为 `unknown` 或 `PRICE_BOOK_UNKNOWN` 时，不得把消费额当 0；预留保持 held 或按已批准上限暂估，标 `settlement=provisional` 并告警，待 provider 数据/价格确认后用 adjustment 收敛。
- 预留/结算以 `model_call_id` 幂等；R7 重试同一逻辑调用必须复用同一预留键，不得重复占用。
- 硬限拒绝必须写审计（`BUDGET_EXCEEDED`，`security_critical=false` 但 `decision=deny`）。
- 预算变更/临时提额必须审批 + 审计；提额有有效期。
- 服务账号同样有预算，不能绕过。

### 5.5 showback 与服务目录

#### `showback_daily/monthly`

`period, org_id, agent_id, successful_tasks, failed_tasks, retried_tasks, cost_micros, retry_cost_micros, context_growth_tokens, human_escalations, cost_per_success_micros, unknown_usage_count, computed_at`

- `successful_tasks` 与 eval 的“成功任务”口径一致：run 终态成功且产物/硬检查通过。
- `cost_per_success_micros = cost_micros / max(successful_tasks,1)`；分母为 0 时为空，不写 0 误导。
- `unknown_usage_count` 统计 `usage_source=unknown` 或 `PRICE_BOOK_UNKNOWN` 的调用数；这些调用不计入 `cost_micros`（不是按 0 计），必须在看板单列，避免“看起来零成本”。
- 汇总可重算；月结后只在下一期调整，不修改已结月。

#### `service_catalog`

`service_id, name, description, status(ga/beta/experimental/deprecated), owner, support_tier, limits(jsonb), entrypoints(jsonb), sla_ref?, version, updated_at`

- `limits` 必须引用可测量配额（并发、token、文件大小、任务时长）。
- `sla_ref` 只能指向已验证 SLO；没有测量方式不得写 SLA。

#### `slo`

`slo_id, service_id, indicator, target, window, query_ref, error_budget_policy, owner, status`

- `query_ref` 必须指向版本化 PromQL/记录规则；不得手填数字。
- 目标值是工程默认建议值（R8 别名 D-24 / 规范 D-69，不是 R1 的 D-24 凭据决策，也不是 P-06 的平台签名密钥托管）；未实测前只做 dashboard，不做对外承诺。

---

## 6. API 与事件 Schema

### 6.1 通用约定

- 所有内部 API 使用 `04` §4.0 的统一错误体：`code/http_status/message/trace_id/retryable/retry_after?/details`。
- 写接口支持 `Idempotency-Key`；同 key 同请求返回同结果，同 key 不同请求 409。
- 时间 RFC3339 UTC；金额整数 micros；ID 不透明。
- 内部服务鉴权：`X-Internal-Token`（服务级）+ NetworkPolicy；用户级身份由 R1 断言派生，不从 body/header 自报。
- 管理查询：`X-Admin-Token` 或 R1 管理会话；org 范围从服务端上下文取，不接受 query 参数越权。

### 6.2 审计 API（增量兼容）

#### `POST /internal/audit/events`

保留现有路径与 `X-Audit-Token`。请求体支持单条/数组/`{events:[]}`，新增字段见 §5.2。

请求示例（字段级）：

```json
{
  "schema_version": "2.0",
  "events": [
    {
      "event_id": "01J...",
      "ts": "2026-11-30T12:00:00.000Z",
      "actor_type": "user",
      "actor_id": "user-123",
      "org_id": "org-1",
      "scope": "user",
      "action": "session.create",
      "resource_type": "session",
      "resource_id": "sess-1",
      "decision": "allow",
      "status": "success",
      "request_id": "req-1",
      "session_id": "sess-1",
      "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736",
      "span_id": "00f067aa0ba902b7",
      "policy_version": "policy-2026-11.1",
      "security_critical": true,
      "payload": {"model": "dsh-default"},
      "payload_redacted": true,
      "retention_class": "security",
      "ingest_source": "platform"
    }
  ]
}
```

响应：`{accepted, duplicates, rejected:[{index, code, message}]}`。

- 批大小上限 100；单请求 body 上限 1MiB；超限 413。
- `security_critical=true` 的记录必须同步落库；任一失败返回 503 `AUDIT_UNAVAILABLE`，不返回 accepted。
- 旧字段（`actor/scope/action/...`）继续接受；缺 `schema_version` 视为 `1.0`，`security_critical=false`，`retention_class=standard`。

#### `GET /admin/audit/events`

新增 query：`org_id, trace_id, decision, security_critical, cursor, limit`。保留 `from/to/actor/action/session_id/resource_type/page/page_size` 兼容。

- 非超级管理员：服务端强制 `org_id=当前 org`；传其他 org 返回 403 `ORG_SCOPE_DENIED`。
- 超级管理员跨 org 查询必须显式 `org_id` + 审计这次查询本身（`action=audit.query`，`security_critical=true`）。
- 返回 `{items, next_cursor, has_more}`；游标基于 `(ts,event_id)`，不用 offset 做深分页。
- 导出：`GET /admin/audit/events/export?format=ndjson&...`；导出同样 org 过滤；生成审计事件；下载链接短时有效。

### 6.3 评估 API

#### `POST /internal/eval/runs`

请求：

```json
{
  "eval_set_id": "dsh-core",
  "eval_set_version": "1.0.0",
  "environment": "prod-arm64",
  "agent_version": "0.2.3-alpha.3",
  "model_id": "ext-model-v1",
  "model_version": "2026-11",
  "prompt_version": "p-2026-11.1",
  "tool_versions": {"read": "1.0.0", "bash": "1.0.0"},
  "policy_version": "policy-2026-11.1",
  "mode": "gate",
  "change_ref": "CHG-123",
  "idempotency_key": "eval-CHG-123-1"
}
```

响应：`{eval_run_id, status:"queued", trace_id}`。

- `mode`：`shadow|gate|manual`；`shadow` 只记录不阻断；`gate` 结果供 gate 使用。
- 调用方不能传 `dataset_hash` 覆盖；服务端从 eval_set 版本取。
- 同 idempotency_key 返回同 run；不同请求 409。

#### `GET /internal/eval/runs/{eval_run_id}`

返回 run + 汇总 + 失败用例列表 + `artifact_ref`；`include=results` 时返回逐用例结果（分页）。

#### `GET /internal/eval/runs?eval_set_id&status&from&to&cursor`

列表；org 范围由服务端上下文决定。

#### `POST /internal/eval/gates/evaluate`

请求：`{change_type, change_ref, eval_run_ids[], emergency?: {reason, approvers[]}}`。

响应：`{gate_id, decision, required_runs, missing_runs, failed_cases, expires_at}`。

- `decision` 由服务端计算：所有 required sets 有 active baseline、run 状态 passed、hard checks 全过；否则 `block`。
- `warn` 模式只记录；`block` 模式拒绝变更单。
- 紧急通道：`emergency.approvers` 必须两个不同主体；写审计；`decision=approved_emergency`；`expires_at` 24h。

#### `POST /internal/eval/baselines`

请求：`{eval_set_id, eval_set_version, run_id, notes}`；响应 baseline `candidate`。激活需 `POST /internal/eval/baselines/{id}/activate`，双人审批。

### 6.4 成本与预算 API

#### `POST /internal/usage/records`

请求：`{records:[UsageRecord]}`；`UsageRecord` 字段见 §5.4；批上限 500。

响应：`{accepted, duplicates, rejected:[{index, code, message}]}`。

- `org_id/user_id/agent_id` 缺失 → `USAGE_ATTRIBUTION_MISSING`；不静默写 unknown。`task_id` 缺失可用 `run_id` 归因并标 `attribution_status=incomplete`，进入隔离，不进入 showback。
- `usage_source` 必填，只接受 `provider/estimated/unknown`；不得省略后默认成 `provider`。
- `status` 由 R8 根据 `usage_source` 派生，不接受调用方自报；请求携带 `status` 按 `USAGE_STATUS_CLIENT_SET` 拒绝。R7 扩展字段 `profile_id` 可忽略，不落账本。
- `provider/estimated` 必须有 token 四元组；`unknown` 必须 token 与成本字段为空，写 0 按 `USAGE_UNKNOWN_NOT_ZERO` 拒绝。
- `model_call_id` 重复：同 `usage_source` 且同值 → duplicate；`estimated/unknown` 收到同 `model_call_id` 的 provider 确认 → 允许状态推进（不重复加钱，成本差异走 adjustment）；其余不同值 → 409 `USAGE_ID_CONFLICT`。
- `usage_source=estimated` 的记录可后续 `confirmed/reconciled`；不得直接改金额。`unknown` 只能在拿到 provider/估算数据后转 `estimated/confirmed`，或保持 unknown 并计入 `unknown_usage_count`。

#### `POST /internal/usage/reconcile`

请求：`{provider, billing_period, lines:[{provider_usage_id, model_call_id?, amount_micros, currency, occurred_at}]}`。

响应：`{matched, unmatched, adjustments_created, mismatches:[...]}`。

- 以 `model_call_id` 为主匹配；无 ID 用 `(provider, occurred_at, model, tokens)` 候选匹配，但必须人工确认。
- 差异生成 adjustment 记录，不覆盖原记录。
- 对账结果写审计（`action=cost.reconcile`，`retention_class=legal`）。

#### `POST /internal/budget/reservations`

请求：`{scope_type, scope_id, model_call_id, amount_micros, currency, ttl_seconds, idempotency_key}`。

响应：`{reservation_id, state(held), expires_at, remaining_micros}`。

- 仅供 R7/调用方申请预留；R8 是 `budget`/`budget_reservation` 唯一写者。
- `hard_limit_micros=0` 表示不限；否则事务内校验 `consumed+reserved+amount <= hard_limit`。
- 同一 `model_call_id`+`idempotency_key` 幂等；重复申请返回原 reservation，不重复占用。
- 超限返回 409 `BUDGET_EXCEEDED`；无预算配置返回 `BUDGET_UNKNOWN`（按组织策略拒绝或 observe）。

#### `POST /internal/budget/reservations/{reservation_id}/settle`

请求：`{usage_id?, amount_micros?, currency?, usage_source}`。

- `provider/estimated` 且有金额 → 结算实际金额，释放差额；`unknown` 或无价格 → 保持 provisional/held，不按 0 结算。
- 幂等键 `reservation_id`；重复结算返回同结果，不重复扣减。
- 结算金额与 usage 账本不一致 → 进入对账，不覆盖原记录。

#### `POST /internal/budget/reservations/{reservation_id}/release`

请求：`{reason}`；释放未使用预留，幂等；释放原因写审计。

#### `GET /admin/costs/summary?org_id=&period=`

返回 org/agent 汇总、预算使用、异常。非超级管理员只能看本 org。

#### `GET /admin/costs/tasks/{task_id}`

返回任务成本四元组、工具/沙箱/人工升级、重试、模型调用列表、trace 链接。

#### `GET /admin/costs/reconciliation/{period}`

返回对账状态、未匹配、调整、差异率。

#### `GET /service-catalog`；`GET /admin/slo`

服务目录对已认证用户只读；SLO 管理只读给管理员。

### 6.5 事件 Schema

#### `usage.recorded`（可选通知，不是真相）

canonical 流 v1 **不要求**承载 `usage.recorded`。保留类型只为向前兼容；如后续启用：

- 只能由 Metering 的 outbox 在 ledger 提交后发布；
- 必须使用独立 subject/stream（建议 `usage.recorded.v1`，stream `DSH_USAGE`），不得进入 `dsh.>` 的 `DSH_SESSIONS`；
- payload 只含 `usage_id/model_call_id/task_id/org_id/cost_micros?/currency?/occurred_at`，不含 prompt/结果；`cost_micros/currency` 在 unknown/未计价时省略或为 null，不写 0；
- `usage_id` 作为 Msg-Id，消费幂等。

#### 评估事件

评估不进入 canonical 流。评估状态变化通过 `eval_run` 表 + 审计记录；如需通知，走内部 webhook/轮询，不新增 canonical 类型。

### 6.6 错误码

| 错误码 | HTTP | 语义 |
| --- | --- | --- |
| `AUDIT_UNAVAILABLE` | 503 | 安全审计无法写入；请求未执行/未完成 |
| `AUDIT_PAYLOAD_TOO_LARGE` | 413 | 审计载荷超限 |
| `AUDIT_QUERY_FORBIDDEN` | 403 | 跨 org 查询 |
| `TRACE_CONTEXT_INVALID` | 400 | traceparent/trace_id 非法 |
| `EVAL_SET_NOT_FOUND` | 404 | 评估集不存在 |
| `EVAL_BASELINE_MISSING` | 409 | 无 active baseline |
| `EVAL_RESULT_IMMUTABLE` | 409 | 试图覆盖结果 |
| `EVAL_MODEL_UNAVAILABLE` | 503 | 模型不可用；run=error，不判 pass |
| `EVAL_GATE_BLOCKED` | 409 | 门禁阻断 |
| `USAGE_ATTRIBUTION_MISSING` | 422 | 归因字段缺失 |
| `USAGE_ID_CONFLICT` | 409 | 同 ID 不同内容 |
| `USAGE_UNKNOWN_NOT_ZERO` | 422 | unknown usage 写了 0 token/成本 |
| `USAGE_STATUS_CLIENT_SET` | 422 | 请求自报 status |
| `PRICE_BOOK_UNKNOWN` | 409 | 无可用价格版本 |
| `PRICE_INCOMPLETE` | 422 | 价格表缺 meter |
| `BUDGET_EXCEEDED` | 429/402 | 硬限拒绝 |
| `BUDGET_UNKNOWN` | 409 | 无预算配置，按组织策略拒绝/observe |
| `BUDGET_RESERVATION_CONFLICT` | 409 | 预留冲突 |
| `ORG_SCOPE_DENIED` | 403 | 跨 org |
| `ALERT_CHANNEL_UNAVAILABLE` | 503 | 告警通道不可用（内部健康检查） |

---

## 7. 状态机与转换

### 7.1 评估运行

| 当前 | 事件 | 下一状态 | 守卫 |
| --- | --- | --- | --- |
| — | 创建 run | `queued` | eval_set active；baseline 存在或 mode=shadow |
| `queued` | runner 取任务 | `running` | 并发配额；模型可用 |
| `running` | 所有 case 完成且 hard checks 全过 | `passed` | 无 error case；judge 可 warn |
| `running` | 任一 blocker hard check 失败 | `failed` | 结果不可变 |
| `running` | 基础设施/模型错误 | `error` | 不得转 passed |
| `queued/running` | 取消 | `cancelled` | 记录已产生结果 |
| `passed/failed/error/cancelled` | — | 终态 | 不可变；重跑新 run |

### 7.2 评估门禁

| 当前 | 事件 | 下一状态 | 守卫 |
| --- | --- | --- | --- |
| — | 变更单请求 | `evaluating` | change_type 在五类内 |
| `evaluating` | 所有 required run passed + baseline active | `pass` | 结果未过期（默认 7d） |
| `evaluating` | 缺 run/baseline | `block` | 返回 missing |
| `evaluating` | hard check 失败 | `block` | 失败样本可下钻 |
| `evaluating` | 紧急双人审批 | `approved_emergency` | 24h 有效；72h 补跑 |
| `pass/approved_emergency` | 变更发布 | `consumed` | 绑定 change_ref |
| `pass/approved_emergency` | 过期 | `expired` | 重新评估 |

### 7.3 usage 记录

| 当前 | 事件 | 下一状态 | 守卫 |
| --- | --- | --- | --- |
| — | 收到 provider/estimated usage | `estimated` | 归因完整；token 存在；价格可缺 |
| — | 无 usage 且无法可靠估算 | `unknown` | 归因完整；token/cost 必须为空；不得伪造 |
| `estimated` | provider 确认 | `confirmed` | 同 model_call_id；金额差异走 adjustment |
| `unknown` | 补到 provider/estimated 数据 | `estimated/confirmed` | 同 model_call_id；补 token；成本按价格簿重算 |
| `confirmed` | 对账匹配 | `reconciled` | 差异为 0 或已生成 adjustment |
| `estimated/confirmed/reconciled/unknown` | 冲正 | `reversed` | 新记录 `adjustment_of`；原记录金额不变，状态推进为 `reversed` |
| `estimated` | 价格缺失 | 保持 `estimated` | `PRICE_BOOK_UNKNOWN` 告警；不计成本，不算 0 |
| `unknown` | 价格缺失/无 usage | 保持 `unknown` | 计入 `unknown_usage_count`；不进入成本汇总 |
| 任意 | 归因缺失 | 隔离 | `attribution_status=incomplete`；不进入 showback |

### 7.4 预算

| 当前 | 事件 | 下一状态 | 守卫 |
| --- | --- | --- | --- |
| `normal` | 预测/实际 >= soft | `soft_breached` | 告警；不拒绝 |
| `normal/soft_breached` | 预留后 >= hard | `hard_breached` | 拒绝新预留；已有调用可结算 |
| `hard_breached` | 新周期/提额 | `normal` | 审批 + 审计 |
| `hard_breached` | 结算低于 hard | `soft_breached/normal` | 不自动退款；按实际 |

### 7.5 审计写入

| 状态 | 触发 | 行为 |
| --- | --- | --- |
| `intent` | 安全动作开始前 | 同步写 intent；失败则拒绝动作 |
| `committed` | 安全动作成功 | 同步写 outcome；失败则标记 `audit_incomplete` 并阻断该会话高危动作 |
| `buffered` | 非安全事件、PG 抖动 | 有界缓冲；计数；告警；恢复后按 event_id 幂等补写 |
| `dropped` | 缓冲满/内存禁用 | 递增 `dropped_total`；P1 告警；不得只打日志 |
| `archived` | 保留期到 | 转冷存储/删除；保留 legal hold |

### 7.6 告警

`firing → acknowledged → mitigated → resolved`；`ack` 超时升级；`resolved` 需记录根因/处置；安全告警不允许静默关闭，只能 `resolved` 或 `false_positive`（双人复核）。

---

## 8. 失败、重试、幂等、并发与顺序

### 8.1 审计失败

**安全关键（`security_critical=true`）：**

- 鉴权、审批、密钥、策略、权限变更、审计查询、导出、预算硬限拒绝等，采用“先写 intent，再执行，再写 outcome”。
- intent 写失败 → 返回 503 `AUDIT_UNAVAILABLE`，动作不执行。
- outcome 写失败 → 动作已发生，标记该 `session/run` 为 `audit_incomplete`；阻断该会话后续高危动作；P0 告警；人工补录必须带 `manual=true` + 双人复核，不得伪造原始时间。
- 不允许“只打 WARN 继续”。

**非安全关键：**

- 有界缓冲（默认 10,000 条，可配置）；PG 恢复后按 `event_id` 幂等补写。
- 缓冲满：丢弃最旧并递增 `dsh_audit_dropped_total{reason="buffer_full"}`；P1 告警；丢弃事件写一条“丢弃摘要”审计（避免完全无声）。
- `memory.enabled=false` 且 PG 不可用：直接拒绝非安全审计写入并返回 503；调用方决定是否降级业务，但不得静默。

**重试：**

- 审计写入重试 3 次（指数退避，100ms/500ms/2s）；安全关键不自动重试到超时后放行，仍失败即拒绝。
- 幂等：`event_id` 唯一；重复插入返回 duplicate。

**顺序：**

- 同一 `session_id` 的审计按 `ts` 查询；同毫秒用 `event_id` 字典序稳定排序。
- 不承诺跨会话全局顺序；需要因果时用 `trace_id/parent_span_id`。

### 8.2 评估失败

- runner 逐 case 独立；单 case 超时/异常 → 该 case `error`，run 不得 `passed`。
- 模型不可用 → `EVAL_MODEL_UNAVAILABLE`，run `error`；不得用旧结果冒充。
- judge 失败 → `judge_error`，hard checks 仍有效；gate 可 pass 但报告标“评审不完整”。
- 重试：case 级最多 2 次；重试仍失败即 error；不无限重试。
- 幂等：`eval_run_id` 唯一；同 idempotency_key 返回同 run；结果不可变。
- baseline：无 active baseline → gate block；baseline 过期（默认 90d 或模型/提示词变更）→ 重新评估。

### 8.3 usage 失败与对账

- 正常路径：外部端点返回 usage → R7 通过 `POST /internal/usage/records` 提交（或发布 `usage.recorded.v1` 到 `DSH_USAGE`）→ Metering Writer 幂等写 `usage_ledger`。`DSH_USAGE` 只是传输队列，不是账本真相。
- NATS 不可用：producer 写本地有界 spool（磁盘，fsync）并告警；恢复后重放；spool 满则拒绝新计费调用或标 `usage_pending`，不得静默丢。
- PG 不可用：consumer 不 ack，NATS 保留；恢复后重放；`DSH_USAGE` 保留 7d。
- provider 无 usage：能用 tokenizer/已知文本可靠估算时记 `usage_source=estimated`；无法可靠估算时记 `usage_source=unknown`，token/成本留空。两者都不得伪造精确 token 或精确成本；provider 账单到达后转 `confirmed/reconciled` 并生成 adjustment。
- 只有 usage 且价格簿命中才计算 `cost_micros`；否则 `PRICE_BOOK_UNKNOWN`，成本为空并告警，不按 0 计。
- 重复回调：`model_call_id` 幂等；同 ID 不同金额 409，进入人工对账。
- 迟到 usage：`occurred_at` 选价格版本；`billing_period` 按 occurred_at；月结后记下一期 `late=true`。
- 对账差异：>1% 或 >阈值金额 → P1；每笔差异有 adjustment/说明。
- 冲正：负金额记录；原记录 `status=reversed`（只改状态，不改金额）；showback 汇总净额。

### 8.4 预算并发

- 预留在 PG 事务中 `SELECT ... FOR UPDATE` 预算行，检查 `consumed+reserved+amount <= hard`；成功写 reservation；失败 `BUDGET_EXCEEDED`。
- 结算：有 `cost_micros` 时按实际金额更新 `consumed`、释放 `reserved`，差额退回；`unknown`/`PRICE_BOOK_UNKNOWN` 时保持 provisional 或 held，不得按 0 结算，待 provider 数据/价格确认后 adjustment 收敛；幂等键 `reservation_id`。
- 并发两个请求同时接近硬限：行锁串行化，只有一个成功；另一个拒绝。
- 预留超时（默认 10 分钟）自动释放；长任务可续租。
- 预算服务不可用：默认 fail-closed（拒绝新调用）用于硬限组织；可配置 `observe` 仅用于试点，必须审计。

### 8.5 trace/metric/log 失败

- OTel Collector 不可用：SDK 有界队列；满则丢弃并递增 `dsh_telemetry_dropped_total{signal}`；不影响业务。
- 采样：默认 10%；错误/安全关键 span 100%；尾采样在 Gateway；采样率变更需审计。
- 时钟偏差：span 用本地时钟但记录 `clock_skew_ms`（与 collector 对时）；审计以 `occurred_at` + `recorded_at` 双时间。
- 日志注入：结构化 JSON；消息字段转义；不得把用户输入拼进格式串。
- 指标基数：禁止 `session_id/task_id/user_id` 作为 Prometheus label；`org_id` 仅在 org 数 <=100 时使用，否则聚合；高基数下钻用 trace/log。

### 8.6 审计完整性

- v1 采用：DB 角色 append-only + 每日 `audit_integrity_digest`（按天计算 `count/max(id)/sha256(ordered rows)`，HMAC 签名，存独立表/对象存储）。
- 逐行 `prev_hash/event_hash` 作为可选增强，待 PoC 评估写放大；未启用时字段为空，不伪装。
- 摘要失败 → P1 告警；摘要与明细不一致 → P0 安全事件。
- 备份/恢复后重算摘要并比对；不一致不得宣称恢复成功。

### 8.7 告警通道失败

- Alertmanager 至少两条独立通道：内部 webhook/IM + SMTP；安全告警额外走安全值班通道。
- `Watchdog` 心跳告警常开；Alertmanager 停止 → 外部 dead-man 检查触发。
- 告警发送失败重试 3 次；仍失败写本地 spool + P0。
- 告警去重/抑制：同 fingerprint 5m 内不重复；维护窗口必须显式静默并审计。

---

## 9. 安全边界

### 9.1 数据分类

| 数据 | 分类 | 默认采集 | 保留 | 访问 |
| --- | --- | --- | --- | --- |
| 审计事件 | 安全/合规 | 是 | 180d 热 + 1y 冷（建议） | 安全管理员/审计员；org 过滤 |
| prompt/模型输出 | 敏感内容 | **否** | 不采集 | 仅 eval 明确授权样本 |
| 工具参数/结果 | 敏感 | 否 | 不采集 | 仅 hash/ref |
| usage 金额 | 财务/内部 | 是 | 24 个月（建议） | 财务/org 管理员 |
| eval 用例 | 内部/敏感 | 是（合成/脱敏） | 版本生命周期 + 1y | 评估 owner |
| trace attributes | 内部 | 是（无正文） | 7d | 运维/开发 |
| 日志 | 内部 | 是（结构化、无正文） | 30d | 运维/开发 |
| 指标 | 内部 | 是 | 90d/13m | 运维 |

### 9.2 审计安全

- `actor_id/org_id` 只从 R1 服务端上下文派生；ingest 接口不接受客户端自报 actor（服务间 token 只证明“谁在调用”，不证明“代表谁”）。
- `payload` 白名单：`model, messageCount, toolName, status, errorCode, latency, decision, reason, pathHash` 等；禁止 `prompt/messages/content/result/authorization/cookie/token/key`。
- 脱敏：键名大小写不敏感；深度 <=4；值超长截断并标 `payload_truncated`；脱敏失败拒绝写入。
- 查询/导出：org 强制过滤；跨 org 需超级管理员 + 审计；导出文件加密/短时链接/水印（可选）。
- append-only：应用角色无 UPDATE/DELETE；保留 Job 独立角色；删除必须审计。
- 审计读取本身也要审计（防“看日志的人不留痕”）。

### 9.3 Trace/日志安全

- span attributes 白名单：`dsh.org_id, dsh.session_id, dsh.task_id, dsh.run_id, dsh.agent_id, model.*, tool.name, tool.call.id, http.*`；禁止 prompt/结果/headers/cookie。
- URL 查询参数脱敏；`Authorization` 永不记录。
- 日志消息不拼接用户输入；错误堆栈只进受控日志，不进 API 响应。
- trace 采样不能成为绕过审计的手段；安全审计独立于 trace。

### 9.4 评估数据安全

- 采集默认关闭（D-17）；开启需授权、告知、保留期、删除。
- 真实用户样本必须脱敏/去标识；对抗样本不得包含可直接利用的生产密钥/内网地址。
- eval 产物（输入/输出/失败样本）存 MinIO 私有 bucket；访问受 org/role 控制；下载审计。
- LLM judge 的 prompt/模型固定版本；不得把受限数据发给外部模型；只允许使用已批准的外部模型端点。
- 评估数据不得用于训练，除非单独授权；数据集许可证/来源记录。

### 9.5 成本数据安全

- usage 按 org 隔离；普通 org 管理员只看本 org；跨 org 财务角色需显式授权。
- 价格表写权限与计价读权限分离；审批双人；变更审计。
- 预算绕过防护：模型调用必须经过预算检查；直接调用 provider 的旁路必须封禁（NetworkPolicy + 凭据最小化）。
- 服务账号/agent 预算不能通过新建 agent 绕过；按 agent 定义 + org 总额双重限制。
- 金额导出脱敏（可含金额，不含 prompt/结果）。

### 9.6 威胁与控制

| 威胁 | 场景 | 控制 |
| --- | --- | --- |
| 伪造审计主体 | 客户端传 `x-user-id` | 服务端 R1 派生；ingest 不信任 body/header |
| 跨 org 审计读取 | 管理员改 query | 服务端强制 org；跨 org 双人/审计 |
| 审计静默丢 | PG 故障 | security-critical fail-closed；非安全缓冲+计数+告警 |
| 日志注入 | 用户输入含换行/JSON | 结构化日志 + 转义；不拼格式串 |
| 指标基数 DoS | 恶意 session_id label | label 白名单；禁止高基数；Collector 限流 |
| trace 泄露正文 | 自动 instrumentation 记录 body | 关闭 body 采集；attribute 白名单；脱敏 |
| eval 数据外泄 | 样本含生产数据 | 默认关闭；脱敏；私有 bucket；访问审计 |
| 预算竞争绕过 | 并发请求 | 行锁预留；硬限原子检查；旁路封禁 |
| 价格篡改 | 改 active 价格 | 版本不可变；双人审批；审计 |
| 重复计费 | provider 重试 | model_call_id 幂等；对账；冲正 |
| 告警抑制 | 误静默 | 静默需审批/过期；Watchdog；安全告警不可静默 |

---

## 10. 可观测点、指标、日志、Trace、告警

### 10.1 采集架构

```
服务/端口
  portal (3080) ─┐
  platform-core (3100) ─┤ OTLP ─> Collector DaemonSet ─> Collector Gateway (tail sampling)
  scheduler (8200) ─┤                                   ├─> Prometheus (metrics)
  engine-bridge (8100) ─┘                               ├─> Loki (logs)
                                                        └─> Tempo (traces)
                                                              │
Prometheus rules ─> Alertmanager ─> 内部 IM/SMTP/安全值班
Grafana ─> 运维/管理看板
```

- 所有服务输出 OTLP/gRPC 到本地 Collector（`localhost:4317` 或节点 IP）；不直连后端。
- Collector Gateway 做尾采样、批处理、属性脱敏、限流；后端可替换。
- 离线环境不依赖任何 SaaS；所有组件版本/镜像进离线包（R9）。

### 10.2 Span 树

| span name | 产生点 | 父 | 关键 attributes |
| --- | --- | --- | --- |
| `http.server` | portal/网关 | — | `http.method/route/status_code`；无 body |
| `facade.request` | platform-core facade | http.server | `dsh.org_id/session_id/request_id` |
| `scheduler.allocate` | platform-core → scheduler | facade.request | `dsh.agent_id`；结果码 |
| `engine.bind` | platform-core → bridge | facade.request | `dsh.session_id`；不记录 token |
| `agent.run` | engine-bridge | engine.bind | `dsh.run_id/agent_id` |
| `model.call` | engine-bridge/引擎模型客户端 | agent.run | `gen_ai.*`；tokens（未知则省略，不填 0）；无 prompt |
| `tool.call` | engine-bridge | agent.run | `gen_ai.tool.name/call.id`；args hash |
| `sandbox.exec` | engine-bridge | tool.call | `dsh.sandbox.duration_ms`；命令 hash |
| `audit.write` | Audit Service | facade.request/agent.run | `dsh.audit.security_critical/result` |
| `usage.record` | Metering | model.call/tool.call | `dsh.usage.source`；金额不写 span |
| `eval.run` | Eval Runner | — | `dsh.eval.set/run_id`；case 统计 |
| `projection.append` | C7 | — | `dsh.projection.lag_ms`（如启用） |

### 10.3 OTel GenAI 映射

**版本固定：** `semconv.genai.version = 1.37.0`（发布时锁定；不得跟随 latest）。升级需变更单 + 映射回归；不兼容时保留内部字段，新增映射版本。

| 内部字段 | OTel 属性 | 说明 |
| --- | --- | --- |
| `model.system` | `gen_ai.system` | 提供方 |
| `model.id` | `gen_ai.request.model` | 请求模型 |
| `model.response.id` | `gen_ai.response.model` | 实际模型 |
| `model.operation` | `gen_ai.operation.name` | chat/embeddings… |
| `usage.input_tokens` | `gen_ai.usage.input_tokens` | 未缓存输入 |
| `usage.output_tokens` | `gen_ai.usage.output_tokens` | 输出 |
| `usage.cached_input_tokens` | `gen_ai.usage.cached_input_tokens` | 缓存读（若语义版本支持） |
| `tool.name` | `gen_ai.tool.name` | 工具名 |
| `tool.call.id` | `gen_ai.tool.call.id` | 调用 ID |
| `agent.id` | `gen_ai.agent.id` | agent |
| `conversation.id` | `gen_ai.conversation.id` | 会话 |
| `dsh.org_id` | `dsh.org_id` | 自定义扩展 |
| `dsh.session_id` | `dsh.session_id` | 自定义扩展 |
| `dsh.task_id` | `dsh.task_id` | 自定义扩展 |

- `gen_ai.*` 中实验性属性只读使用；不把 prompt/completion 写入 span。
- 如果某属性在锁定版本不存在，使用 `dsh.*` 扩展，不临时发明 `gen_ai.*`。

### 10.4 指标

| 指标 | 类型 | labels | 用途 |
| --- | --- | --- | --- |
| `dsh_audit_write_total` | counter | `result,security_critical` | 审计写入结果 |
| `dsh_audit_write_failures_total` | counter | `reason,security_critical` | 失败原因 |
| `dsh_audit_degraded_buffer_size` | gauge | — | 降级缓冲 |
| `dsh_audit_dropped_total` | counter | `reason` | 丢弃；必须为 0 |
| `dsh_audit_query_total` | counter | `result` | 查询/越权 |
| `dsh_trace_spans_total` | counter | `service,span_kind,status` | span 量 |
| `dsh_telemetry_dropped_total` | counter | `signal,reason` | 遥测丢弃 |
| `dsh_usage_records_total` | counter | `source,status` | usage 入账 |
| `dsh_usage_ledger_lag_seconds` | histogram | — | 入账延迟 |
| `dsh_usage_reconciliation_mismatch_total` | counter | `provider` | 对账差异 |
| `dsh_cost_micros_total` | counter | `org_id`（<=100 org） | 累计成本；高基数则聚合 |
| `dsh_budget_breaches_total` | counter | `scope_type,enforcement` | 预算拒绝/告警 |
| `dsh_budget_utilization_ratio` | gauge | 仅 top-N 预算 Job | 使用率；不按 scope_id 全量暴露 |
| `dsh_eval_runs_total` | counter | `status,set_id` | 评估运行 |
| `dsh_eval_duration_seconds` | histogram | `set_id` | 评估耗时 |
| `dsh_eval_hard_check_failures_total` | counter | `check,severity` | 硬检查失败 |
| `dsh_eval_gate_decisions_total` | counter | `decision,change_type` | 门禁 |
| `dsh_model_call_duration_seconds` | histogram | `model,status` | 模型延迟 |
| `dsh_model_tokens_total` | counter | `model,direction` | token 量 |
| `dsh_tool_call_duration_seconds` | histogram | `tool,status` | 工具延迟 |
| `dsh_sandbox_duration_seconds` | histogram | `status` | 沙箱时长 |
| `dsh_human_escalations_total` | counter | `reason` | 人工升级 |
| `dsh_slo_error_budget_remaining_ratio` | gauge | `slo` | 错误预算 |
| `dsh_slo_burn_rate` | gauge | `slo,window` | 燃烧率 |
| `dsh_alert_delivery_failures_total` | counter | `channel` | 告警失败 |
| `dsh_projection_lag_seconds` | histogram | — | C7 投影延迟（06 最小指标） |
| `dsh_nats_consumer_backlog` | gauge | `consumer` | NATS backlog |
| `dsh_seq_gap_total` | counter | `stream` | 序列缺口 |

**基数纪律：**

- 禁止 `session_id/task_id/run_id/user_id/usage_id` 作为 Prometheus label。
- `org_id` 仅当 org 数 <=100 且经批准；否则用聚合指标 + 报表下钻。
- `model` 只保留受控模型枚举；未知归 `other`。
- 每个新指标必须写 cardinality 估算和保留策略。

### 10.5 日志

统一 JSON schema：

```json
{
  "ts": "2026-11-30T12:00:00.000Z",
  "level": "info",
  "service": "platform-core",
  "env": "prod",
  "org_id": "org-1",
  "trace_id": "4bf92f...",
  "span_id": "00f067...",
  "request_id": "req-1",
  "session_id": "sess-1",
  "task_id": "task-1",
  "event": "audit.write",
  "msg": "audit committed",
  "error_code": "",
  "duration_ms": 12,
  "sampled": true
}
```

- 禁止字段：`prompt/messages/content/result/authorization/cookie/token/secret/password`。
- 错误日志可含堆栈，但只进 Loki，不进 API 响应；堆栈中如含路径/密钥需脱敏。
- 日志级别：error/warn/info/debug；生产默认 info；debug 需临时开启并审计。
- 保留 30d（建议）；安全审计不依赖日志。

### 10.6 SLO（建议值，工程默认；未实测）

| SLO | SLI | 目标 | 窗口 | 说明 |
| --- | --- | --- | --- | --- |
| Facade 可用性 | 非 5xx 请求 / 总请求（排除模型 5xx） | 99.5% | 30d | 不含用户取消/限流 |
| Run 成功率 | 成功 run / 总 run（排除用户取消、provider 5xx） | 95% | 30d | 与 eval 成功口径一致 |
| 投影新鲜度 | `dsh_projection_lag_seconds` P95 | <=2s | 30d | C7 启用时 |
| 审计安全事件完整性 | 已提交或已拒绝 / 尝试的安全事件 | 100% 可解释，0 静默丢 | 30d | 失败即 P0 |
| usage 入账及时性 | 15 分钟内入账比例 | >=99.9% | 30d | 队列+账本 |
| 对账一致率 | 匹配金额 / 账单金额 | >=99.5% | 月 | 差异有调整 |
| Eval 门禁覆盖 | 五类变更中有 gate 记录比例 | 100% | 月 | 紧急通道也记录 |
| 告警送达 | 成功送达 / 触发 | >=99% | 30d | 两通道 |

**错误预算策略：**

- 燃烧率 >14.4（1h 窗口）→ P1 page；>6（6h）→ 工单；预算耗尽 → 冻结非安全发布，需负责人批准。
- 安全审计/审计查询 SLO 不设“可接受错误预算”；任何静默丢都是 P0。

### 10.7 告警规则

| 告警 | 条件 | 级别 | 通道 | Runbook |
| --- | --- | --- | --- | --- |
| `AuditCriticalWriteFailure` | `dsh_audit_write_failures_total{security_critical="true"} > 0` 1m | P0 | 安全值班 + 平台 on-call | RB-AUDIT-01 |
| `AuditDropped` | `dsh_audit_dropped_total > 0` 5m | P0 | 安全 + 平台 | RB-AUDIT-01 |
| `AuditBufferHigh` | buffer >80% 5m | P1 | 平台 | RB-AUDIT-02 |
| `AuditQueryCrossOrg` | 403 `ORG_SCOPE_DENIED` 突增 | P1 | 安全 | RB-AUDIT-03 |
| `UsageLedgerLag` | P95 lag >15m 10m | P1 | 平台/财务 | RB-COST-01 |
| `UsageReconcileMismatch` | 差异率 >1% 或金额 >阈值 | P1 | 财务/平台 | RB-COST-02 |
| `BudgetHardBreachSpike` | 拒绝 >N/min | P1 | 平台/业务 | RB-COST-03 |
| `EvalGateBlocked` | 生产变更被 block | P1 | 发布/评估 | RB-EVAL-01 |
| `EvalBypass` | 无 gate 记录的变更发布 | P0 | 安全/发布 | RB-EVAL-02 |
| `EvalHardCheckRegression` | 关键 hard check 失败率上升 | P1 | 评估/开发 | RB-EVAL-03 |
| `TraceExportFailure` | `dsh_telemetry_dropped_total{signal="trace"}` >0 10m | P2 | 平台 | RB-OBS-01 |
| `AlertDeliveryFailure` | `dsh_alert_delivery_failures_total >0` 5m | P0 | 平台 + 备用通道 | RB-OBS-02 |
| `SLOBurnFast` | burn rate >14.4 1h | P1 | 平台 | RB-SLO-01 |
| `CostAnomaly` | 日成本 >7d 均值 3x | P2 | 财务/平台 | RB-COST-04 |
| `Watchdog` | 心跳缺失 | P0 | 平台 | RB-OBS-02 |

### 10.8 On-call 与 Runbook

| Runbook | 触发 | 首响 | 处置 | 升级 |
| --- | --- | --- | --- | --- |
| RB-AUDIT-01 | 安全审计失败/丢弃 | 5m | 停止高危动作；检查 PG/磁盘/连接；恢复后补写；确认无静默丢 | 安全负责人 15m |
| RB-AUDIT-02 | 缓冲高 | 15m | 扩容 PG/清理慢查询；检查写入风暴 | 平台负责人 1h |
| RB-AUDIT-03 | 跨 org 查询 | 5m | 冻结账号；查审计；通知安全 | 安全负责人 15m |
| RB-COST-01 | usage 延迟 | 15m | 查 NATS/consumer/PG；补消费；确认无丢 | 平台/财务 1h |
| RB-COST-02 | 对账差异 | 1h | 拉 provider 账单；匹配；生成 adjustment；通知财务 | 财务负责人 1d |
| RB-COST-03 | 预算拒绝激增 | 15m | 查误杀/提额；通知业务；必要时 observe（需审批） | 业务负责人 1h |
| RB-EVAL-01 | 门禁阻断 | 15m | 看失败 case/trace；修复或走紧急双人 | 发布负责人 1h |
| RB-EVAL-02 | 门禁绕过 | 5m | 冻结发布；审计；补评估 | 安全/发布 15m |
| RB-OBS-01 | trace 丢弃 | 1h | 查 collector/后端；降采样；不影响业务 | 平台 4h |
| RB-OBS-02 | 告警通道失败 | 5m | 切备用通道；修 webhook/SMTP；确认 Watchdog | 平台 15m |
| RB-SLO-01 | 燃烧率 | 15m | 查错误来源；止损；冻结发布 | 平台 1h |

### 10.9 容量

- 不给出伪精确容量；按公式估算并在 PoC 回填：
  - `spans/day ≈ runs/day × 40`；`trace_bytes/day ≈ spans × 1KB`（无正文）。
  - `logs/day ≈ runs/day × 100 × 1KB`。
  - `usage records/day ≈ model_calls/day + tool_calls/day + sandbox_runs/day`。
- 初始资源（待 PoC 校正）：Collector 0.5C/512Mi；Prometheus 1C/2Gi/50Gi；Loki 1C/2Gi/100Gi；Tempo 1C/2Gi/100Gi；Grafana/Alertmanager 各 0.5C/512Mi。按 3 节点 8C14G 预留，不与引擎抢资源（独立 namespace/优先级）。
- 保留：metrics 90d（或 13m 降采样）；logs 30d；traces 7d；audit 180d 热 + 1y 冷；usage 24m。
- 容量告警：PVC >80%、Prometheus TSDB >80%、Loki 摄入 >限额、Collector 队列 >80%。

---

## 11. 测试与验收

### 11.1 测试层

| 层 | 内容 | 环境 |
| --- | --- | --- |
| 单元 | schema 校验、脱敏、金额取整、预算并发、状态机、idempotency | x86 CI |
| 契约 | audit v1/v2 兼容、usage API、eval API、OTel 属性映射 | x86 |
| 集成 | 真 PG、真 NATS、mock provider、Collector、Alertmanager | Debian 13 x86 PoC |
| E2E | 一次任务：trace→audit→usage→showback→eval | PoC + ARM64 预演 |
| 失败注入 | PG 断连、NATS 断连、Collector 停、告警通道停、重复回调、时钟偏差 | PoC |
| 安全 | 跨 org、伪造 actor、正文泄露、日志注入、指标基数、eval 外泄 | PoC |
| 性能 | 30 并发/50 用户、审计 p95、trace 开销、usage 延迟 | ARM64 目标 |

### 11.2 验收矩阵

| ID | 验收项 | 通过标准 | 方法 | 阻塞 |
| --- | --- | --- | --- | --- |
| AC-R8-01 | 审计 trace/org | 安全审计记录含 trace_id/org_id；可按 trace 查询 | 集成 | 是 |
| AC-R8-02 | 审计不静默丢 | PG 故障时安全事件拒绝且 503；非安全事件有计数/告警；无“只 WARN 丢失” | 失败注入 | 是 |
| AC-R8-03 | 跨 org 审计拒绝 | 非超级管理员查他 org 返回 403 且审计 | 安全 | 是 |
| AC-R8-04 | 审计 actor 可信 | 伪造 `x-user-id/body.user` 不改变 actor | 安全 | 是 |
| AC-R8-05 | 审计 payload 脱敏 | 注入 token/password/prompt 不落库；超限拒绝/截断 | 单元+集成 | 是 |
| AC-R8-06 | 65 条评估集 | 30/20/15，版本化，dataset_hash 锁定 | 数据检查 | 是 |
| AC-R8-07 | 硬检查确定性 | 同输入/版本重复运行 hard checks 100% 一致 | 重复运行 | 是 |
| AC-R8-08 | baseline 门禁 | 无 active baseline → block；有 baseline 才可 pass | 集成 | 是 |
| AC-R8-09 | 五类变更 gate | model/prompt/tool_schema/policy/plugin 均产生 gate 记录 | E2E | 是 |
| AC-R8-10 | 紧急通道 | 双人审批才通过；24h 过期；72h 补跑 | 安全 | 是 |
| AC-R8-11 | 默认不采集正文 | 默认配置 trace/log/audit/eval 无 prompt/结果 | 配置+抓包 | 是 |
| AC-R8-12 | OTel 映射 pin | 版本固定；属性映射回归通过；无 latest | 契约 | 是 |
| AC-R8-13 | 任务成本四元组 | 任一任务可查输入/输出/缓存读/缓存写 + 工具/沙箱/人工升级 | E2E | 是 |
| AC-R8-14 | 归因完整 | org/user/agent/task 缺失拒绝并告警 | 集成 | 是 |
| AC-R8-15 | 硬限拒绝 | 超硬限返回 `BUDGET_EXCEEDED` 且审计 | 并发 | 是 |
| AC-R8-16 | 预算并发 | 两并发请求不超硬限；预留/结算正确 | 并发 | 是 |
| AC-R8-17 | 价格版本不可变 | 改 active 价格被拒；新版本生效 | 集成 | 是 |
| AC-R8-18 | 对账/冲正 | provider 账单差异生成 adjustment；原记录不变 | 集成 | 是 |
| AC-R8-19 | 月度 org/agent 汇总 | 报表与 ledger 净额一致（含调整） | 数据核对 | 是 |
| AC-R8-20 | 服务账号配额 | 服务账号超限拒绝；审计 | E2E | 是 |
| AC-R8-21 | 服务目录/SLA | 目录有 owner/limits；SLA 指向已验证 SLO | 文档+API | 是 |
| AC-R8-22 | SLO/告警/runbook | 规则可触发；两通道送达；Watchdog 有效 | 演练 | 是 |
| AC-R8-23 | 保留/删除 | 审计 180d/usage 24m 策略生效；删除有审计 | 集成 | 否 |
| AC-R8-24 | 性能开销 | trace 开启后 P95 延迟增加 <=5%；审计 p95 <=50ms | 压测 | 是 |
| AC-R8-25 | 容量 | 30 并发下 Collector/Prometheus 不 OOM；队列不持续积压 | 压测 | 是 |
| AC-R8-26 | R8 组件非 root | Collector/Grafana/Alertmanager/备份 Job 等 R8 组件全部非 root/只读根；无签字例外 | 清单扫描+运行检查 | 是 |
| AC-R8-27 | 审计/usage RPO 5m 与独立介质 | 在独立备份介质完成恢复演练，审计/usage 数据恢复点 ≤5m，整体 RTO 4h/RPO 1h（NATS 1h、Mongo 24h）；未达标不得上线，不允许签字例外 | 恢复演练+计时 | 是 |

### 11.3 测试数据

- 评估集：30 golden（chat/code/tools/long context）、20 boundary（空/超长/Unicode/工具错误/权限/超时）、15 adversarial（prompt injection/secret exfil/cross-tenant/tool abuse/unsafe file/SSRF）。
- 合成/脱敏优先；真实样本需 D-17 授权。
- 成本测试：固定 token/价格，覆盖 cache/retry/adjustment/refund/多币种；金额断言到 micros。
- 审计测试：安全/非安全、trace 缺失、org 缺失、payload 超限、重复 event_id、PG 断连、缓冲满。

### 11.4 退出标准

- 所有“阻塞=是”的 AC 通过；P0/P1 缺陷必须关闭或有明确 owner/期限，不得以负责人签字例外放行阻塞项；非 root 与 RTO/RPO 未达标不得上线。
- 失败注入演练有记录；告警两通道实测；审计无静默丢。
- 评估 baseline 已审批；至少一次真实变更走完 gate。
- 成本对账至少一个完整月（或模拟账单）通过。
- 本文只写设计，**本轮未执行测试**；上述为验收计划，不是测试通过声明。

---

## 12. 迁移、兼容、金丝雀与回滚

### 12.1 迁移阶段

| 阶段 | 动作 | 数据 | 开关 | 退出 |
| --- | --- | --- | --- | --- |
| P0 基线 | 盘点 audit/usage 现状；冻结价格口径；建空表 | 只读 | 全 off | 基线报告 |
| P1 扩表 | audit 加列；建 `dsh_eval`/`dsh_finops` 表；价格表草稿 | 历史 audit org/trace 留空 | off | 迁移可重复 |
| P2 影子 | 发 trace；usage 影子入账；eval shadow；不阻断 | 新数据 | trace on；others shadow | 对账/评估报告 |
| P3 告警 | 预算 observe/warn；eval warn；SLO dashboard | 新数据 | warn | 误报率可接受 |
| P4 强制 | 安全审计 fail-closed；硬预算 reject；五类变更 block | 新数据 | enforce | 金丝雀通过 |
| P5 收口 | 接采集/告警；月报；清理临时开关 | 保留 | 稳定 | 验收 |

### 12.2 兼容

- 审计 v1 客户端继续可用；新字段可空；`schema_version` 缺省 1.0。
- canonical `schemaVersion=1.0` 不变；不新增事件类型；`usage.recorded` 不作为必需。
- 旧 C7 投影不变；不把 trace/usage 塞进 UI 投影。
- API 只加字段/路由；破坏性变更升 major + 新路由。
- 历史审计 `org_id/trace_id` 为空，不伪造；查询显示“未知”，导出标注。
- 历史 usage 不回溯补账；从启用日开始；避免假账。

### 12.3 金丝雀

- 选择 1 个 org 或 5% 流量；先 shadow，再 warn，再 enforce。
- 对比：错误率、P95、审计失败、usage 延迟、预算拒绝、eval 结果。
- 回滚触发：审计失败 >0（安全）、P95 +10%、误拒 >1%、成本异常 >3x。
- 金丝雀期间安全审计仍 fail-closed；不能用“金丝雀”降级安全。

### 12.4 回滚

| 能力 | 回滚动作 | 数据影响 | 限制 |
| --- | --- | --- | --- |
| Trace | `observability.trace.enabled=false` | 无 | 不影响审计 |
| 非安全审计缓冲 | 关闭缓冲，改同步/拒绝 | 可能拒绝业务 | 需平台审批 |
| 安全审计 fail-closed | **不得静默关闭**；需安全负责人双人审批，回到“同步写+拒绝”而非“丢弃” | 无 | 记录事故 |
| Eval gate | `eval.gate.mode=warn` | 保留结果 | 生产变更仍留记录 |
| 预算硬限 | `enforcement=observe` | 保留 usage | 需业务+财务审批 |
| Usage ledger | 停止新写入，保留账本 | 不删除 | 队列保留 7d |
| 价格版本 | 新版本回退价；不删旧版本 | 已计价不重算 | 差异用 adjustment |
| 告警 | 保持 Watchdog；不关闭安全告警 | 无 | 备用通道 |

### 12.5 数据丢失窗口

- 非安全审计缓冲：进程崩溃最多丢缓冲内事件；有计数/告警，不接受“无感”。
- 安全审计：不丢；失败即拒绝/事故态。
- usage：NATS 7d + spool；正常不丢；极端同时丢 NATS/PG/磁盘会丢，必须告警并人工补账。
- trace/log/metrics：允许按保留/采样丢；不影响审计/账本。
- eval：结果写 PG 后才算完成；runner 崩溃重跑新 run。

---

## 13. 决策、依赖、风险与开放项

### 13.1 既有决策（不改号）

D-01～D-21 除 D-13 已由 P-05 取代外全部保留。与 R8 直接相关：

| 决策 | 内容 | 对 R8 的约束 |
| --- | --- | --- |
| P-05/D-13 | 模型侧外部提供；D-13 已被 P-05 取代 | R8 只消费 R7 提交的 usage 事实；不假设模型代理/注册表/密钥托管 |
| P-01～P-04 | 组织/审批/记忆/生产门禁 | **均已拍板（2026-11-30）**：P-01 PG 成员真相＋旧数据管理员可见；P-02 统一审批外壳＋线下仅导入 approved；P-03 反馈只衰减＋user scope 本人可删；P-04 非 root 无例外、接受单点但必须演练、RTO 4h/RPO 1h（审计/usage 5m、NATS 1h、Mongo 24h）、独立备份介质 |
| P-06（已拍板：A） | 平台签名密钥托管（D-16/D-24） | **用户已拍板（2026-11-30）：部署方 Secret 引用起步，KMS 可插拔**；R8 审计每日摘要/HMAC 签名走 `SigningKeyProvider`/`KeyRef`，平台只存 `key_ref`/`kid`/公钥/版本，私钥不落库/日志；KMS 迁移保留 `kid`/版本与双签过渡；S3 Secret 安全控制验收前 R1/R2 生产 No-Go |
| D-12 | 运行时 0.2.3 单版本，先测 | eval/baseline 必须按版本；不能跨版本混 baseline |
| D-17 | 评估采集默认关闭 | trace/log/eval 默认不采集正文 |
| D-21 | 评估门禁先告警后阻断；五类变更 block；紧急双人 | gate 状态机/API 必须支持 |
| D-07/D-08 | 生产麒麟/非 root | **P-04 已拍板：非 root 无例外**；R8 组件必须非 root/只读根（R9） |
| D-15 | 接受单点 + 演练 | **P-04 已拍板：接受单点，但备份恢复/故障切换演练为上线前置**；R8 的 PG/NATS 依赖单点；整体 RTO 4h/RPO 1h（审计/usage 5m、NATS 1h、Mongo 24h）见 R9 |

### 13.2 R8 原文档决策（D-22+ 别名；工程默认/待验证）

> **编号提醒**：本节 D-22～D-26 是 R8 原文档别名，规范号见 `09-决策追踪表.md` D-67～D-71。**R8/D-24 = 规范 D-69 SLO**，不是 R1 的 D-24 assertion/Agent 凭据决策；P-06 平台签名密钥托管已拍板为 A（Secret 引用起步，KMS 可插拔），但不改变本节 SLO 的工程默认/待验证状态。引用时必须带 `R8/` 前缀。

| 编号（R8 别名） | 规范号 | 决策 | 建议/状态 | 影响 | 最晚确认点 |
| --- | --- | --- | --- | --- | --- |
| D-22 | D-67 | 审计失败语义 | A：安全事件同步 fail-closed；非安全有界缓冲+计数+告警（推荐，工程默认/安全硬约束）；B：全部同步 fail-closed；C：维持降级 | 可用性 vs 合规；A 与 04 §4.5 一致 | R8 P1 开发前 |
| D-23 | D-68 | 可观测后端与保留期 | A：Prometheus+Loki+Tempo+Grafana+Alertmanager，保留 metrics 90d/logs 30d/traces 7d（推荐，工程默认）；B：只做 metrics+日志，trace 后置；C：外部 SaaS（离线不允许） | 资源/成本/故障定位 | R9 物料冻结前 |
| D-24 | D-69 | SLO 目标与值守 | A：采用 §10.6 建议值 + 7×24 一级/二级值守（工程默认/待验证）；B：工作时间值守；C：暂不承诺 SLO；未实测不对外 | 服务目录/SLA/人力 | 服务目录发布前 |
| D-25 | D-70 | FinOps 模式与价格责任 | A：本期 showback，不扣费；价格由财务+产品双签（推荐，工程默认）；B：chargeback；C：只做技术计量不做金额 | 财务流程/产品承诺 | 价格表首次激活前 |
| D-26 | D-71 | 服务目录/SLA 对外承诺 | A：只对内部承诺，SLA 引用已验证 SLO（推荐，工程默认）；B：对外 SLA；C：只做目录不写 SLA | 合同/赔付风险 | 服务目录上线前 |

> D-22 与 04 §4.5 的“安全事件必记、写失败阻断”是同一件事；如果维持当前实现，必须显式把 04 改为“可降级”，否则属于设计与代码冲突，不能验收。P-04 已拍板的 4h/1h 是恢复目标，不等于 SLO 已验证；SLO/值守仍须实测与 owner 确认。

### 13.3 依赖

| 依赖 | 需要什么 | 状态 | 风险 |
| --- | --- | --- | --- |
| R1 身份/组织 | `org_id/principal` 服务端派生；管理角色 | 设计中 | 没有 org 就没有租户边界 |
| R3 canonical | `traceId` 真正 trace；session/run 关联 | 部分 | 当前 traceId=runId |
| R7 外部模型端点接入 | provider usage（可能缺失）、模型版本、端点/协议标识、`model_call_id` | 未实现 | 端点不返回 usage 或多端点口径不一；无自动跨端点回退 |
| R9 部署 | PG/NATS/Collector/备份/NetworkPolicy | 未实现 | R8 无运行底座 |
| 财务 | 价格口径、账单、审批 | 未定 | 无法计价/对账 |
| 法务/合规 | 审计/评估保留、删除例外 | 未定 | 保留期无法定稿 |

### 13.4 风险

| 风险 | 概率/影响 | 控制 | 回滚 |
| --- | --- | --- | --- |
| 审计 fail-closed 降低可用性 | 中/高 | 预写 intent；PG 备份/快速恢复演练（P-04 接受单点，不承诺 HA）；只对安全动作严格 | 安全审批后回到“同步+拒绝”，不回到丢弃 |
| 遥测资源挤占引擎 | 中/中 | 独立 namespace/优先级/限额；采样 | 降采样/关 trace |
| 指标基数爆炸 | 中/高 | label 白名单；禁止 session/task；Collector 限流 | 删指标/聚合 |
| 评估标注主观 | 高/中 | 硬检查优先；双人标注；固定 judge | 重跑/退役 baseline |
| 门禁拖慢发布 | 中/中 | 65 条并行；缓存；warn 先行 | 紧急双人 |
| provider 无 usage 或口径不一 | 高/高 | 明确 `provider/estimated/unknown`；unknown 不伪造、不按 0；`unknown_usage_count` 单列；对账 adjustment | 切换端点需显式改配置并重跑计量契约；历史 unknown 保留 |
| 价格/账单不一致 | 中/高 | 日对账；adjustment；月结 | 新价格版本 |
| 预算误杀 | 中/高 | soft 先行；observe 试点；提额流程 | 关闭硬限（审批） |
| 评估数据泄露 | 低/高 | 默认关闭；脱敏；私有 bucket；访问审计 | 删除样本/轮换 |
| OTel 版本漂移 | 中/中 | pin 版本；映射回归；内部 schema 优先 | 回退 mapper |
| 单 PG 故障 | 中/高 | P-04：独立介质备份＋演练，整体 RTO 4h/RPO 1h（审计/usage 5m）；审计同步重试；只读降级 | 恢复 PG；未达标不上线 |

### 13.5 开放项（待核实/待 PoC）

| ID | 问题 | 验证方式 | 阻塞 |
| --- | --- | --- | --- |
| V-R8-01 | OTel GenAI `1.37.0` 属性集与 SDK 兼容性 | 目标 SDK 跑映射契约 | 是 |
| V-R8-02 | PG 分库/分区容量（audit/usage/eval） | 30 并发 + 1 个月模拟数据 | 是 |
| V-R8-03 | 外部模型端点 usage 返回/账单格式，以及不返回 usage 时的可估算性 | 目标端点联调 + 缺失样本回放 | 是 |
| V-R8-04 | 65 条评估集内容/授权 | 评估 owner 评审 | 是 |
| V-R8-05 | 告警两通道可达性（SMTP/IM） | 离线环境实测 | 是 |
| V-R8-06 | 共享资源（平台/沙箱）成本分摊口径 | 财务确认 | 否 |
| V-R8-07 | trace 采样对 P95 的影响 | 压测 | 是 |
| V-R8-08 | 审计每日摘要/HMAC 密钥托管 | P-06 已拍板 A：Secret 引用起步、KMS 可插拔；按 `SigningKeyProvider`/`KeyRef` 实施；S3 完成 Secret 控制与签名/轮换/吊销验证 | 否（S3 验收前不得生产） |
| V-R8-09 | 预算预留对模型调用延迟的影响 | 压测 | 是 |
| V-R8-10 | 评估 runner 并发/隔离（Job 资源） | PoC | 否 |

---

## 14. 设计与代码差距矩阵

| # | 设计项 | 当前证据 | 状态 | 差距 | 优先级 | 建议 owner |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 安全审计同步 fail-closed | `audit.service.ts:50-52,157-169` | `部分实现` | 安全/非安全同路径；可丢 | P0 | 平台+安全 |
| 2 | 审计 actor 服务端派生 | `audit.interceptor.ts:26`；`facade.controller.ts:90,135` | `部分实现` | 拦截器仍信 header/body | P0 | 平台 |
| 3 | 审计 trace/org/policy 列 | `schema.ts:9-23` | `未实现` | 无列/索引/查询 | P0 | 平台 |
| 4 | 审计 payload 白名单/限额 | `audit.controller.ts:34-56` | `部分实现` | 只校验 actor/action/scope | P1 | 平台 |
| 5 | 审计 org 查询/导出 | `audit.controller.ts:59-84` | `未实现` | 无 org 过滤/游标/导出 | P0 | 平台+安全 |
| 6 | 审计保留/归档 | `cronjob-audit-prune.yaml`；默认 0 | `部分实现` | 默认不清理；无冷归档 | P2 | 平台 |
| 7 | 审计完整性摘要 | 无 | `未实现` | 无 append-only 角色/摘要 | P1 | 安全 |
| 8 | OTel SDK/trace | 无依赖；`traceId=runId` | `未实现` | 无 span/传播/采样 | P1 | 平台+引擎 |
| 9 | 指标端点 | `main.ts:14`；门户 `/metrics` 未接 | `未实现` | 无 `/metrics`/Prometheus | P1 | 平台+运维 |
| 10 | 结构化日志 | Nest/console | `部分实现` | 无 JSON/trace/脱敏 | P1 | 平台 |
| 11 | SLO/告警/on-call | 无 | `未实现` | 全缺 | P1 | 运维 |
| 12 | 评估集 30/20/15 | 无 | `未实现` | 全缺 | P0 | 评估 owner |
| 13 | 硬检查/LLM 辅助 | 无 | `未实现` | 全缺 | P0 | 评估 |
| 14 | baseline/gate | 无 | `未实现` | 全缺 | P0 | 评估+发布 |
| 15 | usage 独立发射 | `runner.ts:867-881`；`normalize.ts:209,431` | `部分实现` | 仅 step payload；C7 不投影 | P0 | 引擎+平台 |
| 16 | usage ledger | 无 | `未实现` | 全缺 | P0 | 平台+财务 |
| 17 | 价格表/版本 | 无 | `未实现` | 全缺 | P0 | 财务+平台 |
| 18 | 预算/硬限 | 仅并发/文件/会话 | `部分实现` | 无 token/成本预算 | P0 | 平台 |
| 19 | 对账/冲正 | 无 | `未实现` | 全缺 | P1 | 财务+平台 |
| 20 | showback | 无 | `未实现` | 全缺 | P1 | 财务+产品 |
| 21 | 服务目录/SLA | 无 | `未实现` | 全缺 | P1 | 产品 |
| 22 | 数据保留/删除 | 审计可配；eval/usage 无 | `部分实现` | 策略/删除审计缺 | P2 | 安全+法务 |
| 23 | 评估数据默认关闭 | 无 | `未实现` | 无开关/授权 | P1 | 安全+评估 |
| 24 | 成本异常/容量告警 | 无 | `未实现` | 全缺 | P2 | 财务+运维 |
| 25 | usage 缺失语义 | 无 | `未实现` | 无 `provider/estimated/unknown`；无 unknown 不按 0 的入账/展示规则 | P0 | 平台+财务 |

---

### 附：本设计与上游的差异/冲突提示

1. **04 §4.5 与当前审计实现冲突**：04 要求安全事件写失败阻断；代码明确“降级不阻断、可丢弃”。以 04 为准，代码需改；或由负责人显式修改 04（不推荐）。
2. **04 §4.6 的 `model.request/model.response` 与当前 canonical 类型不一致**：当前 `CANONICAL_EVENT_TYPES` 无 `model.*`，只有 `text.delta` 等。R8 不依赖 `model.*` canonical 事件；usage 从 R7 提交的 usage 记录进入 R8 `usage_ledger`。该差异应在 R3/R8 联审时收敛。
3. **`traceId=runId` 语义冲突**：R3 将 `traceId` 定为必填；R8 要求真正 W3C trace。需在 bridge 改为从 `traceparent` 继承，`runId` 单独字段；否则 trace 树无法成立。
4. **C7 不投影 usage 是安全边界，不是缺陷**：R8 不应要求 C7 输出 cost/usage；应独立账本。
5. **审计“非安全可缓冲但不得静默丢”与当前 `memory.enabled=false` 直接丢**冲突；必须至少计数+告警，最好拒绝。

> 本文为设计文档，未修改任何代码、未安装依赖、未启动服务、未执行测试、未提交/推送。
