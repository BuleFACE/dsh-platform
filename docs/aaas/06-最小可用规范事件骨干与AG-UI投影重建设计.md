# 06 最小可用规范事件骨干与 AG-UI 投影重建设计

| 项 | 内容 |
| --- | --- |
| 文档编号 | 06（AaaS 大评审材料） |
| 版本 | v1.0（第一阶段重建设计稿） |
| 日期 | 2026-11-30 |
| 定位 | 04 重设计包 **R3** 的第一阶段收窄：最小可用、架构方向正确、可评审可排期 |
| 编号说明 | 本文“重设计包 R3”不是引擎组件 R3；引擎事件出口仍称 **R11** |
| 输入 | 04 R3、05 可行性评估、当前 bridge/shared/platform-core、rc.3 闭包、0.2.3-alpha.2 源码探针（用于差异对照）；负责人于 2026-11-30 指定目标版本为 **0.2.3-alpha.3** |
| 纪律 | 只新建 06；未改 00–05、快照、源码、基线、配置或 Git；未安装依赖、启动服务、运行测试 |
| 估算口径 | 人周为工作量区间，不是交付承诺；未验证项标“待 PoC 验证” |

> **一句话：本阶段不是“加一个 AG-UI 适配器”，而是先把 DSH 原生事件变成可持久、可回放、可恢复订阅的规范事件流，再让 AG-UI 作为该事件流的前端投影。现有 OpenAI/REST SSE 链路保留，MCP/A2A 只预留接口。**

---

## 0 结论卡

| 问题 | 本阶段结论 | 置信度 |
| --- | --- | --- |
| 解决什么 | 用户发起 run 后，文本、工具、结束/错误、一个子智能体生命周期、一次人工批准/中断/恢复，可持久化、回放、断线重连 | 中 |
| 不解决什么 | 完整 Temporal 式 Durable Execution、引擎崩溃后续跑、多租户硬隔离、A2A/MCP 实现、完整评估/成本平台、L2/NATS 高可用 | 高 |
| 推荐路线 | **B：Cordis plugin／最小引擎补丁＋L2 canonical event＋NATS＋C7＋AG-UI** | 中 |
| 是否改引擎核心 | **默认不改核心、不 fork**；只加插件/配置。若运行生命周期或 interrupt/resume 无法组合，再评估最小补丁 | 中 |
| 第一道实施门 | **1–2 人周 PoC**：证明关键原生事件可无损暴露、HTTP 断连不中止、NATS 可回放、AG-UI 可恢复、审批可回流 | 高 |
| 最小内部闭环 | **11–20 人周**（测试 VM/x86，不含生产 hardening） | 中低 |
| 生产可用 | **16–26 人周**（增加 ARM64/麒麟、离线、安全与可观测 hardening） | 低 |
| 最大不确定性 | 0.2.3-alpha.3 公开 API 可组合性、常驻运行生命周期、interrupt/resume 控制、事件完整性 | 高 |

### 0.1 业务价值与故障场景

**业务价值**：用户不再需要“一直挂着页面等 Agent”。刷新浏览器、切换网络、前端崩溃后，都能从服务端事件流恢复；管理员可以回放“它到底做了什么”；后续 MCP/A2A/审计/成本都从同一事件源派生。

**要解决的故障场景**：

1. 用户刷新页面，文本重复或丢失。
2. 工具调用已经开始，但前端断开后不知道结果。
3. 主智能体派出的子智能体完成后，无法归属到父 run。
4. 高风险工具等待批准时，前端只改本地状态，服务端并未暂停。
5. 引擎进程或 bridge 重启后，会话历史只剩内存 Map，门户 404。
6. 不同协议各自维护状态，出现“AG-UI 显示完成、REST 显示运行中”的双真相。

---

## 1 目标架构与职责边界

```mermaid
flowchart TB
  subgraph L1["L1 用户界面"]
    UI["门户/AG-UI客户端"]
    OA["OpenAI兼容客户端"]
  end

  subgraph L2["L2 platform-core / engine-bridge"]
    API["Run API + Command API"]
    SUP["Run Supervisor<br/>HTTP连接与运行生命周期解耦"]
    CAN["Canonicalizer<br/>原生事件→规范信封"]
    C7["C7事件分发<br/>snapshot+delta+cursor"]
    AGUI["AG-UI投影"]
    SSE["OpenAI/REST SSE兼容投影"]
    SAFE["安全过滤/脱敏"]
    AUD["trace/audit最小消费者"]
  end

  subgraph S2["L5 S2 NATS JetStream"]
    STREAM["DSH_SESSIONS<br/>canonical events真相源"]
    KV["dsh_session_headers<br/>归属/写者/游标"]
    SNAP["snapshot投影"]
    DLQ["死信/失败事件"]
  end

  subgraph L3["L3 DSH引擎"]
    PLUG["事件接缝插件"]
    NATIVE["session/event"]
    ASTREAM["agent/assistant-stream"]
    SUB["subagent/start/end"]
    AGENT["Agent / Tool / Model"]
  end

  UI -->|RunAgentInput / resume / cancel| API
  OA -->|现有chat/completions| API
  API --> SUP
  SUP --> PLUG
  PLUG --> NATIVE
  PLUG --> ASTREAM
  PLUG --> SUB
  NATIVE --> CAN
  ASTREAM --> CAN
  SUB --> CAN
  CAN --> SAFE
  SAFE --> STREAM
  STREAM --> C7
  KV --> C7
  SNAP --> C7
  STREAM --> DLQ
  C7 --> AGUI --> UI
  C7 --> SSE --> OA
  STREAM --> AUD
```

