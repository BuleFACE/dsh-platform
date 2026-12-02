# 05 规范事件骨干与 AG-UI 投影可行性评估

| 项 | 内容 |
| --- | --- |
| 文档编号 | 05（AaaS 大评审材料） |
| 版本 | v1.0（可行性评估稿） |
| 日期 | 2026-11-30 |
| 定位 | 先评估、后设计；不继续展开 04 的详细实施设计 |
| 输入 | 00–04、当前仓库、runtime rc.3 闭包、0.2.3-alpha.2 源码探针、AG-UI 官方资料 |
| 纪律 | 只新建 05；未改 00–04、快照、源码、基线、配置或 Git；未安装依赖、启动服务、运行测试 |
| 估算口径 | 人周＝工作量区间，不是日历周期或交付承诺；置信度反映证据与未知项 |

> **核心结论：有条件可行，不建议大改 DSH 引擎核心。推荐路线 B——用最小 Cordis 插件暴露现有 session/event、assistant-stream 与 subagent lifecycle，在 L2/C7/NATS 建规范事件骨干，再投影 AG-UI。先做 1–1.5 人周 PoC，未通过 Go 门槛前不恢复 04 详细设计。**

---

## 0 结论卡

| 问题 | 结论 | 置信度 | 依据 |
| --- | --- | --- | --- |
| 是否需要大改引擎？ | **不需要核心重写或 fork。** 需要“配置/插件级”最小接缝；只有在运行生命周期或命令控制无法通过公开扩展点实现时，才考虑最小补丁 | 中 | rc.3 已有公开 `session/event`、`agent/assistant-stream`、`subagent/start/end`、session seq 与类型导出；0.2.3 源码明确“插件优先、不改 loop” |
| 推荐路线 | **B：最小引擎接缝＋L2 规范事件骨干＋AG-UI 投影** | 中 | 能保留五层与 HC1/HC2，避免 headless projection 的信息损失 |
| 最小验证工作量 | **1–1.5 人周** | 中高 | 只验证插件挂载、事件完整性、NATS 回放、AG-UI 最小客户端 |
| 最小可用事件骨干＋AG-UI | **11–20 人周** | 中低 | 见 §4 工作包；最大未知是 API 稳定性、运行生命周期与快照/恢复 |
| 生产可运营版本 | **18–30 人周** | 低 | 增加安全过滤、审计/评估/成本消费者、ARM64/麒麟、性能与故障测试 |
| 若必须 fork/核心重构 | **30+ 人周** | 低 | 仅在公开接缝不可组合、关键事件缺失或版本路线失败时启用 |
| 最大不确定性 | **版本双轨＋闭包 API pre-stable＋headless 单次进程生命周期** | 高 | runtime 为 0.2.1-rc.3；0.2.3-alpha.2 仅源码/ARM 物料；上游公开 API 明示 pre-stable |
| 是否先 PoC？ | **是，强制先 PoC** | 高 | 未验证“无需 Web/Host 即可挂载插件并拿到关键事件” |

### 0.1 直接回答

1. **总工作量**：只做 AG-UI 适配器约 1–2 人周，但不能解决内部事件架构；推荐路线的最小验证版约 11–20 人周，生产可运营版约 18–30 人周；fork/核心重构 30+ 人周。
2. **引擎改动**：默认只加 Cordis patch/plugin，不改 Agent loop、模型调用、工具执行核心。若需最小补丁，应限制在“运行生命周期/命令控制接缝”，并优先上游贡献。
3. **最小接缝**：引擎进程内插件订阅 `session/event`、`agent/assistant-stream`、`subagent/start/end`，把原始事件无损交给 bridge；冷读/回放复用 `sessionQuery` 或由 L2 从规范流重建。
4. **平台侧工作**：canonical envelope、NATS JetStream、C7 snapshot/delta、AG-UI/REST/MCP/A2A 投影、安全过滤、审计/评估/成本消费者都在 platform-core/bridge/C7 侧完成。
5. **最大风险**：不是“写不出适配器”，而是“拿到的事件是否完整、稳定、可恢复、可安全投影”。

---

## 1 现状能力清单

> 状态口径：**已有且可用**＝当前产品链路已使用；**已有但未暴露**＝引擎闭包已有公开类型/服务，但当前 bridge 未接；**部分**＝有能力但缺关键语义；**缺失**＝当前代码/闭包未见。

