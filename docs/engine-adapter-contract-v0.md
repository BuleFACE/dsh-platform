# 引擎适配器契约 v0（session.open / session.close / stream / tool-call / event）

> 代码位置：`packages/shared/src/engine/types.ts`（类型定义）、`packages/shared/src/engine/mock-adapter.ts`（参考实现）
> OpenAI 兼容 facade：`packages/shared/src/facade/openai.ts` + `packages/platform-core/src/facade/facade.controller.ts`

## 1. 设计原则

1. **DSH 只是引擎**：平台不假设引擎有 UI、有会话管理、有用户体系。适配器是唯一耦合面。
2. **五类原语封闭**：适配器对外只暴露 `openSession` / `closeSession` / `streamTurn` / `tool-call`（事件 + 可选代执行）/ `EngineEvent` 事件流。新增能力先改契约，不在实现里偷偷加语义。
3. **句柄不透明**：`SessionHandle.engineRef` 为 engine 侧引用（Pod 名 / 远端 id / 进程号），平台高层不得解析。
4. **环境差异零代码**：`baseUrl`、超时、心跳、模型清单全部来自 `config/`，适配器构造函数不接受硬编码常量。
5. **可证伪**：每个原语都能用 mock 适配器在单测中断言事件顺序（见 `mock-adapter.test.ts`，5 例）。

## 2. 类型骨架

```ts
interface SessionHandle {
  sessionId: string;      // 平台侧会话 id（唯一）
  engineRef: string;      // 引擎侧不透明引用
  userId: string;
  projectId?: string;
  status: 'opening'|'ready'|'busy'|'closing'|'closed'|'failed';
  createdAt: string;      // ISO8601
}

interface EngineAdapter {
  readonly kind: string;                    // 'dsh-http' | 'mock'
  readonly capabilities: EngineCapabilities; // streaming/toolCall/cancel/resume/multiTurn
  openSession(req: SessionOpenRequest): Promise<SessionHandle>;
  closeSession(handle: SessionHandle, reason?: string): Promise<void>;
  streamTurn(handle: SessionHandle, turn: TurnRequest): AsyncIterable<EngineEvent>;
  cancelTurn?(handle: SessionHandle, turnId: string): Promise<void>;
  executeTool?(handle: SessionHandle, call: ToolCallRequest): Promise<ToolCallResult>;
  healthCheck?(): Promise<EngineHealth>;
}
```

`EngineEvent` 六型（事件即原语五）：

| 事件 | 语义 | 关键字段 |
|---|---|---|
| `session.opened` | 会话就绪（等价 open 的异步确认） | sessionId / engineRef / at |
| `stream.delta` | 增量文本 | turnId / index / text |
| `tool.call` | 引擎请求调用工具（原语四入站） | call.toolCallId / name / arguments |
| `tool.result` | 工具执行结果（可由引擎或平台回填） | result.ok / content / durationMs |
| `stream.done` | 轮次结束 | text 全量 / finishReason / usage |
| `error` | 失败，含 `retryable` 供调度器决策 | code / message / retryable |
| `session.closed` | 会话回收 | reason |

## 3. 会话 API 契约草案（平台 ⇄ 引擎，HTTP wire 形态）

> 以下为适配器 `dsh-http` 期望的线格式草案，字段以 dsh-api 的封装习惯为参考，**待任务一实测 DSH headless 后校正**。路径全部来自配置 `engine.paths`。

### 3.1 创建会话

```
POST {engine.baseUrl}/api/v1/sessions
Content-Type: application/json

{
  "user_id": "u-1024",
  "project_id": "38437172170972162",
  "session_id": null,            // 幂等重放时由平台给定
  "model": "dsh-default",
  "system_prompt": "...",
  "labels": { "pool": "warm", "tenant": "dsh" },
  "metadata": { "trace_id": "..." }
}
```

响应：

```json
{ "session_id": "s-9f2c", "engine_ref": "pod/dsh-warm-3", "created_at": "2026-11-22T08:36:03Z" }
```

### 3.2 流式对话（SSE）

```
POST {engine.baseUrl}/api/v1/sessions/{id}/turns
Accept: text/event-stream

{ "turn_id": "t-1", "messages": [{ "role": "user", "content": "你好" }], "tools": [...] }
```

事件帧（`data:` 行内为 `EngineEvent` JSON）：

```
data: {"type":"stream.delta","sessionId":"s-9f2c","turnId":"t-1","index":0,"text":"收到"}
data: {"type":"tool.call","sessionId":"s-9f2c","turnId":"t-1","call":{"toolCallId":"t-1-1","name":"file.read","arguments":{"path":"/tmp/a"}}}
data: {"type":"stream.done","sessionId":"s-9f2c","turnId":"t-1","text":"...","finishReason":"stop"}
data: [DONE]
```