### 1.1 职责边界

| 组件 | 负责 | 明确不负责 |
| --- | --- | --- |
| L1 AG-UI 客户端 | 展示、本地交互、保存 cursor、提交 resume/cancel | 不持有任务真相；不自行判定审批通过 |
| L2 Run API/Command API | 身份、org 校验、run 创建、命令校验、幂等 | 不直接执行工具 |
| Run Supervisor | 引擎进程/会话生命周期、断连不中止、显式取消 | 不把 HTTP close 当 cancel |
| 引擎接缝插件 | 无损暴露 session/event、assistant-stream、subagent lifecycle | 不懂 org/租户；不写 NATS；不做 AG-UI |
| Canonicalizer | 原生事件→统一 envelope、sourceSeq 保留、schema 校验 | 不创造业务状态；不修改工具结果 |
| C7 | 实时扇出、snapshot＋delta、cursor、消费者幂等 | **不落盘、不写 JetStream、不作为历史真相** |
| NATS JetStream | canonical event 持久化、顺序、回放、保留、ACL | 不负责前端协议 |
| AG-UI 投影 | canonical→AG-UI、RunAgentInput 命令入口 | 不承担内部持久化、审计、成本、多租户 |
| OpenAI/REST SSE 投影 | 保持现有兼容出口 | 不创建第二事件源 |
| 安全过滤 | org/principal、sensitivity、脱敏、payloadRef | 不修改原始受控 canonical event |
| trace/audit consumer | 最小链路追踪与审计引用 | 本阶段不建完整评估/成本平台 |

### 1.2 不可变约束

- 五层架构不变；新增件落 L2/L5，不新增架构层。
- 引擎不认识用户、引擎无状态；uid/org 只在平台侧。
- NATS 是 canonical event 唯一真相源；C7、AG-UI、REST SSE 都是投影。
- 任何投影不得创造新的领域真相，不得出现“只有适配器知道”的状态。
- 保留现有 OpenAI/REST SSE 兼容链路；MCP/A2A 只预留投影接口。
- 本阶段不宣称完整 Durable Execution；引擎崩溃后的任务续跑是否为能力，取决于原生控制接缝 PoC。

---

## 2 Canonical Event Envelope

### 2.1 字段定义

| 字段 | 类型 | 必填 | 语义 | 来源/约束 |
| --- | --- | --- | --- | --- |
| `eventId` | ULID | 是 | 全局唯一事件 ID | canonicalizer 生成；NATS Msg-Id 使用 |
| `schemaVersion` | string | 是 | envelope＋payload 契约版本 | schema registry；首版 `1.0` |
| `type` | enum | 是 | 规范事件类型 | §3 最小事件集 |
| `occurredAt` | RFC3339 | 是 | 引擎/命令实际发生时间 | producer |
| `recordedAt` | RFC3339 | 是 | NATS 入库时间 | S2 |
| `sessionId` | string | 是 | 会话 ID | C1 |
| `threadId` | string | 否 | 前端线程 ID | AG-UI/门户映射 |
| `taskId` | string | 否 | 任务 ID | C1/task kernel；本阶段可等于 runId |
| `runId` | string | 是 | 一次运行 ID | Run Supervisor |
| `turnId` | string | 否 | 引擎 turn 标识/序号 | session 事件 |
| `stepId` | string | 否 | 引擎 step 标识/序号 | session 事件 |
| `orgId` | string | 条件 | 组织边界 | 身份断言；owner-only 阶段可空 |
| `principal` | object | 是 | `{type,id}`，不携带 token | 身份断言 |
| `sequence` | int64 | 是 | canonical stream 内从 0 连续 | S2 单写者分配 |
| `sourceSeq` | int64 | 否 | 引擎 session seq | 原生事件保留，用于对账 |
| `traceId` | string | 是 | 全链路 ID | 入口生成/透传 |
| `causationId` | string | 否 | 触发本事件的上游 eventId/commandId | producer |
| `causationType` | enum | 否 | `event/command/user/system` | producer |
| `subagentRunId` | string | 否 | 子智能体 run 归属 | subagent start/end |
| `parentSessionId/rootSessionId` | string | 否 | 子会话树 | 引擎/平台 |
| `sensitivity` | enum | 是 | `public/internal/sensitive/restricted` | canonicalizer 初判，投影可收紧 |
| `payloadRef` | string | 否 | 大载荷/敏感载荷引用 | payload store；不在 envelope 内嵌 |
| `payloadInline` | object | 否 | 小型白名单载荷 | 受限大小 |
| `idempotencyKey` | string | 否 | 命令/副作用幂等 | caller/tool gateway |
| `producer` | string | 是 | 事件生产者 | engine/bridge/platform |
| `writerEpoch` | int64 | 是 | 单写者 fencing | C1 租约 |
| `prevEventHash` | string | 否 | 完整性链 | S2 可选 |

