# dsh-api 现有封装 vs 引擎适配器契约 v0 —— 差距对照表

> 参考物：`D:\DoubaoRepo\DSH产品化\dsh-api`（只读，未修改）。已通过其 `docs/openapi.json`、`app/api/invoke.py`、`README.md` 取证。
> 结论先行：**dsh-api 是"能力调用层"（capability RPC），不是"会话层"**。它能验证 DSH 可被 headless 驱动，但其抽象与 v2 需要的"会话/多轮/工具"契约存在结构性差距。

## 1. dsh-api 的既有能力（实测端点清单）

```
/api/v1/healthz                              [GET]
/api/v1/readyz                               [GET]
/api/v1/auth/token                           [POST]  短期令牌签发（浏览器场景）
/api/v1/capabilities/{cap_id}/invoke         [POST]  同步调用
/api/v1/capabilities/{cap_id}/invoke-async    [POST]  202 + 幂等键
/api/v1/capabilities/{cap_id}/stream         [GET]   SSE
/api/v1/tasks/{task_id}                      [GET]   异步任务状态
/api/v1/admin/service-accounts|capabilities|invocations|audit-events [GET]
```

模型：**一个 Capability = 固定 prompt 模板 + 固定插件链 + 输入/输出 JSON Schema + 超时策略**；worker 无状态、按队列弹性伸缩；每次调用产生独立任务记录。

## 2. 五类原语逐项对照

| 原语 | dsh-api 现状 | 差距等级 | 需要补什么 | 语义差异（要小心的地方） |
|---|---|---|---|---|
| **session.open** | **无会话对象**。一次 `invoke` 就是一次独立无状态任务，任务结束即销毁 | 🔴 结构性 | 新增会话容器：暖池槽位绑定 / 会话 Pod 拉起；DSH 侧需暴露 session 生命周期 | dsh-api 的 `capability` ≈ 平台侧"Agent 模板"，可复用为 `SessionOpenRequest` 的初始化参数；但"会话"必须由平台引入 |
| **session.close** | 无 | 🔴 结构性 | 新增回收：释放暖池槽位、Pod 缩容、写会话终态 | 需定义"隐式关闭"（idle TTL）与"显式关闭"（用户结束）两种 reason，避免资源泄漏 |
| **stream** | 有 SSE：`GET /capabilities/{id}/stream`，事件为 `delta`/`done`/`error` | 🟡 语义不同 | 改为 `POST + messages[]`（长 prompt 与多轮上下文不能塞 query）；引入 `turnId`；补 `usage` | GET + query 传参在内网长 prompt 场景下不可用（URL 长度上限、敏感内容进日志）；且无"轮次"概念 |
| **tool-call** | **插件链在 capability 上固定绑定**，调用方无法按轮次选择工具；引擎不会向调用方回传"我要调工具"事件 | 🔴 结构性 | 支持按 turn 注入 `tools[]`；把 `tool.call` / `tool.result` 提升为一等事件；平台侧可代执行并回填 | dsh-api 是"模板决定调什么工具"，v2 需要"模型在轮内决定调什么工具"——这是 Agent 化与 RPC 化的分界 |
| **event** | 仅有 SSE 文本事件三类 | 🟡 需扩展 | 补 `session.opened` / `session.closed`；错误事件补 `code` + `retryable`；`stream.done` 补 `finishReason`/`usage` | 调度器要靠 `retryable` 决定"重试同一 Pod"还是"重建会话"，不能靠猜 |

## 3. 非原语维度差距

| 维度 | dsh-api | v2 需要 | 处理建议 |
|---|---|---|---|
| 认证 | 服务账户 + API Key，浏览器用短期 token | 平台⇄引擎是**服务间**调用（多租户下还要求按租户隔离） | 适配器支持从 secret 引用注入凭据；禁止把 key 写进 `*.yaml` 明文 |
| 幂等 | `invoke-async` 有幂等键 | 会话模式下按 `turnId` 幂等（客户端重连重发很常见） | 契约加 `turnId` 幂等语义，落四库"会话库" |
| 多轮上下文 | 无状态：每次调用自带完整输入 | 会话必须持有上下文（否则每轮重传历史，成本爆炸） | 上下文归属要在 Phase 1 定：引擎内 or 平台会话库；建议引擎内，平台只存摘要与审计 |
| 输出形态 | 强制 JSON Schema 结构化输出 | 对话是自由文本流；但"任务中心"仍要结构化结果 | 两种模式并存：capability ≈ 结构化任务，session ≈ 对话；不强行统一 |
| 审计 | `invocations` / `audit-events` 全量 | 需按 `sessionId + turnId` 关联，且要能回溯到具体 Pod | 四库网关以 session/turn 为主键重写审计模型 |
| 弹性 | HPA 2-20，无状态 worker | 混合实例：暖池 ×8 + 会话 Pod（有状态、一人一 Pod） | 调度器语义完全不同：dsh-api 是"任务队列→worker"，v2 是"会话→绑定实例"；不能复用其扩容策略 |

## 4. 可复用资产（不改源码，直接借鉴）

1. **headless 驱动方式**：worker 里已证明"无 GUI 拉模型 + 跑插件链"可行，适配器可沿用其进程/调用范式。
2. **能力模板 YAML**（`examples/`）：可作为平台侧"Agent 模板"的输入格式参考。
3. **审计与幂等的数据形状**：`invocations` 表的字段设计可直接映射到会话审计。
4. **SSE 事件编码习惯**（`_sse_event` / `_sse_delta`）：facade 的事件名保持兼容，降低前端改造量。

## 5. 结论

- v2 契约**不能靠改造 dsh-api 得到**：它缺 session / turn / 动态 tool-call 三个结构性概念。
- 正确做法：**新写 `platform-core` 的适配器层**（本轮已交付 `@dsh/shared` + `dsh-http` 骨架），dsh-api 只作为"DSH 能被 headless 驱动"的存在性证据与实现参考。
- 待任务一实测后，需回头校正 `dsh-http.adapter.ts` 的三处 wire 细节：会话创建、SSE 事件名、tool 事件字段（见契约文档 §5 的 G-01~G-05）。