| 能力 | rc.3 现状证据 | 0.2.3-alpha.2 证据 | 当前产品状态 | 判断 |
| --- | --- | --- | --- | --- |
| 原生 session 事件 | `@deepseek-ai/dsh-session/lib/types/index.d.ts:2-4,61` 定义 append-only log 与 `session/event` | 源码探针 `packages/core/session` 延续事件模型；`AGENTS.md:139` 要求 model-visible 必须入 session log | bridge 只消费 headless `--json` projection | **已有但未暴露** |
| 稳定事件标识 | session event 含 `type/seq/time/data`；`index.d.ts:234-277` 定义 seq 与 append | 0.2.3 同源类型，schema 仍 pre-stable | 当前 `EngineEvent` 无 eventId/seq/schemaVersion | **已有但未暴露** |
| 顺序 | `dsh-session/lib/types/index.d.ts:238-239` 明确 `seq=log.length` 连续；`eventAt/snapshotEvents` 可按 seq 读 | 0.2.3 延续 contiguous seq | 当前 bridge 只有本地 `deltaIndex`，无持久 seq | **已有但未暴露** |
| 回放 | `session.eventAt/snapshotEvents`；`sessionQuery` 可读持久 Session；headless `--session-id` 可 resume | 0.2.3 session-controller 有 events/page/follow/cursor | 当前 C1/桥均无持久回放，重启 404 | **已有但未暴露** |
| 快照＋增量 | `dsh-api-session-controller/lib/types/types.d.ts:538-550` 定义 `snapshot/records/cursor/assistantStream`＋有序 event＋assistant-stream frame | 0.2.3 `packages/api/session-controller/src/types.ts:483-562` 同结构，并多 `activate?` | 当前无 C7、无 snapshot/delta | **已有但未暴露** |
| assistant 逐 token 流 | `dsh-agent-loop/lib/types/assistant-stream.d.ts:16-37` 有 attemptId/revision/turn/step/start/push/settle；`dsh-api-session-controller` follow 可带 assistantStream | 0.2.3 同源 | headless `--json` 只在 commit 后投影 text/thinking | **已有但未暴露** |
| 工具生命周期 | session 事件含 `tool/call`、`tool/result`；headless projection 输出 tool_call/tool_result | 0.2.3 延续 | 当前归一有 call/result，但 result name 丢失、无开始/结束/失败完整态 | **部分** |
| 子智能体生命周期 | `dsh-subagent/lib/types/types.d.ts:74-107` 定义 `subagent/start/end`＋runId/provider/id/local/stopReason | 0.2.3 `packages/subagent/subagent/src/types.ts` 同源 | 当前 `EngineEvent` 无 subagent/runId | **已有但未暴露** |
| 人工中断 | session-controller 有 control/cancel 能力；AG-UI 官方定义 interrupt/resume | 0.2.3 control 更完整 | 当前 HTTP 断连直接 `abortSession`，无审批中断/恢复回路 | **部分** |
| 取消/恢复 | headless 支持 `--session-id` 续接，但一次进程一任务；当前桥断连杀进程 | 0.2.3 headless 仍为 one-shot projection | 当前断线不能原 run 续跑 | **部分** |
| C7/NATS | 闭包无平台 C7；NATS 后端包未交付 | 0.2.3 tar 仍无 nats 后端 | platform-core 无 C7/NATS 模块 | **缺失** |
| AG-UI | packages 零命中 | 无 DSH 原生 AG-UI | 无协议投影 | **缺失** |

### 1.1 当前 bridge 的真实边界

- `packages/engine-bridge/src/runner.ts:381-504`：每轮 `spawn dsh headless`，stdout 按行透传 NDJSON；没有常驻引擎进程。
- `packages/engine-bridge/src/http-server.ts:159-227`：turn 为 HTTP/NDJSON；响应断连时 `runner.abortSession(sid)`（204–209 行）。
- `packages/shared/src/engine/bridge-events.ts:26-43,108-229`：只识别 session/status/thinking/text/tool_call/tool_result/final/error；status 多数丢弃（128–145 行）；未知事件忽略（226–228 行）。
- `packages/shared/src/engine/types.ts:132-156`：`EngineEvent` 只有 session.opened、stream.delta、tool.call/result、stream.done、error、session.closed，无 eventId、sequence、schemaVersion、causation、subagent、state snapshot。
- `packages/platform-core/src/app.module.ts:13-16`：只有 Config/Engine/Audit/Session/Archive/Gateway/MCP/Admin，无 C7、NATS、AG-UI。

### 1.2 headless projection 不能当无损事件源

`runtime/dsh/node_modules/@deepseek-ai/dsh-headless/README.md:76-82,148-162` 明确：

- `--json` 是 projection，不是 Session log。
- text/thinking 来自已提交的 assistant message，不是逐 token。
- 非 final 字符串/对象键默认 8 KiB 截断，单事件行 32 KiB 截断，超深 64 层截断。
- 会省略 projection 未建模的事件。
- 一次运行一个任务，进程退出；不适合多轮交互。