### 2.2 单写者与顺序保证

1. C1 在创建 run 时分配 `writerEpoch` 并写 `dsh_session_headers`。
2. 同一 session 同时只有一个有效 writer；接管时 epoch 递增，旧 writer 发布被 NATS 权限或 header CAS 拒绝。
3. canonicalizer 保留 `sourceSeq`，S2 单写者分配 canonical `sequence`；两者不得混用。
4. `sequence` 从 0 连续；发现缺号进入 `SESSION_SEQ_GAP`，禁止跳号继续。
5. NATS `Msg-Id=eventId` 去重；消费者仍按 `eventId` 幂等。
6. 投影只能读流；不得反向修改 canonical event。

---

## 3 事件分类与最小事件集

| canonical event | 来源 | 本阶段必需 | 默认敏感级 | AG-UI 主要映射 |
| --- | --- | --- | --- | --- |
| `run.started` | Run Supervisor | 是 | internal | `RUN_STARTED` |
| `run.finished` | 引擎/Supervisor | 是 | internal | `RUN_FINISHED` |
| `run.error` | 引擎/桥 | 是 | sensitive | `RUN_ERROR` |
| `run.cancel.requested/accepted` | Command API | 是 | internal | `RUN_FINISHED(outcome=cancelled)` |
| `step.started/finished` | session 事件 | 建议 | internal | `STEP_STARTED/FINISHED` 或 ACTIVITY |
| `text.delta` | assistant-stream/session commit | 是 | sensitive | `TEXT_MESSAGE_*` |
| `thinking.delta` | assistant-stream | 可选，默认关闭 | restricted | 不投影或显式开关 |
| `tool.call.started` | session `tool/call` | 是 | sensitive | `TOOL_CALL_START/ARGS/END` |
| `tool.call.finished` | session `tool/result` | 是 | sensitive | `TOOL_CALL_RESULT` |
| `approval.requested` | 工具网关/审批服务 | 是 | sensitive | `RUN_FINISHED(interrupt)` |
| `approval.resolved` | Command API | 是 | sensitive | 新 run＋resume |
| `state.snapshot` | C7 fold | 是 | internal | `STATE_SNAPSHOT` |
| `state.delta` | C7 fold | 是 | internal | `STATE_DELTA` |
| `subagent.started` | `subagent/start` | 是 | internal | `SUBAGENT_STARTED` |
| `subagent.completed` | `subagent/end` | 是 | sensitive | `SUBAGENT_FINISHED` |
| `usage.recorded` | 模型/工具计量 | 预留 | internal | 不投影；供后续成本 |
| `command.accepted/rejected` | Command API | 是 | internal | 不直接投影；触发后续 run 事件 |
| `artifact.created` | 交付/工具 | 可选 | sensitive | 前端卡片/链接 |

### 3.1 最小闭环事件序列

```text
run.started
  → step.started
  → text.delta*
  → tool.call.started
  → approval.requested（高风险工具）
  → run.finished(outcome=interrupt)
  → [用户提交 resume]
  → command.accepted
  → run.started(resume)
  → tool.call.finished
  → subagent.started
  → subagent.completed
  → text.delta*
  → run.finished
```

---

## 4 NATS JetStream 最小设计

### 4.1 Stream 与 Subject

