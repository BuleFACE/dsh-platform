# 引擎调用接口契约（engine-api-contract）

> 适用对象：内网研发、门户（LibreChat custom endpoint）对接方、平台 core / 调度器 / 引擎桥联调人员。
> 本文把分散在代码与旧文档里的引擎调用接口收敛为"照着一页就能对接"的线格式契约；所有路径、字段、状态码、错误码均以当前分支 `feat/dsh-admin-desktop` 源码为准。
> 证据等级标注：**【实测】**＝本机真实请求并留存原始响应；**【单测】**＝vitest 用例覆盖；**【代码推导】**＝源码阅读推导，未在本轮发请求验证。

> **2026-12-08 形态修订（依据 B33-C07 问答记录 A1/A3/B4，改文档不改实现）**：桥 → 引擎的现行主通道是 SDK 常驻宿主 `sdk-app`，不是「每 turn spawn 一次 headless」。`packages/engine-bridge/src/main.ts:39` 只在 `mode==='sdk-host'` 时装载 `SdkHost`，且为默认；仅显式 `DSH_LEGACY_HEADLESS=1` 才切 legacy-headless（`config.ts:237`）。宿主 argv 为 `--profile <DSH_SDK_PROFILE，缺省 sdk> --patch …`（`sdk-host.ts:448`），SDK profile 的 bundles 固定为 `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-sdk-app`（`sdk-host.ts:193`）。本文中凡「spawn headless 子进程」「headless 无热加载」等表述，均为 legacy 形态的历史描述；新增对接一律按 §4.0 的 sdk-app 形态。stdio NDJSON 线格式与事件映射（§4.4 / §4.5）不变。

## 0. 通用约定

### 0.1 地址与凭据占位（示例中禁止出现真实值）

- 文档与示例一律使用变量占位：`$BASE`（platform-core 门面）、`$SCHED_BASE`（调度器）、`$BRIDGE_BASE`（引擎桥）、`$FACADE_KEY`（门面 Bearer）、`$SCHED_TOKEN`（调度器令牌）、`$BRIDGE_INTERNAL_TOKEN`（桥内部令牌）。
- 真实令牌、密码、凭据明文**不落本文档、不进示例、不进日志与审计**；凭据由部署层 Secret / overlay 注入，调用方只从各自配置读取。
- 示例同时给出 PowerShell 7（`Invoke-RestMethod` / `Invoke-WebRequest`）与 `C:\Windows\System32\curl.exe` 两种写法，择一使用。

### 0.2 链路总览

```text
┌──────────┐  ① OpenAI 兼容门面   ┌────────────────┐  ② 分配/释放/忙锁  ┌──────────┐
│ 门户      │ ───────────────────▶ │ platform-core  │ ───────────────▶ │ 调度器    │
│ LibreChat │ ◀── SSE / JSON ──── │ (facade 层)    │ ◀── 状态/实例 ─── │ scheduler │
└──────────┘                      └───────┬────────┘                   └──────────┘
                                          │ ③ 会话/轮次/绑定                  ▼
                                          ▼                            分配返回
                                  ┌────────────────┐          engineUrl（Pod / NodePort）
                                  │ engine-bridge  │
                                  │ (引擎桥，Pod 内)│
                                  └───────┬────────┘
                                          │ ④ 托管 sdk-app 常驻宿主
                                          ▼
                                  ┌────────────────┐
                                  │ dsh（sdk-app）   │
                                  │ stdin 输入 /     │
                                  │ stdout NDJSON    │
                                  └────────────────┘
```

### 0.3 统一错误响应体

除 SSE 流内 error 帧外，HTTP 错误体统一为：

```json
{ "error": { "code": "<错误码>", "message": "<可读说明>" } }
```

调度器错误体可额外携带 `retryAfterSeconds`（建议等待秒数）。所有 `code` 取值见第 6 章失败模式表。

---

## 1. 契约①：门户（LibreChat custom endpoint）→ platform-core 门面

源码：`packages/platform-core/src/facade/facade.controller.ts`、`packages/shared/src/facade/openai.ts`。
路由前缀来自配置 `facade.basePath`（默认 `/v1`）。

### 1.1 鉴权

- 两个门面入口均校验请求头 `Authorization: Bearer <facade.apiKey>`。
- scheme 大小写不敏感；令牌不二次 trim；缺头 / 格式错 / 值错统一 **401**，响应体：

```json
{ "error": { "code": "UNAUTHORIZED", "message": "无效的访问密钥" } }
```

- 主体（principal）由服务端从已鉴权上下文派生：非空 key 取 SHA-256 短摘要（12 位 hex，`key:<摘要>`）；本地空 key 固定 `anonymous`。**请求体里的 `user` 字段被忽略**，不进入句柄与审计。

### 1.2 `GET /v1/models`

返回 OpenAI 兼容模型清单；模型清单来自配置 `facade.models`，代码不写死。

**响应 200**：

```json
{
  "object": "list",
  "data": [
    { "id": "dsh-default", "object": "model", "owned_by": "dsh", "created": 0, "context_length": 32768 },
    { "id": "dsh-code", "object": "model", "owned_by": "dsh", "created": 0, "context_length": 65536 }
  ]
}
```

**PowerShell 示例**：

```powershell
$BASE = 'http://127.0.0.1:3100'
$FACADE_KEY = '<从配置读取>'
Invoke-RestMethod -Uri "$BASE/v1/models" -Headers @{ Authorization = "Bearer $FACADE_KEY" }
```

**curl 示例**：

```powershell
C:\Windows\System32\curl.exe -H "Authorization: Bearer $FACADE_KEY" "$BASE/v1/models"
```

### 1.3 `POST /v1/chat/completions`

#### 1.3.1 请求体

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `model` | string | 是 | 模型 id，须出现在 `/v1/models` 清单内 |
| `messages` | ChatMessage[] | 是 | 消息列表；末条 user 文本由桥拼为当轮 `input` |
| `stream` | boolean | 否 | **现状说明：当前实现不区分流式/非流式，无论取值一律按下文 SSE 帧下发**；非流式聚合 JSON 响应尚未实现，消费方按 SSE 解析 |
| `max_tokens` | number | 否 | 透传为 turn 的 `maxTokens` |
| `temperature` | number | 否 | 透传为 turn 的 `temperature` |
| `sessionId` | string | 否 | 可选会话 id 提示，仅用于幂等重放 / 探针关联；主体仍由服务端派生 |
| `user` | string | 否 | **忽略**，不采信 |

**PowerShell 示例（流式）**：

```powershell
$body = @{
  model    = 'dsh-default'
  messages = @(@{ role = 'user'; content = '1+1 等于几' })
  stream   = $true
} | ConvertTo-Json -Depth 5

Invoke-WebRequest -Uri "$BASE/v1/chat/completions" `
  -Method Post -ContentType 'application/json' `
  -Headers @{ Authorization = "Bearer $FACADE_KEY" } `
  -Body $body
```

**curl 示例（流式，`-N` 关闭缓冲逐行输出）**：

```powershell
C:\Windows\System32\curl.exe -N -X POST "$BASE/v1/chat/completions" `
  -H "Authorization: Bearer $FACADE_KEY" -H "content-type: application/json" `
  --data '{ "model": "dsh-default", "messages": [ { "role": "user", "content": "1+1 等于几" } ], "stream": true }'