**结论**：route A 只能做“界面兼容”，不能承担 canonical truth、无损回放、子智能体完整生命周期或断线恢复。

### 1.3 rc.3 已有可复用接缝，但能力分层很重要

| 接缝 | 公开性证据 | 是否可直接组合 | 限制 |
| --- | --- | --- | --- |
| `session/event` | `dsh-session` 包公开导出；`lib/types/index.d.ts:61` | **可**，Cordis `ctx.on` 即可订阅 | 事件丰富，但需自有 canonicalizer |
| `agent/assistant-stream` | `dsh-agent-loop` 公开类型；`assistant-stream.d.ts:16-37` | **可**，需在引擎进程内订阅 | process-local，重连基线需另行保存 |
| `subagent/start/end` | `dsh-subagent` 公开类型；`types.d.ts:74-107` | **可** | 只给生命周期与 runId，子会话正文仍走 session/event |
| `sessionQuery` | headless README:100、242-244 行明确 resume 依赖 | **可**，用于冷读/恢复 | 需正确配置 persistence/query |
| `dsh-api-session-controller` | `package.json:2-4,16-43` 为 public package，exports `/types`、`/client` 等 | **有条件** | 它是 Host 控制器，注入 agentDefaultModel/agents/attachments/fileUploads/fs/llm/remoteAccess/sessions/sessionProjections/sessionQuery/typert/workspaceRegistry 等，直接挂到 headless 成本高 |
| snapshot/follow | session-controller `types.d.ts:482-550` | **可复用契约，不建议首选整包** | 可在 L2 用 canonical stream 实现轻量 snapshot/delta；若要直接用控制器，需验证 Host 组装 |

### 1.4 版本双轨必须分开判断

| 版本 | 已有证据 | 不能外推的内容 |
| --- | --- | --- |
| **0.2.1-rc.3（当前 runtime）** | 公开 `dsh-session`、`dsh-agent-loop`、`dsh-subagent`、`dsh-api-session-controller`；headless projection 边界明确 | 未运行插件 PoC；不能断言所有事件无丢失；不能断言 session-controller 可脱离 Host 直接挂载 |
| **0.2.3-alpha.2（源码/ARM 物料）** | `.src-probe` 有完整源码；session-controller follow 增加 `activate?`；`AGENTS.md:7` 明示 Public APIs pre-stable；`:141` 要求“插件优先，不改 loop” | 当前 runtime 未替换；不能把 0.2.3 源码能力当作已运行；不能混用两版本类型/行号 |

---

## 2 目标能力缺口

| 目标能力 | 现状 | 需要新增/改造 | 可落在哪 |
| --- | --- | --- | --- |
| canonical event envelope | 无 | eventId/schemaVersion/type/session/thread/run/task/trace/causation/org/principal/seq/sensitivity/payloadRef/idempotency | bridge＋L2 schema registry |
| 有序追加流 | 引擎有 seq，平台无 | JetStream stream、单写者、seq 对账、header KV | NATS/C1/C7 |
| 回放游标 | 引擎有 eventAt/sessionQuery，平台无 | cursor API、历史分页、损坏分支 | C1/C7 |
| 快照＋delta | 引擎 controller 有，平台无 | 轻量 snapshot store＋delta fanout＋consumer 幂等 | C7/L2 |
| schema 演进 | 引擎类型 pre-stable，平台无 | schemaVersion、兼容测试、major 新 Stream/类型 | schema registry＋CI |
| 敏感字段过滤 | 无 | sensitivity、投影白名单、payloadRef、脱敏 | 投影层＋策略服务 |
| AG-UI 映射 | 无 | RUN/TEXT/TOOL/STATE/INTERRUPT/SUBAGENT 映射与命令回流 | L2/AG-UI projector |
| 人工中断/恢复 | 当前断连即 abort | command ingress、approval state、resume token/run | bridge＋C1＋引擎控制接缝 |
| 子智能体归属 | 引擎有 runId，平台无 | subagentRunId/parent/root 映射、树索引 | canonicalizer＋C7 |
| 审计/评估/成本消费 | 无 | 同一事件流消费者、幂等、投影 | L2 consumers |

**关键原则**：AG-UI 不补上述任何内部能力；它只消费已经规范、持久、可过滤的事件流。

---

## 3 三种路线对比