| 对象 | 设计 | 说明 |
| --- | --- | --- |
| Stream | `DSH_SESSIONS` | canonical event 唯一真相源 |
| 事件 subject | `dsh.session.<sessionId>.event` | 每 session 有序追加 |
| 快照 subject | `dsh.session.<sessionId>.snapshot` | snapshot 也作为 canonical 事件保存，或写 KV 投影 |
| 死信 subject | `dsh.session.<sessionId>.dead` | canonicalization/consumer 永久失败 |
| Header KV | `dsh_session_headers` | owner/org/run/writer/lastSeq/lease/cursor |
| Snapshot KV | `dsh_session_snapshots` | 最新 snapshot＋eventId/cursor，可重建 |
| 存储 | file＋PVC | 基线单节点；本阶段接受单点 |
| 保留 | 默认沿用 365d/20GB/discard old，但增加水位告警 | PoC 用短保留；生产前确认 |

### 4.2 投递与幂等

- 生产语义：**至少一次投递**，不承诺 exactly-once。
- 写入：`Msg-Id=eventId`，JetStream 去重窗口按配置保留。
- 消费：durable consumer／ephemeral ordered consumer；`ack/nak`、`maxAckPending`、退避重试。
- 幂等：消费者以 `eventId` 或 `(streamId,sequence)` 去重。
- 乱序：按 `sequence` 重排缓冲；缺号请求快照或进入损坏分支。
- 永久失败：进 `dead` subject，记录 errorCode/attempts/lastError，可人工重放。

### 4.3 C7 snapshot＋delta

1. 客户端携带最后 `cursor/eventId` 连接。
2. C7 从 `dsh_session_snapshots` 读取最近 snapshot。
3. 从 cursor 后读取 delta；客户端按 eventId 去重。
4. 实时阶段使用 ordered consumer 持续接收。
5. C7 只保存进程内投影缓存；重启后从 NATS 重建。
6. **C7 不写 JetStream，不承担历史真相。**

### 4.4 ACL 与租户边界

- 引擎接缝账号只能 publish 当前 Pod/session 的 subject。
- C7/投影账号只能 consume 授权 subject。
- platform-core 管理账号最小权限。
- `orgId/principal` 在应用层强制过滤；NATS subject 本期仍以 sessionId 为主，不把 user 写入 subject。
- 跨组织订阅/读取返回拒绝并审计。

---

## 5 引擎事件接缝与 Bridge 生命周期

### 5.1 三条路线

| 路线 | 引擎改动 | 能实现 | 代价/风险 | 结论 |
| --- | --- | --- | --- | --- |
| A 仅 headless `--json` | 无 | 基础文本/工具兼容 | 8KiB/32KiB 截断、commit 后投影、事件遗漏、一次进程一任务 | **仅保留 legacy，不作为 canonical 源** |
| **B Cordis plugin／最小补丁** | 插件/配置；必要时小补丁 | session/event、assistant-stream、subagent lifecycle、冷读/快照 | API pre-stable、生命周期需 PoC | **推荐** |
| C fork/核心重构 | 改 loop/controller/核心 | 可完全定制 | 30+ 人周、升级/ARM64/离线维护风险 | **最后选项** |

### 5.2 推荐 B 的最小接缝

**引擎侧插件职责**：

- 订阅 `session/event`，原样输出 type/seq/time/data。
- 订阅 `agent/assistant-stream`，输出 start/chunk/end、attemptId、revision、turn、step。
- 订阅 `subagent/start/end`，输出 runId/provider/id/local/stopReason。
- 订阅 session created/disposed、control/cancel 相关公开事件（若存在）。
- 通过本地 IPC/WS/NDJSON 交给 bridge；不直接写 NATS。
- 不读取 uid/org/token，不修改工具结果，不做协议投影。

**现有证据**：

- `runtime/dsh/node_modules/@deepseek-ai/dsh-session/lib/types/index.d.ts:2-4,61,234-277`：append-only log、`session/event`、seq。
- `runtime/dsh/node_modules/@deepseek-ai/dsh-agent-loop/lib/types/assistant-stream.d.ts:16-37`：attemptId/revision/turn/step/start/push/settle。
- `runtime/dsh/node_modules/@deepseek-ai/dsh-subagent/lib/types/types.d.ts:74-107`：subagent start/end＋runId。
- `runtime/dsh/node_modules/@deepseek-ai/dsh-api-session-controller/lib/types/types.d.ts:482-550`：snapshot/follow/cursor/assistantStream 契约。
- `runtime/dsh/node_modules/@deepseek-ai/dsh-api-session-controller/package.json:2-4,16-43`：公开 exports，但 Host 依赖较重。
- `.src-probe/dsh-src-0.2.3-alpha.2/AGENTS.md:7,139-141`：API pre-stable；model-visible 必须入 session log；插件优先，不改 loop。

**待 PoC 验证**：

- 插件能否在不启动完整 Web/Host 的情况下挂载。
- 是否能保持引擎进程常驻直到 run 终态。
- 是否可暴露 interrupt/resume/cancel 命令。
- 关键事件是否无丢失、无截断。