### 3.3 关闭会话

```
POST {engine.baseUrl}/api/v1/sessions/{id}
{ "reason": "idle-ttl" }
```

## 4. OpenAI 兼容 facade（供 LibreChat custom endpoint）

| 端点 | 行为 |
|---|---|
| `GET {facade.basePath}/models` | 返回 `object:list`，模型清单来自 `facade.models` 配置 |
| `POST {facade.basePath}/chat/completions` | 每次请求 openSession → streamTurn → closeSession，事件映射为 `chat.completion.chunk` |

事件映射：

| EngineEvent | OpenAI chunk |
|---|---|
| 首帧 | `delta.role = assistant` |
| `stream.delta` | `delta.content` |
| `tool.call` | `delta.tool_calls[{index,id,type:function,function:{name,arguments}}]` |
| `tool.result` | 空 `delta.content` 占位（结果不回传前端，见差距 G-06） |
| `stream.done` | `finish_reason` + `usage` |
| `error` | `data: {"error":{...}}` + 仍发 `[DONE]` |

**实测样例**（本机，`DSH_ENV=local`，mock 引擎）：

```
$ curl -N -X POST http://127.0.0.1:3100/v1/chat/completions \
    -H "content-type: application/json" \
    -d '{"model":"dsh-default","messages":[{"role":"user","content":"你好"}],"stream":true}'

data: {"id":"chatcmpl-1795336576-asdlia","object":"chat.completion.chunk",...,"delta":{"role":"assistant","content":""},"finish_reason":null}
data: {...,"delta":{"content":"收到"},...}
...
data: {...,"delta":{"tool_calls":[{"index":0,"id":"turn-2-tool-1","type":"function","function":{"name":"file.read","arguments":"{\"path\":\"/tmp/mock.txt\"}"}}]},...}
data: {...,"delta":{},"finish_reason":"tool_calls","usage":{"prompt_tokens":12,"completion_tokens":10,"total_tokens":22}}
data: [DONE]
```

证据：16 帧、`[DONE]` 收尾、`curl` 全程 1180 ms（含进程冷启动，mock 每 token 15ms）。

## 5. 尚未定稿（等任务一实测补）

| 编号 | 待定项 | 影响 |
|---|---|---|
| G-01 | DSH headless 是否具备“会话”概念（还是每次调用独立进程） | 决定 session.open 是真会话还是平台侧逻辑容器 |
| G-02 | 单会话并发轮次是否允许 | 决定 `SESSION_BUSY` 是否必须 |
| G-03 | 引擎侧 MCP 工具链是静态（按模板）还是可按 turn 动态注入 | **结论：按 turn 动态注入**。桥在 spawn 子进程时按 turn 设置 `DSH_PATCH_PATH=/run/dsh/sessions/<sid>/patch.yml`（tmpfs，0600），内容 = base patch + 已授权插件的 mcp 片段 + tokenRef 解析；验证方式：两个不同 patch 各跑一轮，观察插件清单变化。 |
| G-04 | 会话异常退出后的可恢复性（进程重启后能否按 sessionId 续上） | 决定 `capabilities.resume` 取值与调度策略 |
| G-05 | 首 token 时延与内存占用基线 | 决定暖池规格（副本数 / requests / limits） |

## 6. 边界声明（Phase 1 评审补充，2026-11-22）

### 6.1 记忆链路
- 记忆写入/召回一律经 `dsh-mnemon` 的 `memory.add` / 召回接口；适配器、门户与插件只传 **scope 对象** `{platform, user, project, assistant}`，不得自行拼 mem0 标识（app_id / user_id / agent_id 的映射由 `dsh-mnemon` 负责）。
- `mem0` 仅作 provider 之一；其字段、容量限制、错误码一律不进上层契约。
- 日志与审计中的 `scope` 字段语义 = 传给 dsh-mnemon 的作用域对象，不是 mem0 标识。
- 现状核查（2026-11-22）：`packages/platform-core/src`、`packages/shared/src` 中 `mem0` / `mnemon` / `prestep` / `self-iteration` 关键字 **0 命中**——既无 mem0 直连（SDK/HTTP），也无插件侧自拼 user 标识。

### 6.2 上下文压缩边界
- facade 是**无状态透传**、不持久化消息；`billion-context` 类压缩只作用于“送入模型的上下文视图”，**绝不回写 LibreChat MongoDB 原始消息**；插件对会话原文零写入。
- 后续四库网关落地时，本条作为硬约束写进网关实现与测试。

### 6.3 DSH 内部编排边界
- prestep orchestrator 与 self iteration 的**内部逻辑在 DSH 侧**（另有并行线重构）；适配器与平台只保留接口与透传，不实现其内部逻辑。现状核查：本仓库无这两块实现代码。