| 维度 | A：仅 bridge/headless 投影 | B：最小引擎接缝（推荐验证） | C：fork/核心重构 |
| --- | --- | --- | --- |
| 引擎改动 | 无 | Cordis patch/plugin；必要时最小生命周期补丁 | 修改/fork agent-loop、session controller 或核心运行时 |
| 平台改动 | bridge normalizer＋AG-UI adapter | canonicalizer＋NATS/C7＋snapshot/delta＋AG-UI/REST 投影 | 同 B，但可改更深引擎语义 |
| 事件完整性 | 受 8KiB/32KiB 截断与 projection 省略影响 | 直接消费 session/event＋assistant-stream＋subagent lifecycle | 可完全自定义，但失去上游兼容 |
| 逐 token 文本 | 不可（headless commit 后投影） | 可（assistant-stream） | 可 |
| 回放 | 只能回放 projection 已保留内容 | 可从 canonical stream 完整回放 | 可 |
| 子智能体 | 只能推断，缺 runId | 直接映射 runId/start/end | 可 |
| 断线恢复 | 当前 abort，不可原 run 恢复 | 需 PoC 验证常驻运行/命令接缝；平台侧可 snapshot+delta | 可，但改造范围最大 |
| 人工审批 | 只能做前端模拟 | 需验证引擎控制接缝与 canonical command 回流 | 可深度定制 |
| 多租户/安全 | 平台侧可做，但事件字段可能已丢 | 平台侧可在 canonicalizer/投影过滤 | 平台侧仍要做，引擎改造不自动解决 |
| 工作量 | 1–2 人周（仅适配器） | 11–20 人周最小版；18–30 人周生产版 | 30+ 人周 |
| 风险 | 中高：看起来能用，实际不可恢复 | 中：API pre-stable、生命周期、版本 | 高：上游分叉、升级困难、ARM64 维护 |
| 结论 | **不作为架构升级** | **推荐先 PoC** | **最后选项** |

### 3.1 为什么默认不选 C

- 0.2.3 上游明确要求“新行为走文档化扩展点；改 agent-loop 需更新架构文档”（`AGENTS.md:141`）。
- rc.3 已公开事件、seq、assistant-stream、subagent lifecycle，核心能力不是空白。
- fork 会同时放大版本双轨、ARM64 构建、离线依赖和升级维护成本。
- 只有 PoC 证明公开接缝无法提供关键字段或命令控制时，才考虑最小补丁；仍不建议直接 fork。

---

## 4 工作包分解与人周估算

> 人周为净工作量，不是工期；包间有依赖与重叠，不能简单当作报价。置信度：高＝证据直接；中＝需 PoC；低＝依赖内网/真机/上游演进。

| 包 | 小/中/大 | 人周区间 | 置信度 | 复用项 | 新增项 | 依赖 | 估算依据 |
| --- | --- | ---: | --- | --- | --- | --- | --- |
| WP-00 版本锁定与接缝 PoC | 中 | **1–1.5** | 中高 | rc.3 公开事件类型、headless profile、Cordis loader | 最小插件、事件抓取、NATS 本地回放、AG-UI 最简客户端 | 目标版本裁决 | 只验证关键技术假设，不做生产 hardening |
| WP-01 canonical event 模型/schema | 中 | **1–1.5** | 高 | 04 草案、session seq/turn/step/runId | envelope、type registry、schemaVersion、兼容规则、golden fixtures | WP-00 字段清单 | 纯模型与契约工作，代码量有限但评审成本高 |
| WP-02 引擎事件接缝插件 | 中 | **1.5–3** | 中 | `session/event`、`agent/assistant-stream`、`subagent/start/end` | Cordis plugin、无损序列化、本地 IPC/WS、断连不杀引擎 | WP-00 | 不需改 loop；最大未知是运行生命周期与命令控制 |
| WP-03 C7/NATS 事件骨干 | 大 | **2.5–4** | 中 | NATS JetStream 基线设计、session seq | Stream/KV/header、单写者、cursor、回放、限额、ACL、consumer 幂等 | WP-01/02 | 新有状态组件＋权限/恢复语义，是平台侧最大包 |
| WP-04 snapshot/delta 与重连 | 中 | **1–2** | 中 | session-controller snapshot/follow 契约、sessionQuery | 轻量 snapshot store、delta fanout、重连基线、去重 | WP-03 | 不直接复用 Host-heavy controller，轻量实现 |
| WP-05a AG-UI 投影 | 中 | **1.5–2.5** | 中 | AG-UI 官方事件/状态/interrupt 规范 | RUN/TEXT/TOOL/STATE/SUBAGENT 映射、SSE transport、命令回流、过滤 | WP-01/03/04 | 协议映射本身中等；审批/恢复联调增加不确定性 |
| WP-05b REST/MCP/A2A 投影契约 | 小 | **0.5–1** | 高 | 02/04 已有任务内核与 MCP/A2A 边界 | REST SSE 投影、MCP 无状态契约、A2A 默认关闭/预留 | WP-01 | 本期不实现 A2A；只做契约与最小 REST |
| WP-06 安全过滤与 command ingress | 中 | **1–2** | 中 | 身份/策略设计、AG-UI resume | sensitivity、投影白名单、payloadRef、审批/恢复命令校验、审计 | R1/R2 最小身份策略 | 安全负向用例多，但可在平台侧完成 |
| WP-07 审计/评估/成本消费者 | 中 | **3–4** | 低中 | 同一 canonical stream、04 契约 | 三组幂等 consumer、trace/usage/eval 投影、失败重放、生产告警 | WP-03/06 | 生产可运营必需，但不阻塞最小 PoC；消费者联调与告警验证占主要工作量 |
| WP-08 ARM64/麒麟/离线/性能 hardening | 大 | **3–5** | 低 | 历史 ARM64 物料、k3s 约束 | 双架构构建、离线包、non-root、NetworkPolicy、RSS/延迟/故障测试 | WP-02～07 | 内网与真机不可用，未知最多；包含麒麟真机与干净集群复装 |
| WP-09 契约/端到端/对抗验收 | 中 | **1–2（最小）／2–3（生产）** | 中 | 现有 Vitest/测试 VM | 回放一致性、断线、子智能体、审批、泄漏、幂等测试；生产版增加故障注入与签字 | 全部最小包 | 验收范围决定工作量；生产版需独立环境与证据登记 |