### 5.3 Bridge 与 HTTP 断连解耦

当前 `http-server.ts:204-209` 在响应 close 时调用 `abortSession`，必须改变。

目标流程：

1. `POST /v1/runs` 创建 run，返回 `runId`，不绑定单一 HTTP 连接。
2. Run Supervisor 启动/复用引擎 worker，worker 生命周期由 run 状态与 idle TTL 管理。
3. `GET /v1/runs/{runId}/events` 只建立订阅；客户端断开不取消 run。
4. `POST /v1/runs/{runId}/cancel` 才显式取消。
5. bridge 重启后从 NATS header/event 重建订阅；引擎是否可 resume 由原生能力决定。
6. legacy `/v1/chat/completions` 保持兼容；内部可切换到同一 canonical stream，也可暂留旧路径。

**限制声明**：若引擎进程崩溃后无法从 checkpoint 恢复工具执行，本阶段只能保证“事件不丢、历史可回放、订阅可恢复”，**不能宣称任务续跑**。完整 Durable Execution 留待后续触发条件。

---

## 6 AG-UI 投影设计

### 6.1 端点契约

| 端点 | 输入 | 输出 | 说明 |
| --- | --- | --- | --- |
| `POST /ag-ui/runs` | RunAgentInput、threadId、Idempotency-Key、traceId | runId、event cursor | 创建 run |
| `GET /ag-ui/runs/{runId}/events` | cursor、Last-Event-ID | AG-UI SSE 事件流 | snapshot＋delta |
| `POST /ag-ui/runs/{runId}/resume` | approvalId、decision、modified input?、resume[]、Idempotency-Key | 新 runId/commandId | 形成 canonical command/event |
| `POST /ag-ui/runs/{runId}/cancel` | reason、Idempotency-Key | commandId | 显式取消 |

### 6.2 事件映射

| canonical | AG-UI | 规则 |
| --- | --- | --- |
| `run.started` | `RUN_STARTED` | runId/threadId 稳定 |
| `run.finished` | `RUN_FINISHED` | result 只给用户可读摘要 |
| `run.error` | `RUN_ERROR` | 不回显堆栈/内网地址/凭据 |
| `step.started/finished` | `STEP_STARTED/FINISHED` 或 ACTIVITY | 取决于客户端协议版本 |
| `text.delta` | `TEXT_MESSAGE_START/CONTENT/END/CHUNK` | sequence 排序；重连去重 |
| `thinking.delta` | 默认不投影 | 显式开关＋restricted |
| `tool.call.started` | `TOOL_CALL_START/ARGS/END` | 参数脱敏/引用化 |
| `tool.call.finished` | `TOOL_CALL_RESULT` | callId 关联；大结果用引用 |
| `state.snapshot/delta` | `STATE_SNAPSHOT/STATE_DELTA` | JSON Patch；失败回退 snapshot |
| `approval.requested` | `RUN_FINISHED(outcome=interrupt)` | interrupts 列表 |
| `approval.resolved` | 新 `RUN_STARTED`＋resume | 必须来自服务端 command |
| `subagent.started/completed` | `SUBAGENT_STARTED/FINISHED` | `subagentRunId` 与 canonical 一致 |
| `usage.recorded` | 不投影 | 仅供内部成本 |

### 6.3 前端共享状态

- 状态由 canonical fold 产生，AG-UI 只传输 snapshot/delta。
- 客户端保存 `cursor/eventId`；重连先 snapshot 再 delta。
- 工具调用以 `toolCallId` 关联开始与结果。
- 子智能体以 `subagentRunId` 归属父 run。
- 人工批准/恢复通过 command API 回流；禁止前端本地直接放行工具。

### 6.4 断线恢复

1. 客户端断开只关闭 SSE，不取消 run。
2. 重连携带 cursor；C7 返回最新 snapshot＋cursor 后 delta。
3. 客户端按 eventId 去重；缺号时重新拉 snapshot。
4. 服务端 run 继续 producing events；恢复订阅不等同于恢复任务执行。

---

## 7 安全与治理

| 控制 | 设计 |
| --- | --- |
| org/principal 过滤 | C1 与每个投影入口校验；跨组织返回拒绝并审计 |
| sensitivity | public/internal/sensitive/restricted；投影只能收紧不能放宽 |
| 工具参数 | envelope 只存 hash/摘要；原始参数放 payloadRef，ACL 控制 |
| 工具结果 | 默认截断/脱敏；大结果引用化；不自动执行 |
| prompt | 完整内部 system prompt 不进入 canonical event；如确需审计，restricted＋payloadRef |
| 凭据 | token/key/secret 禁止入事件、日志、AG-UI、错误体 |
| 审计关联 | 事件带 `traceId/auditRef`；审计消费者只写引用，不复制正文 |
| payloadRef | 受控对象存储/Gitea/内网存储；短 TTL 签名 URL；不暴露 scratch 路径 |
| 命令幂等 | resume/cancel/approval 必须 Idempotency-Key；重复请求返回原 command |
| 审批安全 | approvalId＋actor＋scope＋content hash＋过期时间校验；禁止自批/越权 |

