# B33-Room Sense 事件契约 v0（草案）

| 项 | 内容 |
|---|---|
| 状态 | 草案，待用户裁决；I14 前置项 |
| 日期 | 2026-12-09 |
| 作者口径 | B33 批次负责人 |
| 范围 | DSH 平台与 AaaS 侧（Matrix 桥 / Room Sense）事件总线契约面；只定契约，不含实施方案、代码、部署步骤与排期 |

**基线事实（已定）**：现场 NATS 2.10.29，JetStream 已开；逐消息 TTL 不可用（建流被服务端 400 拒绝），KV 仅支持桶级 TTL。既有段：`dsh.cmd.<sid>.<verb>`（命令）、`dsh.session.>`（BD34 单写手）、`dsh.org.>`、`dsh.cmdresult.<commandId>`、`dsh.cmd.dlq.<原主题>`。BD36 信封 v1 冻结：顶层 `additionalProperties:false`，`verb` 闭集 `turn/close/resume/cancel`，`type=command.<verb>`；`commandId` 生产者生成、worker 不得改写。

## 一、subject 命名空间归属

| 事项 | 结论 | 三态 | 依据 |
|---|---|---|---|
| 既有五段 | 归属不变；Room Sense 触发 turn 复用 `dsh.cmd.<sid>.turn`，`caller.kind=room-sense`，不直连桥 | 已定 | §4.3、§4.8；C07-A2 |
| 前缀约束 | AaaS 侧禁止自起 `aaas.*`/`matrix.*` 等独立前缀；新增段一律登记在 `dsh.` 命名空间下，流与消费组由平台定 | 已定（约束） | §4.3 |
| 反向请求/应答段 | 建议 `dsh.req.<sid>.<kind>`（请求）、`dsh.reqresult.<requestId>`（应答/终态）；命令面单向，反向回环双向，请求与应答分主题、不自消费 | 建议待裁决 | I14；§4.2 |
| 结果段复用 | 不并入 `dsh.cmdresult`：反向请求非命令，两 ID 分属两实体 | 建议待裁决 | §4.2 |

## 二、信封是否复用 BD36

| 事项 | 结论 | 三态 | 依据 |
|---|---|---|---|
| 复用判定 | 不复用 BD36，另立轻量反向请求信封 v0 | 已定 | 顶层冻结且 `additionalProperties:false`，反向字段无处安放；`verb`/`type` 闭集不覆盖 approval/request、user-question；命令执行与在场应答回环语义不同 |
| 共用规则 | 生产者生成唯一标识、对方不得改写；`issuedAt` UTC Z；`traceId` 透传；破坏性变更升 `schemaVersion`；新字段只进 payload | 已定 | §4.4 规则 1/2；BD36 README |
| `payload.dsh` | 不承载 seam SessionEvent，倾向不沿用 `payload.dsh` 降级规则 | 建议待裁决 | BD36 README |

## 三、sid 派生归属

| 事项 | 结论 | 三态 | 依据 |
|---|---|---|---|
| 派生口径 | sid 由 `(roomId, agentId)` 稳定确定性派生；同输入同 sid；纯函数，两侧共用口径 | 已定 | §4.8；I15 |
| 真相归属 | 建议 Room Sense 持真相（派生值与绑定记录在其侧持久化）；平台只给派生函数与只读查询，不做绑定写入 | 建议待裁决 | §4.8 与 I15「绑定表可查」有张力 |
| 绑定表落点 | 表落哪一侧、查询接口形态，未定 | 未定 | I15；存储红线 |

## 四、反向请求与应答的超时/重试语义

| 事项 | 结论 | 三态 | 依据 |
|---|---|---|---|
| 超时字段 | 沿用 `deadlineMs`；应答窗口小于所在命令 `deadlineMs`；`ack_wait=deadlineMs+30s` | 建议待裁决 | §4.5、§4.9 |
| 无人应答降级 | approval 三档：只读放行、写 fail-closed、`unavailable` fail-closed；user-question 超时回「无人应答」标记，不得伪装拒绝，落审计 | 已定 | I14；C07-B2 |
| 重投 | 不做 NAK 退避重投；建议 `max_deliver=1`，超时终态 | 建议待裁决 | §4.5、§4.9 |
| 幂等键 | 生产者生成 `requestId`（规则同 `commandId`，对方不得改写）；不用 `commandId` 充当 | 已定（规则沿用） | §4.4 规则 1 |
| 保留落地 | 保留期只走流级 `max_age` 与 KV 桶级 TTL；超时按 `issuedAt+deadlineMs` 本地判定，不依赖消息过期 | 已定 | 现场实测；§4.2 |
| 前置约束 | I14 落地前 Room Sense 仅跑 read-only 工具集，否则拖过 120s `IDLE_TIMEOUT` | 已定 | §4.8；C07-B2 |

## 五、待用户裁决

| # | 事项（一句话） | 倾向 | 不裁决的后果 |
|---|---|---|---|
| R1 | 反向请求/应答段名、流与消费组归属 | `dsh.req.>`/`dsh.reqresult.>` 平台登记 | I14 无订阅边界，双侧自起前缀风险落地 |
| R2 | 轻量信封字段集与版本 | 限 requestId/sessionId/turnId/toolCallId/kind/issuedAt/deadlineMs/producer/payload | I14、I18 消息形状无基线 |
| R3 | sid 真相归属与绑定表落点 | Room Sense 持真相，平台给派生函数 + 只读查询 | I15 不可落侧，双侧各写记录 |
| R4 | 反向请求重投策略 | `max_deliver=1`，超时不重投 | 重复投递致重复追问、重复审批 |
| R5 | user-question 应答窗口阈值 | 小于命令 deadlineMs，且不超 120s IDLE_TIMEOUT | 再次拖至 IDLE_TIMEOUT 收尾 |
| R6 | 审计落库介质 | 沿用既有流/KV 桶级 TTL，不新增 PVC | 审计无落点，撞存储红线 |