### 4.1 总量口径

| 范围 | 人周区间 | 包含 | 不包含 | 置信度 |
| --- | ---: | --- | --- | --- |
| 仅 AG-UI 适配器 | **1–2** | headless projection→AG-UI、基础 SSE | canonical truth、无损回放、持久执行、子智能体完整生命周期 | 高（但不推荐） |
| 推荐路线最小验证版 | **11–20** | WP-00～06＋WP-09；canonical event、NATS 回放、snapshot/delta、AG-UI、基础安全 | 生产审计/评估/成本、ARM64 hardening、SLA | 中低 |
| 生产可运营版 | **18–30** | 最小版＋WP-07/08＋完整验收 | 多租户硬隔离、A2A 生产化、L2/NATS 高可用 | 低 |
| fork/核心重构 | **30+** | 可深度改运行生命周期与事件语义 | 仍需平台治理与真机 | 低 |

**建议排期口径**：先把 WP-00 作为独立 Gate；只有 PoC 通过后，才把 11–20 人周作为详细设计的工作量包络。18–30 与 30+ 不作为当前承诺。

---

## 5 AG-UI 投影单独评估

### 5.1 定位

AG-UI 是 Agent 后端与用户前端之间的 last-mile 交互协议，解决“前端如何理解运行、文本、工具、状态、人工介入和子智能体输出”。它**不承担**内部持久化真相源、NATS 顺序、任务内核、审计、成本、幂等、多租户隔离或故障恢复。

### 5.2 canonical event → AG-UI 映射草案

| canonical event | AG-UI 事件/行为 | 关键约束 |
| --- | --- | --- |
| `run.started` | `RUN_STARTED` | 带 threadId/runId；org/principal 不直接暴露 |
| `run.finished` | `RUN_FINISHED` | result/outcome 只暴露用户可读摘要 |
| `run.error` | `RUN_ERROR` | 内部堆栈/地址/凭据不得进入 message |
| `message.delta` | `TEXT_MESSAGE_START/CONTENT/END` 或 `TEXT_MESSAGE_CHUNK` | 由 canonical seq 决定顺序；重连去重 |
| `tool.call.start` | `TOOL_CALL_START/ARGS/END` | 参数按 sensitivity 脱敏；大参数用引用 |
| `tool.call.result` | `TOOL_CALL_RESULT` | 只给用户可读结果；内部审计不投影 |
| `state.snapshot` | `STATE_SNAPSHOT` | 首次/重连基线；必须来自 canonical fold |
| `state.delta` | `STATE_DELTA` | JSON Patch； Patch 失败可回退 snapshot |
| `approval.requested` | `RUN_FINISHED` outcome=`interrupt`＋interrupts | 原 run 以中断结束，不长期挂起前端连接 |
| `command.resume` | 新 `RUN_STARTED`＋resume 数组 | 服务端形成 canonical command/event，不能只改前端状态 |
| `subagent.spawned/completed` | `SUBAGENT_STARTED/FINISHED`＋`subagentRunId` | runId 与 canonical subagentRunId 一致；正文仍按独立 session/run |

### 5.3 前端共享状态与断线重连