---

## 8 可观测性与最小消费者

### 8.1 指标

- `dsh_events_appended_total{type,sensitivity}`
- `dsh_event_append_lag_seconds`
- `dsh_projection_lag_seconds{projection}`
- `dsh_projection_duplicates_total`
- `dsh_nats_consumer_backlog`
- `dsh_replay_duration_seconds`
- `dsh_seq_gap_total`
- `dsh_dead_letter_total`
- `dsh_agui_reconnect_total`

### 8.2 最小消费者

| 消费者 | 本阶段职责 | 不做 |
| --- | --- | --- |
| C7 | 实时 snapshot/delta 投影 | 不持久化 |
| trace/audit | 记录 eventId/traceId/action/decision/auditRef | 不复制完整正文 |
| usage | 预留 token/工具时长归因 | 不做完整成本看板 |
| session tree | 记录 subagentRunId/parent/root/lastSeq | 不做完整组织/权限模型 |

### 8.3 告警

- seq 缺号、dead letter、consumer backlog 超阈值、投影延迟超阈值、NATS 磁盘水位、敏感字段命中。
- 告警通道接入沿用平台现有机制；本阶段不新建完整值班平台。

---

## 9 工作包分解与人周

> 人周为净工作量，不是日历周期；包间有重叠。置信度：高＝证据直接；中＝待 PoC；低＝依赖真机/上游演进。

| 包 | 小/中/大 | 人周 | 置信度 | 复用项 | 新增项 | 依赖 |
| --- | --- | ---: | --- | --- | --- | --- |
| WP-01 版本/API PoC | 中 | **1–2** | 中高 | 0.2.3-alpha.3 官方 tag/源码、Cordis loader | 最小插件、NATS 回放、AG-UI 最简客户端 | 版本锁定＋Node 版本预检 |
| WP-02 canonical event 契约 | 中 | **1–1.5** | 高 | 04/05 envelope 草案、session seq | schema registry、事件集、golden fixtures | WP-01 字段确认 |
| WP-03 引擎接缝插件 | 中 | **1.5–3** | 中 | session/event、assistant-stream、subagent lifecycle | 无损输出、IPC/WS、schema 映射 | WP-01 |
| WP-04 Bridge 生命周期解耦 | 中 | **1–2** | 中 | 现有 runner/http-server | Run Supervisor、断连不取消、显式 cancel、重建 | WP-03 |
| WP-05 C7/NATS 骨干 | 大 | **2.5–4** | 中 | NATS 基线、session seq | Stream/KV/ACL/单写者/cursor/ack/nak/DLQ | WP-02/03 |
| WP-06 snapshot/replay | 中 | **1–2** | 中 | session-controller follow 契约、sessionQuery | 轻量 snapshot fold、delta、重连去重 | WP-05 |
| WP-07 AG-UI 投影 | 中 | **1.5–2.5** | 中 | AG-UI 官方事件/状态/interrupt 规范 | RUN/STEP/TEXT/TOOL/STATE/SUBAGENT、命令回流 | WP-05/06 |
| WP-08 安全过滤 | 中 | **1–2** | 中 | 身份/策略最小设计 | sensitivity、payloadRef、脱敏、负向用例 | WP-02/07 |
| WP-09 兼容投影 | 小 | **0.5–1** | 高 | 现有 OpenAI facade/SSE | canonical→OpenAI/REST SSE 适配、回归 | WP-05 |
| WP-10 测试与 ARM64 验证 | 大 | **1.5–3** | 低 | 现有 Vitest、测试 VM、历史 ARM64 物料 | 契约/E2E/对抗、麒麟/离线、性能 | WP-03～09 |

### 9.1 两档总量

| 档位 | 人周 | 包含 | 不包含 | 置信度 |
| --- | ---: | --- | --- | --- |
| 最小内部闭环 | **11–20** | WP-01～09＋x86 契约/E2E；canonical event、NATS 回放、snapshot/delta、AG-UI、兼容出口 | ARM64/麒麟、完整安全 hardening、生产告警、SLA | 中低 |
| 生产可用 | **16–26** | 最小闭环＋WP-10＋安全/可观测 hardening | 完整 Durable Execution、A2A/MCP 实现、多租户硬隔离、NATS/L2 HA | 低 |