```

#### 1.3.2 响应头

```text
content-type: text/event-stream; charset=utf-8
cache-control: no-cache, no-transform
connection: keep-alive
x-accel-buffering: no
```

> 注：Nest 对 `@Post` 的默认成功状态码为 **201**（本轮实测观测到 `HTTP/1.1 201 Created`）；消费方不要把 201 当错误。

#### 1.3.3 SSE 帧格式

- 每一帧为一行 `data: <JSON>\n\n`；JSON 结构即 `chat.completion.chunk` 子集。
- 心跳为注释行 `: ping\n\n`（间隔由配置 `engine.stream.heartbeatMs`，缺省 15000ms；`0` 表示不发心跳）。
- 收尾帧固定为 `data: [DONE]\n\n`。

**chunk 结构**：

```json
{
  "id": "chatcmpl-<unix秒>-<随机串>",
  "object": "chat.completion.chunk",
  "created": 1795537221,
  "model": "dsh-default",
  "choices": [
    {
      "index": 0,
      "delta": { "role": "assistant", "content": "" },
      "finish_reason": null
    }
  ]
}
```

**`delta` 取值**：

| 来源事件 | delta 形态 | 说明 |
|---|---|---|
| 首帧 | `{ "role": "assistant", "content": "" }` | 每轮首帧固定发 role |
| 正文增量 | `{ "content": "<文本>" }` | 思考链（thinking）与正文（text）均进 `content`，不再外显区分 |
| 工具调用（`passthrough` 模式） | `{ "tool_calls": [ { "index": 0, "id": "<callId>", "type": "function", "function": { "name": "<工具名>", "arguments": "<JSON 字符串>" } } ] }` | 仅 `facade.toolCallMode=passthrough` 时外显 |
| 工具结果占位（`passthrough` 模式） | `{ "content": "" }` | 结果不回传前端 |
| 收尾 | `{}` + `finish_reason` | 携带 `usage`（见下） |

**`finish_reason` 取值**：`stop` ｜ `tool_calls` ｜ `length` ｜ `error` ｜ `cancelled`（归一类型 `FinishReason`）。
- `suppress` 模式（门户环境配置）：不外显 `tool_calls`，引擎内部工具照常闭环；`tool_calls` 收尾原因归一为 `stop`。
- 正常结束：末条 chunk 的 `finish_reason` 为 `stop`（或 `tool_calls`）；流内出现 error 后**不再补发** finish 与 `[DONE]`。

#### 1.3.4 `usage` 字段与上游映射

收尾 chunk 可带 `usage`：

```json
"usage": { "prompt_tokens": 5864, "completion_tokens": 81, "total_tokens": 5945 }
```

映射链（DSH 原生 → 归一 EngineEvent → OpenAI chunk）：

| DSH 原生 `usage` 字段 | 归一 `TokenUsage` | 门面 `usage` 字段 | 缺省/兜底 |
|---|---|---|---|
| `inputTokens` | `promptTokens` | `prompt_tokens` | 非有限数则整包 usage 不下发 |
| `outputTokens` | `completionTokens` | `completion_tokens` | 同上 |
| `totalTokens` | `totalTokens` | `total_tokens` | 缺省 = `promptTokens + completionTokens` |
| `cacheReadTokens` | `cacheReadTokens` | `cached_tokens`（可选，有值才带） | — |

usage 由桥内 `status.step_end` 事件携带，归并后回填到收尾 `stream.done`，再由门面映射出站。门面不做 token 计数校准，数值直接来自引擎上报。

#### 1.3.5 流内错误帧

流内事件 error 或处理器抛异常时，下发一条 error 帧，随后仍发 `[DONE]`（客户端已断连则不再补发任何帧）：

```json
{ "error": { "message": "<说明>", "type": "<错误码>", "code": "<错误码>", "retry_after": 30 } }
```

- `retry_after` 仅当 `EngineError.retryAfterSeconds` 为正有限值时附带（对应调度器 429 排队满额的建议等待秒数）。
- 断连归因：响应 `close` 且未正常写完 → 中止引擎流；已断连不补写 error / finish。

### 1.4 实测记录（契约①）

**【实测】`GET /v1/models`**
- 时间：2026-11-25 00:19 (+08:00)；端口 `127.0.0.1:3100`；对端进程：`node.exe packages/platform-core/dist/main.js`（PID 16228）。
- 无令牌访问：**401** `{"error":{"code":"UNAUTHORIZED","message":"无效的访问密钥"}}`。
- 带令牌访问：**200**，原始响应留存 `_probe/delivery-20261125/evidence/models.json`：

```json
{"object":"list","data":[{"id":"dsh-default","object":"model","owned_by":"dsh","created":0,"context_length":32768},{"id":"dsh-code","object":"model","owned_by":"dsh","created":0,"context_length":65536}]}
```

**【实测】`POST /v1/chat/completions`（SSE）**
- 时间：2026-11-25 00:20 (+08:00)；端口 `127.0.0.1:3100`；对端进程同上；请求体 `{"model":"dsh-default","messages":[{"role":"user","content":"1+1 等于几"}],"stream":true}`。
- 响应状态 `HTTP/1.1 201 Created`，`content-type: text/event-stream; charset=utf-8`；全程约 16950ms。
- 原始帧留存 `_probe/delivery-20261125/evidence/chat-sse.raw.txt`，响应头留存 `chat-sse.headers.txt`。帧序列（5 条 `data:` 帧 + 1 条心跳）：

```text
data: {"id":"chatcmpl-1795537221-jvmnha","object":"chat.completion.chunk","created":1795537221,"model":"dsh-default","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}

: ping

data: {"id":"chatcmpl-1795537221-jvmnha",...,"delta":{"content":"The user is asking a simple math question in Chinese: \"1+1 等于几\" ..."},"finish_reason":null}

data: {"id":"chatcmpl-1795537221-jvmnha",...,"delta":{"content":"1 + 1 = 2\n\n这是基础的加法运算。😊 ..."},"finish_reason":null}

data: {"id":"chatcmpl-1795537221-jvmnha",...,"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5864,"completion_tokens":81,"total_tokens":5945}}

data: [DONE]
```

---

## 2. 契约②：platform-core → 调度器

源码：`packages/platform-core/src/engine/resolver.ts`、`packages/scheduler/src/http/server.ts`、`packages/scheduler/src/pool/pool-service.ts`。
仅 `scheduler` 解析模式启用；`static` 模式无调度器调用。

### 2.1 鉴权与通用规则

- 除 `GET /healthz`（k8s liveness 探活，不鉴权）外，所有调度器端点校验请求头 `X-Scheduler-Token: <token>`。
- 缺头 / 空头 / 错头一律 **401**，常量时间比较；配置 token 为空时 fail-closed 一律不匹配。
- 请求/响应 JSON；HTTP 超时由配置 `engine.timeoutMs`（缺省 30000ms）控制。

**PowerShell 示例（带令牌调用）**：

```powershell
$SCHED_BASE = 'http://127.0.0.1:8201'
$SCHED_TOKEN = '<从配置读取>'
Invoke-RestMethod -Uri "$SCHED_BASE/v1/status" -Headers @{ 'X-Scheduler-Token' = $SCHED_TOKEN }
```

**curl 示例**：

```powershell
C:\Windows\System32\curl.exe -H "X-Scheduler-Token: $SCHED_TOKEN" "$SCHED_BASE/v1/status"
```

### 2.2 `GET /v1/status`

返回暖池 / 会话 / 排队 / 扩缩容概览，供观测与对账，不参与分配决策。

**响应 200 形状**（字段以 `PoolStatus` 为准）：

```json
{
  "pool": {
    "min": 2, "max": 8, "ready": 8,
    "active": 0, "busy": 0, "queued": 0, "globalMax": 8,
    "desiredReplicas": 7,
    "autoscaler": { "enabled": true, "action": "scale-down", "reason": "低压缩容: ...", "upStreak": 0, "downStreak": 3 }
  },
  "sessions": [
    {
      "sessionId": "s-xxxx", "pod": "warmpool-0", "lastUsedAt": "<ISO8601>",
      "busy": false, "userId": "u-xxxx", "workspaceGeneration": null, "archiveStatus": "idle"
    }
  ],
  "instances": [ { "pod": "warmpool-0", "archiveStatus": "idle" } ],
  "queue": [ { "sessionId": "s-yyyy", "userId": "u-yyyy", "queuedAt": "<ISO8601>" } ],
  "audit": [ { "ts": "<ISO8601>", "type": "<动作类型>", "message": "<说明>", "detail": {} } ]
}
```

| 段 | 含义 |
|---|---|
| `pool.ready` | 健康且未 draining 的实例数；`pool.active` 活跃会话数；`pool.busy` 持忙锁的在途 turn 数；`pool.queued` 排队会话数 |
| `sessions[]` | 会话粘滞落点、忙锁、归属用户、工作区代次、归档状态 |
| `instances[]` | 实例归档状态 `idle ｜ ok ｜ failing` |
| `queue[]` | FIFO 排队队列 |
| `audit[]` | 最近 20 条调度审计记录 |

### 2.3 `POST /v1/allocate`

为会话分配实例；同 `sessionId` 粘滞由调度器保证，resolver 不做本地缓存。

**请求体**：

```json
{ "sessionId": "s-xxxx", "userId": "u-xxxx", "affinity": "warm-pool" }
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `sessionId` | 是 | 平台侧会话 id；空串 **400** `bad_request` |
| `userId` | 否 | 有则带上，无则省略；计入单用户并发上限 |
| `affinity` | 否 | 调度亲和标签（暖池 / 会话 Pod），透传调度器 |

**响应 200**：

```json
{ "sessionId": "s-xxxx", "pod": "warmpool-3", "engineUrl": "http://10.42.0.13:8100", "created": true, "workspaceGeneration": null }
```

| 字段 | 说明 |
|---|---|
| `engineUrl` | 桥可达地址（Pod 内端口 / NodePort）；resolver 缺此字段判 `PROTOCOL_ERROR` |
| `pod` | 实例名，不透明引用 |
| `created` | 本次是否新建分配（`false` 表示粘滞既有实例） |
| `workspaceGeneration` | 会话工作区归档代次；未恢复 / 新会话为 `null` |

**失败与等待语义**：

| 场景 | 状态码 / 错误码 | resolver 处置 |
|---|---|---|
| 工作区恢复未完成 | **429** `SESSION_RESTORE_PENDING` | 有界轮询重发 allocate（间隔 `restoreRetryIntervalMs` 缺省 500ms，次数 `restoreMaxAttempts` 缺省 20）；耗尽抛 `ENGINE_UNAVAILABLE`（不可重试） |
| 排队满额 | **429** `POOL_QUEUE_FULL`，体带 `retryAfterSeconds` | 归 `POOL_QUEUE_FULL`（retryable），错误消息附建议等待秒数；resolver 自身不无限重试 |
| 其他 429 | `ENGINE_UNAVAILABLE`（retryable，可带 `retryAfterSeconds`） | 按限流处理 |
| 5xx | `ENGINE_UNAVAILABLE`（retryable） | 可重试 |
| 其他非 2xx | `ENGINE_UNAVAILABLE`（`HTTP <状态码>`） | — |

### 2.4 `POST /v1/release`

会话关闭时回收实例；**幂等**：实例已回收返回 **404** 视为成功。

**请求体**：

```json
{ "sessionId": "s-xxxx" }
```

**响应**：`204 No Content`；`404` 按幂等放行；其他非 2xx 抛 `ENGINE_UNAVAILABLE`（5xx retryable）。
release 失败不阻断会话关闭主流程（适配器 finally 清本地登记，错误交审计 / 日志）。

### 2.5 `POST /v1/sessions/{sid}/busy`（忙锁）

| 时机 | 动作 |
|---|---|
| 每个 turn 开始 | `busy=true`，防止 TTL 回收 / draining 抢占 |
| turn 结束（成功 / fetch 失败 / HTTP 非 2xx / 断流全部退出路径） | `busy=false`，在 finally 内成对释放 |

**请求体**：

```json
{ "busy": true, "ttlSeconds": 120 }
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `busy` | 是 | 缺省按 `true` 解析 |
| `ttlSeconds` | 否 | 忙锁兜底自动解锁时长；非有限数忽略；当前适配器未传 |

**响应**：`204 No Content`。旧版调度器无此端点返回 **404**，视为降级成功；其他非 2xx 抛 `ENGINE_UNAVAILABLE`。忙锁回调失败 `.catch` 降级，不阻断正文流。

### 2.6 辅助调度端点（观测 / 门闩，非分配主链路）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/sessions/{sid}/restore-state` | 回填恢复门闩状态，body `{ "state": "pending"｜"ready"｜"failed", "generation": "<可选>" }`；state 非法 **400** |
| POST | `/v1/instances/{pod}/archive-status` | 上报实例归档状态，body `{ "archiveStatus": "idle"｜"ok"｜"failing" }`；非法 **400** |

### 2.7 实测记录（契约②）

**【实测】`GET /v1/status`**
- 时间：2026-11-25 00:20 (+08:00)；端口 `127.0.0.1:8201`；对端进程：`node.exe scripts/sim/scheduler-sim.mjs`（PID 24816，本地调度器仿真）。
- 无令牌：**401** `{"error":{"code":"unauthorized","message":"missing or invalid X-Scheduler-Token"}}`。
- 带令牌：**200**，原始响应留存 `_probe/delivery-20261125/evidence/scheduler-status.json`（节选）：

```json
{
  "pool": { "min": 2, "max": 8, "ready": 8, "active": 0, "busy": 0, "queued": 0, "globalMax": 8, "desiredReplicas": 7,
    "autoscaler": { "enabled": true, "action": "scale-down", "reason": "低压缩容: active=0 queued=0 free=0 replicas=8 ratio=0.00", "upStreak": 0, "downStreak": 3 } },
  "sessions": [],
  "instances": [ { "pod": "warmpool-0", "archiveStatus": "idle" } ],
  "queue": [],
  "audit": [ { "ts": "2026-11-23T16:07:55.782Z", "type": "autoscaler-scale-down", "message": "低压缩容: ...", "detail": { "desiredReplicas": 7, "upStreak": 0, "downStreak": 3 } } ]
}
```

> 说明：本机常驻的 8201 为调度器**仿真**进程；真实暖池 allocate / release / 粘滞链路的真机证据见 `docs/engine-adapter-phase1.md` §7.5 与 `docs/scheduler-phase1-receipt.md`。

---

## 3. 契约③：platform-core → engine-bridge（引擎桥）

源码：`packages/engine-bridge/src/http-server.ts`、`runner.ts`、`types.ts`、`config.ts`；适配器客户端 `packages/platform-core/src/engine/dsh-bridge.adapter.ts`。
桥运行在引擎 Pod 内；本机未常驻桥进程（真机桥在测试 VM Pod，NodePort 由调度器 `allocate` 返回）。

### 3.1 路由总表

| 类别 | 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|---|
| 公开（桥内） | GET | `/healthz` | 无 | 探活 |
| 公开（桥内） | POST | `/v1/sessions` | 无 | 创建 / 磁盘续接会话 |
| 公开（桥内） | GET / POST | `/v1/sessions/{sid}/bind` | `X-Internal-Token` | 读取 / 写入会话绑定记录 |
| 公开（桥内） | POST | `/v1/sessions/{sid}/turns` | 无 | 起一轮 turn，回流 NDJSON |
| 公开（桥内） | DELETE | `/v1/sessions/{sid}` | 无 | 回收桥内进程（目录默认保留） |
| internal | POST | `/internal/sessions/{sid}/restore` | `X-Internal-Token` | 归档恢复（见 3.8） |
| internal | GET | `/internal/sessions/{sid}/archive-status` | `X-Internal-Token` | 归档状态观测 |
| internal | POST | `/internal/mcp/main-tokens` | `X-Internal-Token` | 签发主令牌（探针助手） |
| internal | POST | `/internal/mcp/derived-tokens` | `X-Internal-Token` | 签发派生令牌（探针助手） |
| internal | POST | `/internal/mcp/fragment/sign` | `X-Internal-Token` | 片段签名（探针助手） |

> 边界：`/internal/**` 仅供平台内部链路 / 运维调用，**不进公网**；部署层须用网络策略隔离。桥的 bind 端点虽在 `/v1` 前缀下，但同样校验内部令牌，不对外暴露。

### 3.2 `POST /v1/sessions`

创建新会话；带已知 `sessionId` 走磁盘续接。

**请求体**（字段全部可选）：

```json
{ "sessionId": "session-xxxx", "cwd": "/workspace/session-xxxx", "env": { "EXAMPLE": "ok" } }
```

| 字段 | 说明 |
|---|---|
| `sessionId` | 已知 id 走续接；缺省由桥生成 `session-<uuid>`。合法字符集 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`，非法 **400** `INVALID_SESSION_ID` |
| `cwd` | 子进程工作目录；缺省桥拼 `<workspaceRoot>/<sessionId>`；越界规则见 3.7 |
| `env` | 追加到子进程环境变量的键值对；敏感 / 受保护环境变量禁止覆盖（见 3.7.3） |

**响应 200**：

```json
{ "sessionId": "session-ecdc2fc5-18c0-4522-a407-1d80f4220c36", "cwd": "/workspace/session-ecdc2fc5-..." }
```

**PowerShell 示例**：

```powershell
$BRIDGE_BASE = 'http://127.0.0.1:8100'
Invoke-RestMethod -Uri "$BRIDGE_BASE/v1/sessions" -Method Post -ContentType 'application/json' -Body '{}'
```

**curl 示例**：

```powershell
C:\Windows\System32\curl.exe -X POST "$BRIDGE_BASE/v1/sessions" -H "content-type: application/json" --data '{}'
```

### 3.3 `GET /v1/sessions/{sid}/bind` 与 `POST /v1/sessions/{sid}/bind`

#### GET 读取绑定记录

**响应 200**：

```json
{
  "sessionId": "session-xxxx",
  "principal": "u1",
  "patchGeneration": 1,
  "boundAt": "2026-11-25T00:00:00.000Z",
  "plugins": [
    { "pluginId": "p-dsh", "server": "mcp-hub", "tokenRef": "mcp:hub:weknora-key", "tokenId": "dt-xxxx", "allowedTools": ["read", "search"], "lazy": true, "timeout": 5000, "boundAt": "2026-11-25T00:00:00.000Z" }
  ]
}
```

会话不存在 / 未绑定：**404** `SESSION_NOT_FOUND`。

#### POST 写入绑定

**请求体**：

```json
{
  "principal": "u1",
  "entries": [
    {
      "pluginId": "p-dsh",
      "fragment": { "endpoint": "mcp-hub", "tokenRef": "mcp:hub:weknora-key", "allowedTools": ["search", "read"], "lazy": true, "timeout": 5000, "nonce": "<hex>", "expiresAt": 1795537221000, "principal": "u1", "pluginId": "p-dsh", "signature": "<hmac>" },
      "token": "<派生令牌明文>",
      "requestedTools": ["search", "read"]
    }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `principal` | 必填非空；空 **400** `INVALID_PRINCIPAL` |
| `entries` | 必填非空数组；空 **400** `INVALID_BODY` |
| `entries[].fragment` | 已签名片段（验签 + 白名单 + 时效 + 主体绑定 + nonce 一次性消费） |
| `entries[].token` | 派生令牌明文，仅本轮校验用；不落记录 / 不进 patch / 不进审计 |
| `entries[].requestedTools` | 可选；请求工具集，参与三级交集校验 |

**响应 200**：形状同 GET，返回落库后的绑定记录（`patchGeneration` 递增）。

**绑定校验链与错误码**（fail-closed，任一条目不过则整条拒绝，不产出部分授权）：

| 场景 | 状态码 | code |
|---|---|---|
| 会话不存在 | 404 | `SESSION_NOT_FOUND` |
| 在途 turn 忙锁 | 409 | `SESSION_BUSY` |
| 片段策略不过（白名单 / 时效 / 主体 / nonce 重放） | 403 | `FORBIDDEN_POLICY` |
| 请求工具不在三级交集内 | 403 | `FORBIDDEN_TOOL` |
| 令牌签发入参非法 | 400 | `INVALID_TOKEN_INPUT` |
| 未带内部令牌 / 错值 | 401 | `UNAUTHORIZED` |
| MCP 链未启用（HMAC 密钥未配置） | 501 | `MCP_DISABLED` |

**生效时机：下一轮生效。** 绑定变更只更新记录；已在运行的宿主进程不受影响（sdk-app 与 headless 都不热加载 profile / patch），由后续 turn 前重新合成 patch 带入；宿主被回收或桥重启后先 `session/resume` 再 `session/query`。

### 3.4 `POST /v1/sessions/{sid}/turns`

起一轮 turn：向 sdk-app 常驻宿主投递一轮（同 `sessionId` 的后续 turn 先 `session/resume` 再 `session/query`；无常驻进程时由进程池新起），stdin 送输入，stdout 逐行原样转发 NDJSON。legacy 形态下才是「每 turn spawn 一次 headless 进程」。

**请求体**：

```json
{ "input": "1+1 等于几", "stream": true, "turnId": "turn-1" }
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `input` | 是 | 本轮输入文本，非空字符串；空 / 缺省 **400** `MISSING_INPUT` |
| `stream` | 否 | 契约固定流式；保留字段以便扩展 |
| `turnId` | 否 | 适配器侧生成 `turn-<时间戳>` |

**响应 200**：`Content-Type: application/x-ndjson; charset=utf-8`，`Cache-Control: no-store`，`X-Accel-Buffering: no`。首行由桥补 `bridge.session`，其后为 dsh 原生事件逐行透传（事件类型见第 4 章）。

**并发拦截**：同 session 已有在途 turn 未结束 → **409** `SESSION_BUSY`，不起第二个子进程。

**惰性登记**：客户端持已知 id 直接打 turns（如桥重启后续接），桥按续接处理，补建会话登记。

**PowerShell 示例**：

```powershell
Invoke-WebRequest -Uri "$BRIDGE_BASE/v1/sessions/$sid/turns" -Method Post `
  -ContentType 'application/json' -Body '{"input":"复述上一轮","stream":true}'
```

**curl 示例**：

```powershell
C:\Windows\System32\curl.exe -N -X POST "$BRIDGE_BASE/v1/sessions/$sid/turns" `
  -H "content-type: application/json" --data '{"input":"复述上一轮","stream":true}'
```

### 3.5 `DELETE /v1/sessions/{sid}`

回收桥内进程并移除登记；**磁盘会话目录默认保留**，供多轮 / 续接复用。

**查询参数**：`purge=1` 显式清理会话目录；缺省只杀进程、移登记。
- 进程退出等待：先走 SIGTERM，`exitWaitMs`（缺省 3000ms）未退出再 SIGKILL，`killWaitMs`（缺省 1000ms）再等一次。
- `purge` 目录失败：退避重试（100/200/400ms）后仍失败上抛 **500** `PURGE_FAILED`，不假成功。

**响应**：`204 No Content`。未知会话 **404** `NOT_FOUND`；适配器侧把 404 按幂等放行。

**示例**：

```powershell
Invoke-WebRequest -Uri "$BRIDGE_BASE/v1/sessions/$sid" -Method Delete
# 显式清理目录
Invoke-WebRequest -Uri "$BRIDGE_BASE/v1/sessions/$sid`?purge=1" -Method Delete
```

### 3.6 `GET /healthz`

**响应 200**：

```json
{ "ok": true, "engine": "dsh", "version": "0.2.1-probe" }
```

### 3.7 工作区与环境规则

#### 3.7.1 `cwd` 越界规则

- 解析后 `cwd` 必须位于 `workspaceRoot` 前缀内；拒绝 `..` 穿越、绝对路径越界（`/etc`、`/root/.dsh` 等）。
- 越界 **400** `INVALID_CWD`：`cwd 越出工作区根: <请求值>`。
- 会话目录内建 `work/`、`out/`、`in/` 三子目录（幂等创建）。

#### 3.7.2 同 sid 第二轮续接语义

- 带已知 `sessionId` 打开：复用既有目录与登记，不重建、不清空；桥内登记缺失时，turn 接口惰性登记按续接处理。
- 续接上下文由 DSH 自身磁盘会话携带；桥不做跨会话上下文搬运。
- 同 sessionId 粘滞由调度器保证；一轮 turn 未结束前拒绝第二轮（409 `SESSION_BUSY`）。

#### 3.7.3 请求 env 白名单与敏感键拦截

- 键名必须匹配 `^[A-Za-z_][A-Za-z0-9_]*$`；否则 **400** `FORBIDDEN_ENV`。
- 命中敏感 / 受保护模式一律 **400** `FORBIDDEN_ENV`，不静默丢弃：`DOUBAO_API_KEY`、`*_KEY`、`*_TOKEN`、`*SECRET*`、`PATH`、`HOME`、`DSH_*`、`NODE_*`、`LD_*`（大小写不敏感）。
- 子进程环境组装：父进程运行时白名单（`LANG/LC_*/TZ/TMPDIR/TMP/TEMP/USER/USERNAME/PATH`）+ 凭据透传名单（当前 `DOUBAO_API_KEY`，可由 `DSH_BRIDGE_PASSTHROUGH_ENV` 逗号分隔扩展）+ 会话请求 env（已过敏感校验）。
- 凭据（provider key）只由部署 Secret 注入 Pod 进程环境；桥只转发变量，不读取、不记录、不回显明文。

### 3.8 internal 路由清单（不进公网）

> 以下端点均校验 `X-Internal-Token`；配置内部令牌为空时 fail-closed 一律 **401**。仅供平台内部链路 / 段 1 自测探针使用；生产部署必须由网络策略隔离，不挂到公网网关。

#### 3.8.1 `POST /internal/sessions/{sid}/restore`

归档恢复：按会话与代次从归档包还原工作区。

**请求体**：

```json
{ "generation": 3 }
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `generation` | 否 | 正整数；非整数 / <1 **400** `INVALID_GENERATION` |

**响应 200**：

```json
{ "sessionId": "session-xxxx", "restored": true, "message": "..." }
```

未接归档钩子时返回 `{ "restored": false, "message": "archive hook 未接线" }`。

#### 3.8.2 `GET /internal/sessions/{sid}/archive-status`

**响应 200**：

```json
{ "sessionId": "session-xxxx", "status": "idle" }
```

`status` 取值：`idle` ｜ `ok` ｜ `failing`；未接归档钩子缺省 `idle`。

#### 3.8.3 `POST /internal/mcp/main-tokens`

签发主令牌；明文仅在签发响应返回一次，库存只存 hash + salt。

**请求体**：

```json
{ "userId": "u1" }
```

**响应 200**：

```json
{ "tokenId": "mt-<hex>", "plaintext": "mt-<hex>.<secret>" }
```

`userId` 空 / 缺省 **400** `INVALID_USER_ID`；MCP 链未启用 **501** `MCP_DISABLED`。

#### 3.8.4 `POST /internal/mcp/derived-tokens`

按主令牌签发受限派生令牌，scope 限该 `server` + `allowedTools`，TTL 跟随会话。

**请求体**：

```json
{
  "mainTokenId": "mt-<hex>",
  "userId": "u1",
  "pluginId": "p-dsh",
  "sessionId": "session-xxxx",
  "server": "mcp-hub",
  "allowedTools": ["search", "read"],
  "ttlMs": 60000
}
```

**响应 200**：

```json
{ "tokenId": "dt-<hex>", "plaintext": "dt-<hex>.<secret>" }
```

非法入参（空主体 / 空工具集 / 非正 `ttlMs` / 主令牌反查失败 / 主体不一致）**400** `INVALID_TOKEN_INPUT`；`ttlMs` 缺省取配置 `derivedTokenTtlMs`（缺省 1800000ms）。

#### 3.8.5 `POST /internal/mcp/fragment/sign`

对插件片段做 HMAC-SHA256 签名（段 1 自测 / 真机证据用；真实签发在平台侧）。

**请求体**：

```json
{
  "pluginId": "p-dsh",
  "fragment": { "endpoint": "mcp-hub", "tokenRef": "mcp:hub:weknora-key", "allowedTools": ["search", "read"], "lazy": true, "timeout": 5000, "nonce": "<hex>", "expiresAt": 1795537221000, "principal": "u1" }
}
```

**响应 200**：

```json
{ "pluginId": "p-dsh", "fragment": { "...": "..." }, "signature": "<hmac>" }
```

`pluginId` / `fragment` 缺省 **400** `INVALID_FRAGMENT`。

#### 3.8.6 internal 路由通用 CLI 示例

五个 internal 端点共用 `X-Internal-Token` 头；以下以 `restore` 与 `main-tokens` 为例，其余端点替换路径与体即可：

```powershell
$BRIDGE_BASE = 'http://127.0.0.1:8100'
$BRIDGE_INTERNAL_TOKEN = '<从配置读取>'
$headers = @{ 'X-Internal-Token' = $BRIDGE_INTERNAL_TOKEN; 'Content-Type' = 'application/json' }

# POST /internal/sessions/{sid}/restore
Invoke-RestMethod -Uri "$BRIDGE_BASE/internal/sessions/$sid/restore" -Method Post -Headers $headers -Body '{"generation":3}'

# POST /internal/mcp/main-tokens
Invoke-RestMethod -Uri "$BRIDGE_BASE/internal/mcp/main-tokens" -Method Post -Headers $headers -Body '{"userId":"u1"}'
```

```powershell
# curl 对照（archive-status 为例）
C:\Windows\System32\curl.exe -H "X-Internal-Token: $BRIDGE_INTERNAL_TOKEN" `
  "$BRIDGE_BASE/internal/sessions/$sid/archive-status"
```

### 3.9 实测记录（契约③）

> 本机无常驻桥；本轮在本机临时起一份桥探针实例（端口 **8199**，假 dsh 脚本，配置与真机桥同源代码），探测结束后该临时进程已退出，未触碰本机已有服务。

**【实测】`GET /healthz`**（2026-11-25 00:21 (+08:00)，对端 PID 30868，临时探针）：

```json
{"ok":true,"engine":"dsh","version":"0.2.1-probe"}
```

**【实测】`POST /v1/sessions`**：**200**，原始响应 `_probe/delivery-20261125/evidence/bridge-open.json`：

```json
{"sessionId":"session-ecdc2fc5-18c0-4522-a407-1d80f4220c36","cwd":"D:\\...\\.tmp\\bridge-probe\\workspace\\session-ecdc2fc5-18c0-4522-a407-1d80f4220c36"}
```

**【实测】`POST /v1/sessions/{sid}/turns`**：**200**，`application/x-ndjson; charset=utf-8`，原始 NDJSON 留存 `evidence/bridge-turns.ndjson`，响应头 `bridge-turns.headers.txt`：

```text
{"type":"bridge.session","sessionId":"session-resume-demo-01","cwd":"D:\\...\\workspace\\session-resume-demo-01"}
{"type":"session","sessionId":"session-probe-0001","cwd":"/workspace/session-probe-0001"}
{"type":"status","phase":"turn_start","turn":1}
{"type":"thinking","text":"先判断题意"}
{"type":"text","text":"桥侧仿真：1+1=2"}
{"type":"final","text":"桥侧仿真：1+1=2"}
```

**【实测】其他桥路由**：

| 请求 | 结果 | 原始证据 |
|---|---|---|
| `GET /v1/sessions/{sid}/bind` 不带内部令牌 | **401** `{"error":{"code":"UNAUTHORIZED","message":"无效的内部令牌"}}` | 控制台留存 |
| `DELETE /v1/sessions/{sid}` 首次 | **204** | — |
| `DELETE /v1/sessions/{sid}` 重复 | **404** `{"error":{"code":"NOT_FOUND","message":"桥会话不存在: ..."}}` | 控制台留存 |
| `POST /v1/sessions` `cwd="../../../etc"` | **400** `{"error":{"code":"INVALID_CWD","message":"cwd 越出工作区根: ../../../etc"}}` | 控制台留存 |
| `POST /v1/sessions` 带显式 `sessionId` | **200** 续接登记，返回同 id 与拼接 cwd | 控制台留存 |

**【单测】** bind 校验链 403 `FORBIDDEN_TOOL` / 403 `FORBIDDEN_POLICY` / 404 `SESSION_NOT_FOUND` / 409 `SESSION_BUSY` / 401 覆盖见 `packages/engine-bridge/src/bind.http.test.ts`。

### 3.10 产物归档：桥 → platform-core 内部端点（出站）

源码：`packages/platform-core/src/archive/archive.controller.ts`、`workspace-archive.service.ts`、`archive.types.ts`；桥侧出站实现 `packages/engine-bridge/src/archive/http-archive-hook.ts`、`bridge-archivist.ts`。环境变量与部署口径见 `docs/workspace-archive-chain.md` §2。

> 边界：本组端点挂在 `/internal/workspace` 下，`internal/(.*)` 已排除在全局前缀之外（`platform-core/src/main.ts`），**仅供平台内部链路调用，不进对外 OpenAI 兼容契约**；生产部署必须由网络策略隔离，不挂公网网关。

#### 3.10.1 鉴权与通用规则

- 所有端点校验请求头 `x-internal-token`；配置内部令牌为空（local 占位）时放行，非 local 环境 fail-closed。
- 缺头 / 空头 / 错值一律 **401**；比较为常量时间比较。
- 请求 / 响应 `application/json`；产物载荷经 `dataBase64`（Base64）传输。
- `sessionId` 合法字符集：`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`（与桥 / 调度器既有口径一致）；`checksum` 为 `/^[a-f0-9]{64}$/`。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/internal/workspace/archive` | 触发一次整包归档（同步执行；桥侧 turn 末异步调用） |
| POST | `/internal/workspace/restore` | 恢复指定 / 最新完整代工作区 |
| POST | `/internal/workspace/artifacts` | 上传单个产物（Base64，内容寻址去重） |
| GET | `/internal/workspace/artifacts/:sessionId` | 列出会话产物元数据（不含载荷字节） |
| GET | `/internal/workspace/artifacts/:sessionId/:checksum` | 按内容寻址下载产物字节；不存在 **404** |

#### 3.10.2 `POST /internal/workspace/archive`

**请求体**：

```json
{ "sessionId": "session-xxxx" }
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `sessionId` | 是 | 非空字符串；空 / 缺省 **400**「sessionId 必填」；字符集非法 **400**「sessionId 非法」 |

**响应 200**（`ArchiveResult`）：

```json
{
  "sessionId": "session-xxxx",
  "generation": 3,
  "mode": "full",
  "checksum": "<sha256 hex>",
  "files": [ { "path": "out/report.md", "namespace": "workspace", "size": 71 } ],
  "rawBytes": 2048,
  "archiveBytes": 512,
  "status": "ok"
}
```

| 字段 | 说明 |
|---|---|
| `generation` | 代次号，从 1 起递增；同一 sessionId 单调不减 |
| `mode` | `full` 全量工作区 + 会话状态；`partial-out-only` 超归档字节上限时仅打包 `out/` |
| `checksum` | 归档载荷（tar.zst）sha256 hex；restore 前校验，不一致判该代损坏 |
| `files[]` | 归档内条目：`path`（POSIX 相对路径）、`namespace`（`workspace` / `session-state`）、`size` |
| `rawBytes` / `archiveBytes` | 打包前原始总字节 / 压缩后载荷字节 |
| `status` | `idle` ｜ `ok` ｜ `failing`；最近一次归档 / 恢复失败置 `failing`，不阻塞 turn |

#### 3.10.3 `POST /internal/workspace/restore`

**请求体**：

```json
{ "sessionId": "session-xxxx", "generation": 3 }
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `sessionId` | 是 | 同 3.10.2 校验 |
| `generation` | 否 | 正整数；缺省取最新完整代；非整数 / `<1` **400**「generation 必须为正整数」 |

**响应 200**（`RestoreResult`）：

```json
{
  "sessionId": "session-xxxx",
  "restored": true,
  "generation": 3,
  "mode": "full",
  "filesRestored": 12,
  "fallbackUsed": false,
  "message": "..."
}
```

| 字段 | 说明 |
|---|---|
| `restored` | 是否恢复成功；无可用完整代 / 全部完整代失败时为 `false` |
| `generation` | 实际恢复的代次；未恢复为 `null` |
| `filesRestored` | 还原条目数 |
| `fallbackUsed` | 是否回退到上一完整代（目标代损坏 / 解压失败等） |
| `message` | 失败 / 说明文本（可选） |

> restore 只挑**完整代**（载荷 checksum 与清单 HMAC 摘要均可校验）；先写会话专属暂存目录、双向核对条目与尺寸，全部完整后原子替换目标工作区；中途失败不触碰目标目录。

#### 3.10.4 `POST /internal/workspace/artifacts`

**请求体**：

```json
{ "sessionId": "session-xxxx", "relPath": "out/report.md", "dataBase64": "<Base64 字节>" }
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `sessionId` | 是 | 非空；**400**「sessionId 必填」 |
| `relPath` | 是 | 相对 cwd 的 POSIX 路径（如 `report.md`、`out/chart.png`），不带会话目录前缀；空 **400**「relPath 必填」 |
| `dataBase64` | 是 | 文件字节的 Base64 编码；空 **400**「dataBase64 必填」 |

**响应 200**（`ArchiveArtifactRef`）：

```json
{
  "sessionId": "session-xxxx",
  "ref": "file://.../<checksum>",
  "checksum": "<sha256 hex>",
  "size": 71,
  "deduplicated": false
}
```

| 字段 | 说明 |
|---|---|
| `ref` | 稳定引用；本地实现为 `file://` 路径，MinIO 实现为 `s3://` 对象引用；同内容去重后引用不变 |
| `checksum` | 内容 sha256 hex |
| `size` | 原始字节数 |
| `deduplicated` | `true` 表示命中既有内容条目（去重），未重复存储 |

**去重语义**：按内容 sha256 寻址；同一会话内同内容不同 `relPath` 复用同一存储条目。桥侧在 Pod 生命周期内另维护会话维度 checksum 集合，命中本地集合或对端返回 `deduplicated=true` 均不再重复 POST。

#### 3.10.5 `GET /internal/workspace/artifacts/:sessionId` 与 `:checksum`

**清单响应 200**（`ArchiveArtifactMeta[]`，不含载荷字节）：

```json
[
  { "relPath": "out/report.md", "checksum": "<sha256 hex>", "size": 71, "ref": "file://..." }
]
```

- 无产物返回空列表；`sessionId` 字符集非法 **400**「sessionId 非法」。
- 下载端点响应 `content-type: application/octet-stream`，带 `content-length` 与 `content-disposition`；`checksum` 非 64 位 hex **400**「sessionId 或 checksum 非法」；存储中不存在 **404**「产物不存在或已被清理」。

#### 3.10.6 sessionId 别名解析（平台 sid ↔ 桥 sessionId，查询侧适配）

- **双 id 事实**：桥归档落库使用桥侧 `sessionId`（`session-<uuid>`）；平台适配器注册表同时持有平台 sid（`s-xxxx`）与桥 sessionId（`engineRef = engineUrl#bridgeSessionId`）。两者**不是同一标识**。
- **解析口径**：归档**读路径**（`listArtifacts` / `readArtifact`，门户清单 / 单文件 / ZIP 三者同源）收到平台 sid 时，先经 `sessionAliasResolver`（适配器 `lookupBridgeSessionId(platformSid)`）查注册表；命中且桥 id 不同 → 以桥 id 存取 ArchiveStore；未命中 → 回退原 sid（保持 local 形态兼容）。
- **写路径不变**：`uploadArtifact` 保持桥 id 原名落库；桥侧归档键仍是桥 sessionId。平台解析只是查询侧适配，**桥侧行为与门户 `/workspace/*` 请求 / 响应契约不变**，不在桥侧加归档别名参数。
- **注入方式**：`ArchiveServiceOptions.sessionAliasResolver` 为可选项；`archive.module.ts` 注入 `ENGINE_ADAPTER`，工厂内 duck-type 调用 `lookupBridgeSessionId`（适配器无此方法如 mock 时回退 `undefined`）；无循环依赖（EngineModule 不 import ArchiveModule）。
- **缺口 C 关联**：注册表为内存态，platform-core Pod 重启后映射丢失，解析回退原 sid、清单为空；归档文件在 PVC 持久化不丢，按桥 sid 内部仍可取回。详见 `docs/workspace-archive-chain.md` §4.1。

#### 3.10.7 桥侧出站口径（失败 / 超时 / 日志纪律）

- **出站实现**：`HttpArchiveHook` 使用 Node 内置 `fetch`（无新增运行时依赖），`AbortController` 按 `DSH_ARCHIVE_TIMEOUT_MS`（缺省 8000ms）单次超时；非 2xx 抛 `HTTP <status>`，网络异常 / 超时归一为 `timeout/abort`。
- **失败不上抛**：`archive()` / `uploadArtifact()` 异常在钩子内记脱敏 warn 后由 `BridgeArchivist` 兜底，状态置 `failing`，**绝不上抛到 runner / turn 结果**；单文件失败不中断其余文件；整包归档与产物上传两步相互独立。
- **触发时机**：turn 开始 spawn 前 `beginTurn()` 建 cwd 基线；turn 结束（含进程 kill / 超时退出路径）fire-and-forget 调 `afterTurn()`：先归档，再 diff 上传增量产物。
- **日志纪律**：只允许出现 `sessionId`、`relPath`、字节数、`checksum`、HTTP status；令牌明文、Base64 内容、文件内容片段均不进日志。
- **未接线回落**：开关启用但缺地址 / 缺令牌 / 协议非法时，桥回落 `NOOP_ARCHIVE_HOOK`，启动打一行 warn（仅类别，不回显令牌）；配置键与默认值见 `docs/workspace-archive-chain.md` §2.1。

#### 3.10.8 CLI 示例

```powershell
$BASE = 'http://127.0.0.1:3100'
$PLATFORM_INTERNAL_TOKEN = '<从配置读取>'
$headers = @{ 'x-internal-token' = $PLATFORM_INTERNAL_TOKEN; 'Content-Type' = 'application/json' }

# 上传产物（dataBase64 由文件字节编码生成）
Invoke-RestMethod -Uri "$BASE/internal/workspace/artifacts" -Method Post -Headers $headers `
  -Body (@{ sessionId = 'session-xxxx'; relPath = 'out/report.md'; dataBase64 = '<Base64>' } | ConvertTo-Json)

# 列出会话产物
Invoke-RestMethod -Uri "$BASE/internal/workspace/artifacts/session-xxxx" -Headers @{ 'x-internal-token' = $PLATFORM_INTERNAL_TOKEN }
```

```powershell
# curl 对照（按 checksum 下载）
C:\Windows\System32\curl.exe -H "x-internal-token: $PLATFORM_INTERNAL_TOKEN" `
  "$BASE/internal/workspace/artifacts/session-xxxx/<sha256 hex>" -o artifact.bin
```

#### 3.10.9 证据登记

- **【实测】** 2026-11-25 测试 VM k3s：真实 turn 两产物（`report.md` 85B、`out/note.txt` 29B）经本族端点落盘；内部端点桥 sid / 平台 sid 清单均 200 两条，门户清单 / 单文件 / ZIP 四方 sha256 一致；证据 `_probe/workspace-archive/`（`e2e-portal-list.json`、`e2e-internal-list.json`、`e2e-internal-list-platformsid.json`、`e2e-download.json`、`sha256.txt`、`e2e-portal-zip.json`）。
- **【单测】** 端点鉴权 / 入参校验 / 404、产物上传去重与清单、桥出站路径 / 请求体 / 令牌头 / 500 与超时失败口径 / 日志脱敏，见 `archive.controller.test.ts`、`http-archive-hook.test.ts`、`archivist-diff.test.ts`；别名解析命中 / 未命中回退 / list 与 download 同源见 `archive-alias.test.ts`。平台包主树 307 passed / 7 skipped、部署源 371 passed / 7 skipped（`unit-platform-core.log`）。
- **【代码推导】** 整包归档代次管理、清单 HMAC 摘要、restore 暂存原子替换口径，依据 `workspace-archive.service.ts` 与 `archive.types.ts`。
- **【已知缺口】** MinIO 后端路径未 live 验证；缺口 C（会话句柄 / 映射内存态，重启后丢失）尚未修复，见 §3.10.6 与链路文档 §4.1。

---

## 4. 契约④：桥 → dsh 引擎进程（现行 sdk-app 常驻宿主；headless 为 legacy）

源码：`packages/engine-bridge/src/runner.ts`（`buildArgv` / `startTurn`）、`sdk-host.ts`（宿主 argv / 进程池）、`config.ts`。

### 4.0 现行形态：sdk-app 常驻宿主（默认）

| 维度 | 现行（默认 `sdk-host`） | legacy（`DSH_LEGACY_HEADLESS=1`） |
|---|---|---|
| 进程形态 | SDK 常驻宿主，一进程可挂多个会话 | 每 turn 一个独立 headless 进程 |
| argv | `--profile <DSH_SDK_PROFILE，缺省 sdk> --patch <patch文件>` | `--profile headless --json [--session-id <dshSid>] -` |
| 生命周期 | 进程池管理：池键=（profile × 模型路由 × 预设）；会话引用归零后空闲 300000ms（5 分钟）摘除；池上限 16，满池且有引用返回 `POOL_FULL`；心跳静默 120000ms 判失活强杀；连续崩 3 次标记 `unavailable` | turn 结束即退出 |
| 续接 | 宿主被回收或桥重启后，必须先 `session/resume` 再 `session/query`（B30-I27） | 依赖 DSH 会话事件 + `--session-id` |
| 上下文注入 | 无旁路：只能 `session/prompt`（真实 user 消息），或预设 system 段静态部分、工具返回（tool result） | 同左 |
| 热加载 | 无；profile / patch 变更由新进程带入 | 无 |
| 方法表（0.2.3-alpha.3） | `initialize`、`session/prompt`、`session/query`、`session/resume`、`session/wait`、`session/working-directory/get|set`、`shutdown` | 不适用（stdio 线协议） |

> 三条硬约束（B33-C07）：① 池上限 16，且 `initialize` 只握手一次并绑定 provider 与 model，故一进程只服务一条路由、一进程一预设；② 反向请求 `approval/request`、`user-question/ask` 当前无人应答、帧被直接丢弃，工具调用会一直等到 turn 120s 无输出被 `IDLE_TIMEOUT` 收尾（该缺口单独立项）；③ stdout 只走协议解析、stderr 才是日志出口，子进程里任何 `console.log` 都会污染协议流，且没有开关。

---


### 4.1 命令行形态

以下仅为 **legacy headless** 形态（现行 sdk-app 形态见 §4.0）。每 turn spawn 一次独立 headless 进程（无热加载，patch / 插件 / 令牌变更由下一轮新进程带入）：

```text
dsh [--patch <patch文件>] --profile headless --json [--session-id <dshSid>] -
```

> `dsh` 可执行命令由配置 `DSH_BIN`（缺省 `dsh`）给出；可含前缀参数。

### 4.2 参数含义

| 参数 | 是否出现 | 含义 |
|---|---|---|
| `--patch <file>` | 条件出现 | 当轮合成的会话级 patch 文件；未绑定 / 绑定链未启用时回退静态 base patch（配置 `DSH_PATCH_PATH`，缺省 `/opt/dsh/patch.yml`）；base patch 不存在则按默认 profile 启动并记 WARN |
| `--profile <headless|sdk>` | 固定 | legacy 形态固定 `headless`；现行 sdk-app 形态取 `DSH_SDK_PROFILE`（缺省 `sdk`）。平台不依赖 DSH GUI / 桌面端 |
| `--json` | 固定 | stdout 输出 NDJSON 事件流 |
| `--session-id <dshSid>` | 条件出现 | 续接既有 DSH 磁盘会话；首轮尚未拿到原生 `session` 事件前 `dshSid` 为 `null`，不带此参数 |
| `-` | 固定 | 从 stdin 读取本轮输入 |

### 4.3 `--patch` 合成规则

- **合成时机**：每 turn spawn 前，按当轮绑定记录合成；产物落盘到 `<patchStateDir>/<sessionId>/patch.yml`（权限 `0600`），`--patch` 指向该文件。
- **合成组成**：base patch（镜像内置 / 配置覆盖）＋ 已授权插件 mcp 片段（验签通过）＋ tokenRef 解析结果（仅引用句柄，明文令牌不落 patch）＋ 开关项。
- **叠加顺序**：沿用 DSH 既有加载链（bundle → profile 用户层 → home 层 → `--patch` 覆盖层）；本契约只约束进入覆盖层的内容，不改 DSH 内部叠加算法。
- **fail-closed**：片段验签失败 / 不在交集、tokenRef 解析失败、合成落盘失败 → 该 turn 失败，不下发残缺 patch；base patch 缺失不阻断，回退默认 profile 并记 WARN。
- **复用纪律**：同 sessionId 续接时，patch 不沿用上一轮磁盘产物，按续接时刻最新绑定与配置重新合成。

### 4.4 stdin 输入契约

- 适配器把 `TurnRequest.messages` 最后一条 user 消息拼装为 `input`（字符串取 `content`；数组内容件取 `type=text` 的 `text` 拼接 trim）。
- 桥写入：`child.stdin.write(input)` 后 `child.stdin.end()`；stdin 关闭即本轮输入结束。
- 除 `input` 外，turn 消息历史不单独透传；多轮上下文由引擎侧磁盘会话携带。

### 4.5 stdout NDJSON 事件类型与末帧

stdout 按行 NDJSON；空行 / 心跳注释行跳过。事件类型与归一映射（DSH 原生 → `EngineEvent`）：

| DSH 原生事件 | 归一事件 | 关键字段 / 备注 |
|---|---|---|
| `bridge.session`（桥补首行） | `session.opened` | 单 turn 内去重，仅首条出站 |
| `session` | `session.opened` | 携带 `sessionId`；桥据此回填 `dshSid` |
| `status`（`turn_start` / `step_start` / `step_end` / `turn_end`） | 不外显；`reason.kind=error` 时归一为 `error` | `step_end.usage` 归入状态并回填后续 `stream.done.usage` |
| `thinking` | `stream.delta`（`kind=thinking`） | 思考链，`index` 递增 |
| `text` | `stream.delta`（`kind=text`） | 正文 |
| `tool_call` | `tool.call` | `callId→toolCallId`、`tool→name`、`input→arguments` |
| `tool_result` | `tool.result` | `status=completed→ok=true`；`result→content`；`name` 桥侧未回传留空 |
| `final` | `stream.done` | `text`；有工具调用 `finishReason=tool_calls`，否则 `stop`；携 usage；置 `finished` |
| `error`（原生 / `status.reason.error`） | `error` | `code` 缺省 `UNKNOWN`，`retryable=false` |
| 未知类型 / 非对象 | 忽略（`null`） | 不阻断流 |

**末帧约定**：

- 正常结束：`final` 帧 `{ "type": "final", "text": "<全量正文>" }`，其后进程退出码 0，桥 `sink.end()` 关流。
- 进程退出但未收到 `final`：适配器在兜底路径补一条 `error` 事件（`ENGINE_UNAVAILABLE`，retryable=true），此前已产出事件保留。
- 异常退出：桥下发错误事件 `{ "type": "error", "code": "ABNORMAL_EXIT", "message": "dsh 进程退出 code=<code> signal=<signal>", "stderr": "<尾部 stderr, 截断 8192B>" }`。

### 4.6 进程级错误事件

| 场景 | 事件 code | 说明 |
|---|---|---|
| spawn 失败（命令起不来） | `SPAWN_FAILED` | `message` 带启动错误 |
| spawn 进程 `error` | `SPAWN_ERROR` | 同上，可附 `stderr` |
| 空闲超时（无 stdout 超过 `idleTimeoutMs`，缺省 120000ms） | `IDLE_TIMEOUT` | 杀进程并下发错误事件 |
| 客户端断连 | `CLIENT_ABORTED` | 终止该会话全部活动 turn |
| 子进程非 0 退出 | `ABNORMAL_EXIT` | 附退出码 / 信号 / stderr 尾部 |

### 4.7 实测 / 证据登记（契约④）

- **【代码推导】** argv 拼装、stdin 写入、事件类型与末帧字段，依据 `runner.ts` `buildArgv` / `startTurn` 与 `packages/shared/src/engine/bridge-events.ts` 归一规则。
- **【单测】** 断流无 `final` 兜底、非法 NDJSON → `PROTOCOL_ERROR`、空闲超时 `STREAM_TIMEOUT`、工具事件透传覆盖见 `packages/platform-core/src/engine/dsh-bridge.adapter.test.ts` 与 `packages/shared/src/engine/bridge-events.test.ts`。
- **【实测】** 真机 dsh headless 一轮工具调用 → 正文 → `final` 的 NDJSON 序列，见 `docs/engine-adapter-phase1.md` §7.5 与 `docs/scheduler-phase1-receipt.md` 真机证据。

---

## 5. 横切语义：幂等、超时与重试建议

### 5.1 幂等语义

| 操作 | 幂等口径 |
|---|---|
| `allocate` | 同 sessionId 粘滞；重复分配返回既有实例（`created=false`） |
| `release` | 404 视为幂等成功；重复关闭桥会话 404 放行 |
| 桥 `DELETE` | 默认保留目录；重复删除 404 放行；`purge=1` 重复执行以目录已不存在为准 |
| 会话 `open` | 带显式 `sessionId` 为续接；重复 open 复用既有登记，不重建 |
| 绑定 `POST /bind` | 每次递增 `patchGeneration`；整条 fail-closed，不产出部分授权 |
| 令牌签发 | 主 / 派生令牌明文仅签发响应返回一次；库存只存 hash；吊销后派生联动失效 |

### 5.2 超时与重试建议

| 链路 | 超时配置 | 重试口径 |
|---|---|---|
| 门面 → 引擎流 | `engine.stream.idleTimeoutMs`（缺省 120000ms）空闲超时；`engine.stream.heartbeatMs` 心跳 | 空闲超时归 `STREAM_TIMEOUT`（retryable）；客户端断连不重试 |
| resolver → 调度器 | `engine.timeoutMs`（缺省 30000ms） | 连接不可达归 `ENGINE_UNAVAILABLE`（retryable）；429 `POOL_QUEUE_FULL` 按 `retryAfterSeconds` 退避，resolver 自身不无限重试 |
| 调度器恢复等待 | `restoreRetryIntervalMs`（500ms）× `restoreMaxAttempts`（20 次） | `SESSION_RESTORE_PENDING` 有界轮询；耗尽判不可重试 |
| 桥 turn | `idleTimeoutMs`（缺省 120000ms） | 断流 / 无 final 兜底 error；适配器侧不自动重发 turn |

**建议**：调用方对 5xx / `ENGINE_UNAVAILABLE` / `STREAM_TIMEOUT` 做指数退避重试；对 `POOL_QUEUE_FULL` 按建议等待秒数重试；对 `MISSING_CREDENTIAL` / `PROTOCOL_ERROR` / `SESSION_CLOSED` / `CLIENT_ABORTED` 不重试（不可重试或不可恢复）。

### 5.3 失败模式表

| 触发位置 | HTTP / 事件 | code | retryable | 含义与处置 |
|---|---|---|---|---|
| 门面 | 401 | `UNAUTHORIZED` | 否 | Bearer 缺 / 错；检查 `facade.apiKey` 注入 |
| 调度器 | 401 | `unauthorized` | 否 | `X-Scheduler-Token` 缺 / 错；检查调度器令牌 |
| 调度器 | 400 | `bad_request` | 否 | `sessionId` 空 / state 枚举非法等入参错误 |
| 调度器 | 404 | `SESSION_NOT_FOUND` / `INSTANCE_NOT_FOUND` | 幂等放行 | 会话 / 实例已回收；release 按成功处理 |
| 调度器 | 429 | `POOL_QUEUE_FULL` | 是 | 排队满额；按 `retryAfterSeconds` 退避重试 |
| 调度器 | 429 | `SESSION_RESTORE_PENDING` | 有界重试 | 归档恢复未完成；轮询等待恢复完成 |
| 调度器 | 500 | `internal` | 是 | 调度器未处理异常；可重试并查调度审计 |
| 桥 | 400 | `INVALID_SESSION_ID` | 否 | sessionId 字符集非法（字母数字开头，含 `. _-`，≤128） |
| 桥 | 400 | `INVALID_CWD` | 否 | cwd 越出工作区根；改走会话目录内路径 |
| 桥 | 400 | `MISSING_INPUT` | 否 | turn `input` 缺省 / 空串 |
| 桥 | 400 | `INVALID_BODY` | 否 | 请求体非 JSON 对象 / 解析失败 |
| 桥 | 400 | `FORBIDDEN_ENV` | 否 | 请求 env 键名非法或命中敏感 / 受保护模式 |
| 桥 | 400 | `INVALID_PRINCIPAL` / `INVALID_TOKEN_INPUT` / `INVALID_FRAGMENT` / `INVALID_GENERATION` | 否 | 绑定 / 令牌 / 片段 / 代次入参非法 |
| 桥 | 401 | `UNAUTHORIZED` | 否 | 内部令牌缺 / 错；internal 与 bind 端点均校验 |
| 桥 | 403 | `FORBIDDEN_POLICY` | 否 | 片段验签 / 白名单 / 时效 / 主体 / nonce 重放拒绝 |
| 桥 | 403 | `FORBIDDEN_TOOL` | 否 | 请求工具不在平台 ∩ 插件 ∩ 令牌三级交集内 |
| 桥 | 404 | `SESSION_NOT_FOUND` / `NOT_FOUND` | 幂等放行 | 会话 / 桥句柄不存在 |
| 桥 | 409 | `SESSION_BUSY` | 否（换轮次重试） | 同 session 已有在途 turn；等本轮结束再发第二轮 |
| 桥 | 413 | `BODY_TOO_LARGE` | 否 | 请求体超 `maxBodyBytes`（缺省 1MiB） |
| 桥 | 500 | `PURGE_FAILED` | 否 | purge 目录重试后仍失败；不假成功，排查目录句柄 / 权限 |
| 桥 | 500 | `INTERNAL` | 是 | 未处理异常；查桥 stderr |
| 桥 | 501 | `MCP_DISABLED` | 否 | 桥未启用 MCP 绑定链（HMAC 密钥未配置） |
| 引擎事件 | error | `MISSING_CREDENTIAL` | **否** | provider 侧缺凭据：首次走到 provider 请求时抛出；桥启动时缺 `DOUBAO_API_KEY` 仅 WARN 不阻断。处置：检查部署 Secret 凭据注入，不在平台 / 桥侧补明文 |
| 引擎事件 / 适配器 | error | `ENGINE_UNAVAILABLE` | 是（5xx）/ 否 | 桥不可达、桥非 2xx、进程无 final 兜底等；按上游状态码区分 |
| 适配器 | error | `STREAM_TIMEOUT` | 是 | turn 流空闲超时或被中断 |
| 适配器 | error | `CLIENT_ABORTED` | 否 | 客户端断开，轮次已中止 |
| 适配器 | error | `SESSION_CLOSED` | 否 | 会话已关闭，句柄不存在 |
| 适配器 | error | `PROTOCOL_ERROR` | 否 | 桥事件行非法 JSON / allocate 响应缺 `engineUrl` |
| 桥子进程 | error | `SPAWN_FAILED` / `SPAWN_ERROR` / `ABNORMAL_EXIT` / `IDLE_TIMEOUT` | 视场景 | 见 4.6；`ABNORMAL_EXIT` 附 stderr 尾部 |

> 关于 **503**：当前自研链路代码未直接产生 503 状态码；若网关 / 代理层返回 503（上游暂不可用），调用方按 `ENGINE_UNAVAILABLE`（retryable）同类处理，纳入 5xx 退避重试口径。

---

## 6. 与旧文档差异（过时描述对照）

对照 `docs/engine-adapter-contract-v0.md`（下称 v0）与 `docs/engine-adapter-phase1.md`（下称 phase1）。下列旧描述已被当前实现取代，对接时以本文为准。

### 6.1 桥线路径与请求体（v0 §3 草案已过时）

| 旧文档描述 | 当前实现 |
|---|---|
| v0 §3.1 创建会话 `POST /api/v1/sessions`，体 `user_id / project_id / session_id / model / system_prompt / labels / metadata` | 实际 `POST /v1/sessions`，体 `{ sessionId?, cwd?, env? }`；`model / systemPrompt / labels` 不进桥请求体，归属平台会话登记层 |
| v0 §3.2 流式 `POST /api/v1/sessions/{id}/turns`，体 `{ turn_id, messages, tools }` | 实际 `POST /v1/sessions/{sid}/turns`，体 `{ input, stream?, turnId? }`；消息历史不单独透传，多轮上下文走磁盘会话 |
| v0 §3.3 关闭 `POST /api/v1/sessions/{id}`，体 `{ reason }` | 实际 `DELETE /v1/sessions/{sid}`；`purge=1` 查询参数显式清目录；`reason` 不进桥体 |
| v0 §3.1 响应 `{ session_id, engine_ref, created_at }` | 实际 `{ sessionId, cwd }`；`engineRef` 是平台适配器侧拼装的 `<engineUrl>#<bridgeSessionId>`，不是桥响应字段 |

### 6.2 事件与流格式（v0 §3.2 / §4 需更新）

| 旧文档描述 | 当前实现 |
|---|---|
| v0 示例帧混写 `type=stream.delta` 等归一事件与原生事件 | 桥 stdout 是 **DSH 原生 NDJSON**；归一为 `EngineEvent` 发生在 shared 层；门面 SSE 才是 `chat.completion.chunk`。三层不要混为一层 |
| v0 §4 "引擎内部执行的 tool-call 以 delta.tool_calls 外显，不再要求调用方二次执行" | 补充：外显与否由 `facade.toolCallMode` 控制；门户环境必须 `suppress`（不外显、`finish_reason` 归一 `stop`），`passthrough` 仅供 API / Agent 直连 |
| v0 §4 工具结果"空 delta.content 占位" | `passthrough` 模式仍发空 `content` 占位；`suppress` 模式连占位也抑制 |

### 6.3 调度器链路（phase1 §3.3 / §7.3 局部更新）

| 旧文档描述 | 当前实现 |
|---|---|
| phase1 §3.3 `markBusy` 404 视为降级成功 | 仍成立；补充忙锁成对时序：turn 开始 `busy=true`，全部退出路径 finally `busy=false`；`ttlSeconds` 当前适配器未传 |
| phase1 §7.3 示例 `schedulerUrl: http://127.0.0.1:8200` | 代码基址配置键不变；本机仿真实际端口 **8201**（`SIM_SCHEDULER_PORT`），真机地址由 overlay / Secret 注入，示例不写死 |
| phase1 §3.3 排队满额 429 `POOL_QUEUE_FULL` | 仍成立；补充新增 429 `SESSION_RESTORE_PENDING`（归档恢复未完成，有界轮询 allocate），与排队满额分开归因 |

### 6.4 patch 合成与绑定链（v0 §7 状态更新）

| 旧文档描述 | 当前实现 |
|---|---|
| v0 §7 标注"Phase 2 段 1 接口与 patch 合成契约，**未实现**" | 桥内绑定链已落地：`/v1/sessions/{sid}/bind`（GET/POST）、`/internal/mcp/*` 探针端点、`patch-synth` 合成与 0600 落盘；字段口径见本文 3.3 / 3.8 / 4.3 |
| v0 §7.2 "tokenRef 仅作引用句柄进入合成，明文令牌不落 patch" | 仍为硬约束；补充绑定校验链 fail-closed 口径（404 存在性 → 409 忙锁 → 策略 / nonce → 令牌 → 交集 → 落记录） |

### 6.5 已拍板的旧未决项（v0 §5 G-01 / G-02）

| 旧未决项 | 现状口径 |
|---|---|
| G-01 DSH 是否具备会话概念 | 现行为 sdk-app 常驻宿主（一进程多会话），legacy 为每轮独立 headless 进程；运行态在引擎内存、持久化真相在 C7（`DSH_SESSIONS` + `dsh_session_headers`），桥按 `sessionId` 续接、跨重启先 `session/resume`；平台句柄 `engineRef` 不透明 |
| G-02 单会话并发轮次是否允许 | 不允许：在途 turn 未结束 → 409 `SESSION_BUSY`；第二轮须等本轮收尾 |
| G-04 异常退出后可恢复性 | 能力位 `resume=true`；磁盘续接已实证（同进程两轮粘滞同 Pod）；跨重启内存登记丢失，依赖磁盘会话续接，该项遗留见 phase1 §9.4 |

### 6.6 口径仍沿用、未变的部分

- 记忆 / 四库只传 scope 对象 `{ platform, user, project, assistant }`，标识映射归 `dsh-mnemon`；mem0 字段不进上层契约（v0 §6.1）。
- 上下文压缩只改送入模型的视图，绝不回写门户 Mongo / 四库仓库（v0 §6.2）。
- 凭据只经部署 Secret 注入 Pod，平台 / 桥 / 适配器不持有明文、不进 patch / 日志 / 审计（v0 §7.1、phase1 §3.2）。

---

## 7. 证据等级与未实测项登记

### 7.1 本轮实测清单

| 契约组 | 接口 | 端口 | HTTP 码 | 证据文件 |
|---|---|---|---|---|
| ① 门面 | `GET /v1/models` | 3100 | 200（无令牌 401） | `evidence/models.json` |
| ① 门面 | `POST /v1/chat/completions`（SSE） | 3100 | 201 | `evidence/chat-sse.raw.txt`、`evidence/chat-sse.headers.txt` |
| ② 调度器 | `GET /v1/status` | 8201 | 200（无令牌 401） | `evidence/scheduler-status.json` |
| ③ 桥 | `GET /healthz` | 8199（临时探针） | 200 | `evidence/bridge-healthz.json` |
| ③ 桥 | `POST /v1/sessions` | 8199（临时探针） | 200 | `evidence/bridge-open.json` |
| ③ 桥 | `POST /v1/sessions/{sid}/turns` | 8199（临时探针） | 200 | `evidence/bridge-turns.ndjson`、`evidence/bridge-turns.headers.txt` |
| ③ 桥 | bind 无令牌 / DELETE 两次 / cwd 越界 / 续接 open | 8199（临时探针） | 401 / 204 / 404 / 400 / 200 | 控制台留存，见 3.9 表 |

### 7.2 未实测项与原因

| 项 | 证据等级 | 原因 / 替代证据 |
|---|---|---|
| 调度器真机 `allocate` / `release` / 忙锁粘滞 | 单测 + 历史真机证据 | 本机 8201 为仿真；真机暖池链路见 phase1 §7.5、scheduler-phase1-receipt |
| 桥真机 Pod 三接口直连 | 代码推导 + 单测 | 本机无常驻桥；临时探针 8199 覆盖线格式；真机证据见 phase1 §7.5 |
| internal 五个端点（restore / archive-status / 令牌 / 签名） | 代码推导 + 单测 | 探针实例未启用 MCP 链；bind.http.test.ts 覆盖令牌 / 片段 / 绑定校验 |
| 429 `POOL_QUEUE_FULL` / `SESSION_RESTORE_PENDING` 真机路径 | 单测 + 代码推导 | 8 实例暖池上无法强制构造满队；resolver 单测覆盖映射 |
| 非流式聚合 JSON 响应 | 代码推导 | 当前实现不区分 `stream` 取值，一律 SSE；非流式 JSON 尚未实现 |
| dsh 子进程 argv 合成与末帧字段 | 代码推导 + 单测 | 见 4.7 登记 |

### 7.3 自检口径

- 四组契约齐全：① 门面、② 调度器、③ 桥、④ dsh 子进程，分别见第 1 / 2 / 3 / 4 章。
- 示例地址与令牌全部变量占位；文档正文与示例不含真实 token / 密码 / 凭据明文。
- internal 路由与公网边界已在 3.1 / 3.8 明确标注。