- 客户端保存最后确认的 `cursor/eventId`。
- 重连先取 `STATE_SNAPSHOT/MESSAGES_SNAPSHOT`，再取 cursor 后的 delta。
- 所有事件带稳定 `runId/threadId/subagentRunId`；消费者按 eventId 幂等。
- `STATE_DELTA` 使用 JSON Patch；无法应用时重新取 snapshot。
- 断线不等于取消；是否继续运行由服务端任务状态决定，AG-UI 连接本身不拥有任务真相。

### 5.4 人工中断/恢复

- 高风险工具或外发动作产生 canonical `approval.requested`。
- AG-UI 投影以 `RUN_FINISHED(interrupt)` 通知前端。
- 用户批准/修改/拒绝后，客户端发起新 run，带 resume 数组。
- command ingress 校验 approvalId、actor、scope、content hash、过期时间；通过后写 canonical `command.accepted` 与 `run.resumed`。
- **禁止**：前端本地把状态改成 approved 后直接继续工具调用。

### 5.5 敏感过滤

- 只投影白名单事件类型；`audit.*`、`policy.*`、`usage.*` 默认不进入 AG-UI。
- 工具参数、文件路径、命令、URL、收件人、金额按 sensitivity 脱敏或引用化。
- 不投影 token、凭据、内网地址、完整路径、其他用户/组织事件。
- 过滤在 canonicalizer 之后、AG-UI encoder 之前；原始 canonical event 仍保留在受控 S2。

### 5.6 AG-UI 单独工作量

- 纯协议适配：1–2 人周。
- 含 snapshot/delta、interrupt/resume、subagentRunId、敏感过滤、契约测试：约 3–5 人周。
- 该工作量以 canonical stream 已存在为前提；**不能**用它替代事件骨干建设。

---

## 6 PoC 方案（需另行授权后执行）

### 6.1 目标

用现有 rc.3 闭包验证：

`DSH 原生事件 → 最小引擎插件 → canonical event → NATS 回放 → AG-UI 客户端`

不修改生产源码，不启动服务；本评估只提出方案。实际执行前需用户批准测试环境、临时补丁与本地 NATS。

### 6.2 前置条件

1. 负责人锁定 PoC 使用 **0.2.1-rc.3** 还是 **0.2.3-alpha.2**；不得混用。
2. 测试 VM 可用，允许加载临时 Cordis patch/plugin。
3. 本地 NATS JetStream 可启动；不得连生产 NATS。
4. 使用测试模型/测试工具，不接真实用户数据。
5. 所有临时文件放在测试目录，结束后清理。

### 6.3 最小步骤

1. **挂载接缝插件**：在 headless profile 增加一个 Cordis plugin，订阅 `session/event`、`agent/assistant-stream`、`subagent/start/end`。
2. **无损输出**：插件把原始 type/seq/time/data、attemptId/revision/turn/step、subagent runId 序列化为本地 NDJSON/WS；不使用 headless `--json` 作为唯一来源。
3. **canonicalizer**：bridge/L2 按 WP-01 草案归一，记录 eventId/schemaVersion/seq/trace/causation/sensitivity。
4. **NATS 写入**：单写者追加到 `DSH_SESSIONS` 或 PoC 专用 Stream；header KV 记录 session/owner/writer/seq。
5. **回放对比**：从 cursor 重读，核对事件数、seq、tool call/result、assistant start/chunk/end、subagent start/end。
6. **AG-UI 最简客户端**：验证 RUN_STARTED/FINISHED/ERROR、文本、工具、STATE_SNAPSHOT/DELTA、SUBAGENT_STARTED/FINISHED。
7. **断线恢复**：客户端断开再重连，验证 snapshot＋delta，无重复文本/工具状态。
8. **人工批准**：构造一个需审批的工具调用，验证 interrupt→resume→canonical command/event→原任务继续。
9. **子智能体**：主→子→孙，验证 runId、parent/root、独立 session 回放。
10. **负向安全**：敏感工具参数不进入 AG-UI；跨用户 cursor 被拒；重复投递被幂等去重。
11. **开销记录**：事件丢失/截断、顺序错误、端到端延迟 p50/p95、CPU/RSS 增量、NATS 写放大。

### 6.4 PoC 记录模板