**说明**：若 WP-01 证明需要最小引擎补丁，WP-03/WP-04 各增加约 1–2 人周；若需 fork，则不在本档估算内，转入 30+ 人周路线。

---

## 10 迁移与回滚

### 10.1 模式开关

- `event_backend.mode = legacy | shadow | canonical`
- `agui.enabled = false | true`
- `run_supervisor.detach_http = false | true`
- `nats.consumer_mode = per_session | shared`（PoC 默认 per_session）

### 10.2 迁移步骤

1. **legacy**：现有 headless/OpenAI 链路不变。
2. **shadow**：新插件向独立 PoC Stream 输出 canonical event；与 legacy 事件只读对比，不双写同一真相。
3. **canonical 新会话**：新 run 只写 NATS；legacy 会话继续旧路径。
4. **C7/AG-UI 灰度**：按用户/会话开关；先内部用户，再扩大。
5. **兼容出口切流**：OpenAI/REST SSE 从 canonical stream 读取；旧会话仍可回退 legacy。
6. **生产 hardening**：ARM64、离线、安全过滤、告警、恢复演练通过后再开生产流量。

### 10.3 对账与切流条件

- 事件数、sourceSeq、canonical sequence、tool call/result、subagent start/end 对账通过。
- 关键事件丢失 0；seq 连续；重复投递幂等后 0 重复状态。
- AG-UI 与 REST SSE 对同一 run 的终态一致。
- 断线重连无重复文本；审批命令可回流。
- 旧接口回归通过。

### 10.4 回滚

- 关闭 `agui.enabled`，保留 NATS 事件只读。
- `event_backend.mode=legacy` 恢复旧读路径；新数据不删、不反向同步。
- `run_supervisor.detach_http=false` 仅在确认不会误杀在途任务时使用；否则保持 run 常驻，仅关闭新订阅。
- 回滚不删除审计、NATS 事件或 snapshot；记录数据丢失窗口与影响范围。

**禁止**：同一会话同时向 JSONL 与 NATS 双写为在线真相；禁止 C7 反向写事件；禁止投影适配器保存唯一业务状态。

---

## 11 PoC 与 Go/No-Go

### 11.1 PoC 范围（1–2 人周）

1. 锁定负责人指定的 **0.2.3-alpha.3** 单一版本。先验证 Node.js 满足 `^24.22.3 || >=26.13.1`，并以官方 tag 源码核实事件接缝。
2. 挂载最小 Cordis 插件，订阅 session/event、assistant-stream、subagent start/end。
3. 输出到 bridge，生成 canonical event。
4. 写本地 NATS，按 cursor 回放。
5. 用最简 AG-UI 客户端验证文本、工具、状态、子智能体。
6. 断开 HTTP/SSE，验证 run 不中止、重连 snapshot＋delta。
7. 构造一个高风险工具审批，验证 interrupt→resume→command/event→继续。
8. 记录丢失字段、截断、顺序、延迟、CPU/RSS、NATS 写放大。
9. 验证敏感参数不进入 AG-UI，跨用户 cursor 被拒。

### 11.2 Go 条件

- 插件无需完整 Web/Host 即可挂载。
- 关键事件无丢失，sourceSeq 可对账。
- assistant-stream 逐 token 可用；subagent runId 可映射。
- HTTP 断连不中止 run；显式 cancel 可用。
- NATS 回放一致，消费者幂等有效。
- AG-UI 必需事件、snapshot/delta、interrupt/resume 通过。
- 审批/恢复形成 canonical command/event。
- 敏感过滤与 org/principal 过滤通过。
- 开销达到团队确认的工程预算。

### 11.3 No-Go / 改路线

- 必须启动完整 Web/Host 才能拿到事件，且代价不可接受。
- 关键 API 不可组合或事件字段缺失。
- 断连后无法保持运行，最小补丁也不可行。
- 审批只能改前端状态，无法形成服务端命令。
- NATS 回放与引擎日志持续不一致。
- ARM64/麒麟无法加载插件或依赖。

**No-Go 时**：先评估最小引擎补丁；仍不可行才考虑升级版本或 fork/核心重构，或暂缓 AG-UI 生产化。

---

## 12 验收矩阵