| 指标 | 目标/建议门槛 | 实测 | 结论 |
| --- | --- | --- | --- |
| 关键事件丢失 | 0（session/tool/subagent/approval） | 未测 | — |
| seq 连续 | 100% | 未测 | — |
| 重复投递 | consumer 幂等后 0 重复状态 | 未测 | — |
| AG-UI 必需事件覆盖 | RUN/TEXT/TOOL/STATE/INTERRUPT/SUBAGENT 全覆盖 | 未测 | — |
| 断线恢复 | snapshot＋delta 成功，无重复 | 未测 | — |
| 审批回流 | 形成 canonical command/event | 未测 | — |
| 敏感过滤 | 凭据/完整参数/内部审计 0 泄漏 | 未测 | — |
| 新增延迟 | 建议 p95 <50ms（工程目标，待确认） | 未测 | — |
| 资源开销 | 建议 CPU/RSS 增量 <10%（工程目标，待确认） | 未测 | — |
| ARM64 可用 | 麒麟/鲲鹏可加载同插件 | 未测 | — |

---

## 7 Go/No-Go 标准

### 7.1 Go：满足以下全部条件，才恢复 04 详细设计

1. **版本锁定**：负责人确认单一目标版本与升级/回滚矩阵。
2. **插件可挂载**：无需启动完整 Web/Host，即可通过受支持 Cordis profile 订阅关键事件。
3. **事件完整**：session/event、assistant-stream、subagent start/end 的关键字段无缺失；headless truncation 不影响 canonical truth。
4. **顺序可恢复**：seq 连续，NATS 回放与引擎日志一致，消费者幂等有效。
5. **快照/增量可用**：断线后可从 snapshot＋delta 恢复，无需重新跑任务。
6. **AG-UI 投影达标**：必需事件、subagentRunId、interrupt/resume、敏感过滤通过。
7. **命令回流成立**：审批/恢复输入形成 canonical command/event，而非前端本地状态。
8. **运行生命周期可行**：HTTP 断连不误杀任务，或服务端明确取消并持久化；恢复语义可验证。
9. **安全边界成立**：跨用户/组织访问被拒，敏感参数不泄漏，NATS/NetworkPolicy 最小权限可落地。
10. **开销可接受**：延迟、CPU/RSS、NATS 写放大达到团队确认的工程预算。
11. **ARM64/离线可行**：插件与依赖可在鲲鹏/麒麟离线环境构建和运行。

### 7.2 条件 Go：可继续，但必须带限制

- 公开接缝可用，但 snapshot/follow 需平台侧重写：可继续，WP-04 工作量上调。
- 人工恢复需最小引擎补丁：可继续，但补丁必须上游化、有回滚与版本测试。
- AG-UI 部分事件需降级：可继续，但不得承诺完整 interrupt/resume 或 subagent 可视化。
- 仅 x86 验证通过：可继续设计，但不得进入生产交付 Gate。

### 7.3 No-Go / 改路线

- 关键 API 实际是内部实现，无法通过公开 exports/Cordis 扩展点组合。
- 必须启动完整 Web/Host 才能拿到事件，且资源/安全代价不可接受。
- assistant-stream 或 subagent lifecycle 在目标版本缺失，无法无损补齐。
- 断连后无法保持运行或恢复，且最小补丁不可接受。
- canonical event 回放与引擎日志持续不一致，seq 无法对账。
- AG-UI interrupt/resume 只能改前端状态，无法形成服务端命令/事件。
- 敏感过滤导致关键工具参数无法工作，或事件开销显著超出预算。
- ARM64/麒麟无法加载插件或依赖。

**出现 No-Go 时**：先评估“最小引擎补丁”；仍不可行才考虑 fork/核心重构，或暂缓 AG-UI 生产化，仅保留接口契约。

---

## 8 风险与未知

| 风险 | 影响 | 当前证据 | 缓解/PoC 验证 |
| --- | --- | --- | --- |
| 版本双轨 | 按错版本设计导致返工 | runtime rc.3；0.2.3 仅源码/ARM 物料 | D-12 锁版本；双版本契约测试 |
| 公共 API pre-stable | 升级破坏接缝 | 0.2.3 `AGENTS.md:7` | 版本 pin、适配层、上游贡献、契约测试 |
| headless projection 丢信息 | 事件不完整、无法回放 | README:78,162 | 不以其为 truth；直接订阅 session/event |
| session-controller Host 依赖重 | 最小插件被迫启动 Web/Host | `package.json` peerDeps；实现 inject 列表 | PoC 比较“轻量插件”与“整控制器” |
| 单次进程生命周期 | 断连即 abort，长任务不可恢复 | `runner.ts:381-487`；`http-server.ts:204-209` | 常驻 runner/进程 supervisor；最小补丁评估 |
| NATS 投递语义 | 重复、乱序、回放分叉 | 平台尚无实现 | 单写者、stream seq、eventId 幂等、cursor |
| 敏感事件泄漏 | 前端看到内部参数/审计/他人数据 | 当前无过滤 | sensitivity＋投影白名单＋负向测试 |
| ARM64/麒麟兼容 | 插件/原生依赖无法加载 | 历史仅基础环境验证 | WP-08 真机与离线构建 |
| 性能开销 | 事件复制/写放大拖慢引擎 | 未测 | PoC 记录 p95、CPU/RSS、NTPS |
| 上游可贡献性 | 自研补丁长期分叉 | 上游鼓励插件扩展 | 最小补丁、公开 issue/PR、升级指南 |
| AG-UI 规范演进 | 映射频繁返工 | 新协议、SDK 生态变化 | 版本 pin、投影层隔离、契约测试 |
| 评估/成本消费者放大 | 同一事件流被多次消费导致压力 | 未实现 | 独立 consumer group、幂等、采样、背压 |

---

## 9 证据索引与未覆盖项

### 9.1 关键证据

| 主题 | 文件/行号 |
| --- | --- |
| 当前 bridge 每轮 spawn headless、逐行透传 | `packages/engine-bridge/src/runner.ts:381-445` |
| 当前 turn HTTP/NDJSON、断连 abort | `packages/engine-bridge/src/http-server.ts:159-209` |
| 当前事件归一范围与 status 丢弃 | `packages/shared/src/engine/bridge-events.ts:26-43,108-229` |
| 当前 EngineEvent 类型 | `packages/shared/src/engine/types.ts:132-156` |
| platform-core 无 C7/NATS/AG-UI | `packages/platform-core/src/app.module.ts:13-16` |
| headless projection/截断/one-shot | `runtime/dsh/node_modules/@deepseek-ai/dsh-headless/README.md:76-82,148-162` |
| session/event 与 seq | `runtime/dsh/node_modules/@deepseek-ai/dsh-session/lib/types/index.d.ts:2-4,61,234-277` |
| snapshot/follow/assistantStream | `runtime/dsh/node_modules/@deepseek-ai/dsh-api-session-controller/lib/types/types.d.ts:482-550` |
| session-controller 公共 exports | `runtime/dsh/node_modules/@deepseek-ai/dsh-api-session-controller/package.json:2-4,16-43` |
| assistant-stream start/chunk/end | `runtime/dsh/node_modules/@deepseek-ai/dsh-agent-loop/lib/types/assistant-stream.d.ts:16-37` |
| subagent start/end＋runId | `runtime/dsh/node_modules/@deepseek-ai/dsh-subagent/lib/types/types.d.ts:74-107` |
| 0.2.3 follow 增加 activate | `.src-probe/dsh-src-0.2.3-alpha.2/packages/api/session-controller/src/types.ts:483-562` |
| 0.2.3 API pre-stable、插件优先 | `.src-probe/dsh-src-0.2.3-alpha.2/AGENTS.md:7,139-141` |
| AG-UI 官方事件/状态/中断 | https://docs.ag-ui.com/concepts/events ；https://docs.ag-ui.com/concepts/state ；https://docs.ag-ui.com/concepts/interrupts |

### 9.2 未覆盖/未验证

- 未运行任何 PoC、服务、测试、压测或集群部署。
- 未验证 rc.3 插件能否在不启动 Web/Host 的情况下挂载并输出全部关键事件。
- 未验证断连后保持运行、人工审批恢复、subagent 完整回放。
- 未验证 NATS 回放一致性、性能开销、ARM64/麒麟加载。
- 未验证 session-controller 整包直接复制的成本；本报告推荐轻量插件与平台侧重放。
- 未对 AG-UI SDK 做 ARM64/离线依赖验证。
- 人周估算基于静态证据与类似系统改造经验，不是实测工时。

---

## 10 最终建议

1. **批准先做 WP-00 PoC，不直接恢复 04 详细设计。**
2. PoC 首选 **0.2.1-rc.3＋最小 Cordis 插件**，因为它是当前 runtime；若负责人已决定升级，则在 0.2.3-alpha.2 上重跑同一 PoC。
3. 插件只负责无损暴露 `session/event`、`agent/assistant-stream`、`subagent/start/end`；canonical 化、NATS、C7、AG-UI、安全过滤全部放平台侧。
4. 若 PoC 证明公开接缝足够，按 **11–20 人周最小版**规划；生产版再评估 **18–30 人周**。
5. 若 PoC 失败，先评估最小引擎补丁；**不要直接 fork**。只有补丁也不可行，才进入 30+ 人周的核心重构或暂缓 AG-UI。

**Go/No-Go 的一句话门槛：能在目标版本上，用受支持插件无损拿到 session、assistant、tool、subagent、approval 事件，写入 NATS 后按游标完整回放，并让 AG-UI 完成断线恢复与审批回流——达到这一点，才值得继续详细设计。**

---

**（可行性评估完）**