| ID | 验收项 | 可观察结果 | 类型 |
| --- | --- | --- | --- |
| AV-01 | 事件标识 | 每个事件有唯一 eventId；同一 run 回放 eventId 不变 | 契约/E2E |
| AV-02 | 顺序连续 | canonical sequence 从 0 连续；缺号进入损坏分支 | 契约/E2E |
| AV-03 | 单写者 | 旧 writerEpoch 发布被拒；不出现双写 | 对抗 |
| AV-04 | 文本恢复 | 断线重连后文本不重复、不丢失；snapshot＋delta 一致 | E2E |
| AV-05 | 工具关联 | tool call/result 通过 toolCallId 关联；失败结果可见 | E2E |
| AV-06 | 运行终态 | AG-UI 与 REST SSE 对同一 run 的 finished/error/cancel 一致 | E2E |
| AV-07 | 子智能体 | start/end 成对，subagentRunId 归属正确，父 run 可查 | E2E |
| AV-08 | 人工审批 | 未审批工具被阻断；resume 形成 command/event；原任务可继续 | E2E/对抗 |
| AV-09 | 敏感过滤 | token/key/完整内部 prompt/未授权工具参数不出现在 AG-UI | 对抗 |
| AV-10 | 租户过滤 | 跨 org/principal cursor 与订阅被拒并审计 | 对抗 |
| AV-11 | 旧接口回归 | 现有 `/v1/chat/completions` 与 OpenAI 兼容客户端行为不退化 | 回归 |
| AV-12 | NATS 恢复 | NATS 重启后事件可按 cursor 回放；C7 从 NATS 重建 | 故障注入 |
| AV-13 | 性能 | 记录 p50/p95 延迟、CPU/RSS 增量、consumer backlog、写放大 | 性能 |
| AV-14 | ARM64/离线 | 麒麟/鲲鹏加载插件、NATS、AG-UI 投影；离线物料可复装 | 真机 |

---

## 13 风险、未决与负责人拍板项

### 13.1 风险与默认建议

| 风险/未决 | 默认建议 | 触发后动作 |
| --- | --- | --- |
| 0.2.3-alpha.3 版本与 Node 预检 | **按负责人决定锁定 0.2.3-alpha.3** | Node 低于 24.22.3 或 26.13.1 时先升级运行时；API 缺关键能力时再评估最小补丁，不回退 rc.3 |
| 闭包 API pre-stable | 版本 pin＋适配层＋契约测试 | 上游破坏变更时只改适配层 |
| 引擎 interrupt/resume | 先验证公开 control/session-controller；不默认支持 | 不可组合则提最小补丁；仍不可行暂缓该场景 |
| NATS 单点 | 本阶段接受单节点＋PVC＋备份，不宣称 HA | 可用性目标明确时再评估集群 |
| ARM64/麒麟 | 生产门前必须真机验证 | 不可加载则阻断生产发布 |
| 事件截断 | 不用 headless projection 作 truth；原始事件走插件 | 插件仍截断则改 transport/payloadRef |
| schema 演进 | minor 加法、major 新 Stream/类型、golden 回归 | 不兼容时停止旧 consumer |
| 敏感字段 | 默认拒绝/脱敏；payloadRef ACL | 泄漏事件按安全事件处置 |
| 旧接口兼容 | 保留 legacy 路径与回归套件 | 切流失败立即回退 legacy |

### 13.2 需要负责人拍板的 5 个决定

1. **目标版本（已拍板）**：本期锁定 **0.2.3-alpha.3**。官方最新 RC 仍为 0.2.2-rc.5；本期不再使用 rc.3 作为实现基线。
2. **引擎生命周期边界**：是否接受“本阶段只保证事件持久/回放/订阅恢复，不保证引擎崩溃后任务续跑”？建议接受，并在产品文案明确。
3. **人工审批范围**：第一阶段是否只覆盖一个高风险工具场景？建议是，不扩展全部动作审批。
4. **NATS 单点策略**：是否接受本阶段单节点＋备份，不建集群？建议接受，RTO/RPO 与恢复演练作为生产门。
5. **敏感事件策略**：thinking、完整工具参数、内部 prompt 是否默认不进入 AG-UI？建议默认不投影，原始内容仅受控 canonical/payloadRef。

---

## 14 最终实施顺序

1. **G0 版本与边界拍板**：锁定版本、接受“不保证崩溃续跑”、确定审批样例与敏感策略。
2. **G1 PoC**：1–2 人周验证插件、事件、NATS、AG-UI、断连、审批。
3. **G2 最小内部闭环**：WP-02～09，测试 VM/x86 完成 11–20 人周包络。
4. **G3 生产可用**：WP-10＋安全/可观测 hardening，完成 16–26 人周包络。
5. **G4 后续扩展**：Durable Execution、MCP/A2A、完整成本/评估、多租户硬隔离，按触发条件另立方案。

**本阶段的完成定义**：同一 run 的原生事件可持久化为 canonical event，按 cursor 完整回放；AG-UI 可恢复文本、工具、状态、子智能体与一次人工审批；现有 OpenAI/REST SSE 不回归；敏感信息不泄漏。达到这些，才称为“最小可用规范事件骨干＋AG-UI 投影”，而不是“加了适配器”。

---

**（第一阶段重建设计完）**
