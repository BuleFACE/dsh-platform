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
- prestep orchestrator 与 self iteration 的**内部逻辑在 DSH 侧**（另有并行线改造）；适配器与平台只保留接口与透传，不实现其内部逻辑。现状核查：本仓库无这两块实现代码。

## 7. prestep 注入与 patch 合成契约（Phase 2 段 1 预留，**未实现**）

> **状态：Phase 2 段 1（M2.4）接口与 patch 合成契约，未实现。** 本节只定注入面、合成契约、生命周期、接口边界与兼容口径；prestep / self-iteration 的内部算法由并行线改造，不在本节描述或约束（沿用 §6.3 边界）。
> 既有事实基线：桥每 turn spawn 子进程；`/workspace` 与 env 透传已就绪（Phase 1.x，见 `docs/phase1-interfaces.md` §1、`docs/phase2-backlog.md` 第三节）；headless 每轮独立进程，patch / 代码改动必须新进程才生效（`docs/dsh-plugin-runtime-facts.md` Q8）。

### 7.1 注入面（允许 / 禁止）

平台侧允许进入引擎子进程的输入，仅限下表白名单类别；白名单之外一律不进 patch、不进进程环境。

| 类别 | 允许进入 | 禁止进入 |
|---|---|---|
| 作用域 | scope 对象 `{platform, user, project, assistant}`，由上游会话服务 / 四库网关解析后透传；标识映射归 `dsh-mnemon`（§6.1） | 平台 / 桥 / 适配器自拼 mem0 标识（app_id / user_id / agent_id）；跨会话缓存 scope |
| 工作区 | 仅目录约定引用：cwd = `<workspaceRoot>/<sessionId>`，会话目录内 `work/`、`out/`、`in/`（规则见 `docs/phase1-interfaces.md` §1，本节不重复定义） | 平台侧直接写 `/root/.dsh` 等 DSH 内部状态；越出工作区根的路径（`..`、绝对路径，沿用 `INVALID_CWD` 校验） |
| 进程环境 | 仅配置 env 白名单内的键；凭据类 env（如 `DOUBAO_API_KEY`）由调度器 / Secret 注入 Pod，不经平台与桥持有明文（口径见 `docs/engine-adapter-phase1.md` §3.2） | 白名单外任意 env 透传；凭据明文写进 patch 文件、日志、审计或响应；平台 / 桥缓存 provider 明文凭据 |
| 插件与令牌 | 已授权插件的 mcp 片段（验签通过后）；tokenRef 仅作引用句柄进入合成，明文令牌不落地 | 未验签片段、未授权工具集；运行中子进程内热插拔插件 / 令牌 |
| 开关 | prestep / self-iteration 启停与预算类开关，值来自 config + overlay（§7.5） | 开关常量写死在适配器 / 桥代码里 |

不变量：patch 合成产物中不出现 provider 明文；审计只记插件、令牌主体引用、工具名与调用结果，令牌不落日志（口径见 `docs/phase2-backlog.md` §2.1 增量 6）。

### 7.2 patch 合成契约

**合成时机**：每 turn spawn 子进程**之前**，由桥按当轮绑定状态合成；合成产物落 tmpfs，`DSH_PATCH_PATH` 指向该文件（沿用 G-03 结论与 `docs/phase1-interfaces.md` §1 预留段）。落盘位置、文件权限沿用现有约定：`/run/dsh/sessions/<sid>/patch.yml`（tmpfs，0600）；patch 文件在 tmpfs 内，不属于会话工作区目录，不随 `out/` 打包。

**合成组成**：base patch ＋ 已授权插件 mcp 片段 ＋ tokenRef 解析结果 ＋ prestep 相关开关。patch 叠加顺序以 DSH 既有加载链为准（bundle → profile 用户层 → home 层 → `--patch` 覆盖层，见 `docs/dsh-plugin-runtime-facts.md` Q7）；本契约只约束进入覆盖层的内容，不改 DSH 内部叠加算法。

**合成输入表**（字段 / 来源 / 必填 / 默认 / 生效时机）：

| 字段 | 来源 | 必填 | 默认 | 生效时机 |
|---|---|---|---|---|
| base patch | 镜像内置 base patch；路径可由配置覆盖 | 否 | 镜像内默认 patch（`/opt/dsh/patch.yml`，`DSH_PATCH_PATH` 缺省值） | 每 turn 合成时并入 |
| 已授权插件清单 + mcp 片段 | 会话 bind 记录（插件名 / 版本 / mcp 标记）＋ 插件库存验签 | 否 | 空集：不注入任何插件片段 | **下一轮生效**：bind 变更后的首个 turn |
| tokenRef | 会话 bind 记录 → 令牌解析（库存 / 托管；派生策略见 §7.6 未决点） | 否 | 空：不解析、不注入凭据 env | **下一轮生效**；解析结果仅进当轮合成 |
| prestep / self-iteration 开关 | config `engine` 段 + local/test/prod overlay | 否 | 配置默认值（具体默认由插件线配置分区定，本节不取值） | **下一轮生效**：spawn 前读取 |
| scope 对象 | 会话服务 / 四库网关解析后透传 | 否 | 空对象；缺失时的 fail-open 口径归插件线（`docs/agent-memory-plugin.md` §4.12） | **下一轮生效** |
| env 白名单 | config `engine.envAllowlist`（键名清单，实现期补齐） | 否 | 空清单：除调度器 Secret 注入的凭据 env 外不透传业务 env | 每 turn spawn 前过滤进程环境 |

**失败语义（明确选择：fail-closed，合成失败则该 turn 失败）**：

| 失败点 | 语义 |
|---|---|
| 插件 mcp 片段验签失败 / 不在平台允许集 ∩ 插件声明集 ∩ 令牌授权集交集内 | **fail-closed**：不剔除该插件后继续，该 turn 失败，归一为 `error` 事件 |
| tokenRef 解析失败（过期 / 库存缺失 / 派生失败） | **fail-closed**：不注入空凭据放行，该 turn 失败；`error` 带可重试标记由调度器决策 |
| 合成产物落盘失败（tmpfs 不可写 / 权限异常） | **fail-closed**：该 turn 失败，不下发残缺 patch |
| base patch 缺失 / 不可读 | 不阻断：回退镜像内默认 patch，记 WARN（§7.5 兼容默认） |
| 配置开关缺失 | 不阻断：取配置默认值 |

选择理由：per-turn 合成是工具集与授权的一致边界；降级为“剥掉插件 / 片段继续跑”会导致当轮工具集、令牌授权与 bind 记录不一致，令牌解析失败时放行等同凭据边界失守。合成器不产出“部分授权”的 patch。

### 7.3 生命周期

- **读取时机**：每 turn spawn 前，桥读取当轮 bind 记录（tokenRef、插件清单、`authExpiresAt`、`patchGeneration`，线格式预留见 `docs/phase1-interfaces.md` §1）与配置开关，再合成。
- **生效时机：下一轮生效。** 插件 / 令牌 / 开关变更只更新 bind 记录与配置；已 spawn 的运行中子进程不受影响（headless 无 hmr，见 facts Q8），变更由后续 turn spawn 前的重新合成带入。不做运行中子进程热生效，不做延后应用。
- **会话续接复用**：同 sessionId 续接时，bind 记录随会话登记复用；patch 不沿用上一轮磁盘产物，按续接时刻最新绑定与配置重新合成。`patchGeneration` 随每次 bind 变更递增，用于判断当轮 patch 版本与“下一轮生效”是否已落地。
- **与 close / purge、工作区目录的关系**：只引用既有口径，本节不重复定义——close 默认保留会话目录、显式 `purge=1` 才删；工作区 `work/out/in` 与 per-session cwd 规则见 `docs/phase1-interfaces.md` §1 与 `docs/phase2-backlog.md` 第三节。patch 文件位于 tmpfs，随进程 / 会话结束回收，不进工作区目录、不进 `out/` 产物包。

### 7.4 接口边界（平台 ⇄ 桥；内部实现不在契约内）

| 侧 | 职责 | 不做 |
|---|---|---|
| 平台（platform-core / 适配器） | scope 解析与透传；插件授权清单与 bind 记录；tokenRef 库存与解析调用；开关配置；审计落库（插件 / 令牌主体引用 / 工具名 / 结果，令牌不落日志） | 不直写 DSH 内部状态；不持有凭据明文；不参与 patch 文件内部拼装 |
| 桥（engine-bridge） | 每 turn 合成 patch 并落盘；设置 `DSH_PATCH_PATH`；env 白名单过滤；把 bind 记录 / 解析结果转成覆盖层内容；失败按 §7.2 fail-closed 归一 | 不决定授权策略；不缓存明文令牌；不改 DSH 内核 |
| prestep / self-iteration（DSH 侧并行线） | 内部编排、召回 / 反思 / 进化算法、预算与降级阈值 | **不在本契约内**：本节只约定其输入（scope、开关、网关 plan 候选）、输出（注入块 / 审计指标）与既有不变量（prestep 只读链路、不写 runtime memory，见 `docs/agent-memory-plugin.md` §7）；内部算法、阈值、模型选型由并行线文档约束 |

### 7.5 变更与兼容

- **配置驱动零硬编码**：本节新增的开关、env 白名单、patch 路径覆盖键，必须进 `config/base.yaml` 对应段（归属 `engine` 段，见 `docs/phase1-interfaces.md` §5 配置段所有权）并在 `config/local.yaml` / `config/test.yaml` / `config/prod.yaml` overlay 按需写差异；环境变量覆盖走既有 `DSH__<SECTION>__<KEY>` 约定。禁止在适配器 / 桥代码里写死默认常量。
- **旧 patch 缺失默认行为**：无 bind 记录（Phase 1 桥 / 旧版会话）时，合成器产出仅含 base patch 的覆盖层；无 tokenRef 绑定则不注入插件片段与凭据 env；base patch 文件缺失时回退镜像内默认 patch（§7.2）。旧版桥无 bind 端点时按空绑定处理，不报错。
- **兼容纪律**：新增进入覆盖层的字段，先改本节契约再改实现；字段缺省按上表默认值收敛，不引入隐式透传。

### 7.6 未决点（登记，不在本段拍板）

- 令牌策略：按插件派生受限令牌 / 共享令牌 + 审计（`docs/phase2-backlog.md` §2.2 待拍板）；KMS / 密钥托管后置。
- 插件是否允许声明自建 MCP 端点（建议禁止，待拍板）。
- 具体配置键名与 env 白名单清单，待实现期补齐并落 config + overlay。
- prestep / self-iteration 内部算法、召回 / 反思预算、降级阈值、裁判模型选型，由并行线文档约束，本契约不取值。
- bind 端点线格式细节、`authExpiresAt` 过期后对新 turn 的处理（拒绝 / 降级），待实现期与插件线对齐。

## 8. 四库统一作用域与网关契约（M2.1 / M2.2）

> **状态：Phase 2 段 1：接口与 mock 骨架已落地；WeKnora / 准绳 / dsh-mnemon 真实端点、PG / Mongo 持久化、MinIO 属段 2。** 本节按段 1 落地实现书写，实现路径见各小节；不抄代码。
> 实现根：`packages/platform-core/src/fourlib/`、`packages/platform-core/src/gateway/`。既有边界沿用 §6.1（记忆链路）、§6.2（上下文压缩边界）。

### 8.1 作用域与资源类型

| 枚举 | 取值 | 实现 |
|---|---|---|
| Scope | `platform` · `assistant` · `user` · `project` | `fourlib/fourlib.types.ts` `SCOPES` |
| ResourceType | `memory` · `knowledge` · `rule` · `param` | 同上 `RESOURCE_TYPES` |
| 优先级（高 → 低） | `user → assistant → project → platform` | 同上 `SCOPE_PRIORITY` |

身份约束（内存校验与 SQL CHECK / 唯一约束双侧对齐，`fourlib.types.ts` `validateIdentity`、`fourlib/migrations/001_fourlib_resources.up.sql`）：

- `scope` / `resourceType` 必须在枚举内；空串、`null`、未知值拒绝（`FourLibValidationError`）。
- `key` 必须是非空字符串。
- `platform` 作用域 `scopeId` 必须为 `NULL`；`assistant / user / project` 必须携带非空 `scopeId`。
- 唯一键 `(resource_type, scope, scope_id, key)`：同作用域同 key 只存一条，重复 upsert 为覆盖更新（保留 `created_at`）。

### 8.2 上下文 `ScopeContext`（字段 / 来源 / 必填 / 默认 / 生效时机）

| 字段 | 来源 | 必填 | 默认 | 生效时机 |
|---|---|---|---|---|
| `userId` | 会话服务 / 网关上溯带入 | 否 | 缺省跳过 user 层 | 每次检索 / 写入随上下文带入 |
| `assistantId` | 同上 | 否 | 缺省跳过 assistant 层 | 同上 |
| `projectId` | 同上 | 否 | 缺省跳过 project 层 | 同上 |
| `platform` 层 | 恒在，`scopeId = null` | — | 恒可见 | 每次检索恒参与 |

不变量：上下文缺 actor 时跳过对应层、不报错；合并 / 解析结果只含当前上下文可见层，不携带其他用户 / 项目的资源（`fourlib/scope-context.ts` `contextLayers`）。

### 8.3 检索合并、参数解析与模板渲染

**合并（`fourlib/merge.ts` `mergeResources`）**：

1. 按 `user → assistant → project → platform` 逐层读取目标类型资源；
2. **同层去重**：同一作用域内同 key 只取第一条（唯一约束兜底，合并层再防御一次）；
3. **跨层归组**：同 key 跨层收集到 `layers`，顺序保持优先级；
4. **冲突判定**：各层 `value` 不一致 → `status = 'conflict'`，各方条目全部保留并记录来源 `scope`，**不静默覆盖**；`value` 一致 → `status = 'unique'`；
5. `active` 取最高优先级层资源供消费方直接使用；`conflicts` 为全部冲突条目。

**参数解析（`fourlib/params.ts` `resolveParams`）**：同顺序遍历，高优先层先占坑，低层同名不覆盖；高层缺键回退下层直到 `platform`；都没有则该 key 缺席。

**模板渲染（`fourlib/render.ts` `renderTemplate`）**：语法 `{{param:key}}`，key 字符集 `[A-Za-z0-9_.-]`；取值来自参数解析结果表，渲染器只接收当前上下文可见参数。未命中策略 `onMissing`：`keep`（默认，原样保留占位符并记入 `missing`）/ `empty`（替换空串）/ `throw`（抛 `FourLibValidationError`）。非法 / 未知占位原样保留。

### 8.4 四端口（上层只收 `ScopeContext`）

端口定义：`gateway/ports.ts`；装配：`gateway/gateway.ts` `createGateway({ fourlib, mnemon })`；fourlib 适配器：`gateway/fourlib-ports.ts`。

| 端口 | 方法 | 输入 | 输出 | 段 1 实现 |
|---|---|---|---|---|
| `MemoryPort` | `add(ctx, entry)` / `recall(ctx, query, limit?)` | `ScopeContext` + 写入条目 / 查询 | 写入无返回；召回 `MemoryRecallHit[]`（`source` 固定 `mnemon`） | `MnemonMemoryPort`（正式通路，§8.5）；`LocalFourLibMemoryPort` 仅本地 / 单测 mock |
| `KnowledgePort` | `list(ctx)` | `ScopeContext` | `MergedEntry[]` | `FourLibKnowledgePort`（fourlib 合并） |
| `RulePort` | `list(ctx)` | `ScopeContext` | `MergedEntry[]` | `FourLibRulePort`（fourlib 合并） |
| `ParamPort` | `resolve(ctx)` | `ScopeContext` | `Map<string, ResolvedParam>` | `FourLibParamPort`（参数优先级解析） |

边界：网关之外不出现 provider 字段；Scope → fourlib 作用域 / mnemon 后端的映射在端口内部完成；端口不感知 PG、不感知 MCP 令牌、不直连 LibreChat Mongo。

### 8.5 记忆通路硬约束（必经 dsh-mnemon）

- 写入：`MnemonMemoryPort.add` → `DshMnemonClient.add` → `MnemonTransport.add`（`memory.add`）；召回：`recall` → transport `memory.recall`。实现：`gateway/memory/mnemon-memory-port.ts`、`mnemon-client.ts`。
- mem0 等只是挂在 mnemon 之下的 `MnemonBackendProvider`（`gateway/memory/backends.ts`、`mem0-provider.ts`）；后端复制 / 检索在 mnemon 客户端内部完成，**网关端口不直连后端、不持有后端引用**。
- `LocalFourLibMemoryPort` 直写 fourlib 内存仓库，仅供本地形态与单测，**不作为正式记忆通路**。
- 与 §6.1 一致：适配器、门户、插件只传 scope 对象，不自行拼 mem0 标识；mem0 字段、容量限制、错误码不进上层契约。

### 8.6 上下文视图与压缩

- 视图装配（`gateway/context-view.ts` `assembleContextView`）：并行取 memory / knowledge / rules / params，输出只读 `ContextView` `{ context, memory, knowledge, rules, params, conflicts }`；冲突标出来源 scope 层，**不落库**。
- 压缩（`gateway/compressor.ts` `compressView`）：只作用于送入模型的上下文视图，产出新的视图对象；**不持有任何仓储 / Mongo 引用，绝不回写 LibreChat Mongo 或四库仓库**；落库只走显式写入端口。压缩上限 `maxMemory / maxKnowledge / maxRules / maxValueChars`。
- 与 §6.2 一致：压缩只改送入模型的上下文视图，插件 / 网关对会话原文零写入。

### 8.7 配置接入点（段 1 走 Options 注入，未接 loader / yaml；键名待主线统一接线）

| 键 | 用途 | 默认 / 备注 |
|---|---|---|
| `gateway.mnemon.endpoint` | mnemon HTTP 基址 | 无默认值，接线时注入 |
| `gateway.mnemon.timeoutMs` | mnemon 调用超时 | http 层缺省 5000ms |
| `gateway.mem0.endpoint` | mem0 后端基址 | 仅 mnemon 内部使用 |
| `gateway.mem0.apiKeyRef` | mem0 密钥引用名（不落明文） | 由密钥管理注入 |
| `gateway.mem0.timeoutMs` | mem0 调用超时 | 缺省 5000ms |
| `gateway.context.maxMemory` / `maxKnowledge` / `maxRules` / `maxValueChars` | 压缩上限 | `CompressOptions` 可传 |

### 8.8 段 1 落地与段 2 遗留

- **段 1 已落地**：类型 / 校验 / 内存 provider / 跨层合并 / 参数解析 / 模板渲染 / 四端口 / mnemon 通路骨架 / mem0 适配器 stub / 视图装配 / 压缩；证据与计数见 `_probe/phase2/segment1/fourlib-schema-receipt.md`、`gateway-token-receipt.md`。
- **段 2 遗留**：WeKnora（知识）/ 准绳（规则）真实端点接入；dsh-mnemon 真实 HTTP 端点字段对账（transport 已隔离，改动限 `mnemon-client.ts`）；fourlib PG provider 与迁移脚本执行；令牌 / 审计的 PG 持久化（见 §9.7）；MinIO 归存档线（`docs/phase2-backlog.md` 第三节）。

## 9. MCP 令牌与插件片段契约（M2.3）

> **状态：Phase 2 段 1：接口与 mock 骨架已落地；PG 持久化、真实插件包装载、KMS 托管属段 2。**
> 实现根：`packages/platform-core/src/mcp/`。与 §7.1 注入面、§7.2 patch 合成契约衔接：片段验签通过后，随下一轮 per-turn patch 合成进入引擎；令牌 / 明文不进 patch、日志、审计。

### 9.1 令牌模型（`mcp/tokens.ts`）

**主令牌 `MainTokenService`**：

- `issue(userId)` 返回 `{ tokenId, plaintext }`；明文格式 `<tokenId>.<secret>`，**只在签发响应返回一次**，内存中不落明文。
- 库存 `MainTokenRecord` 只存 `hash(scrypt) + salt`；`verify(plaintext)` 恒定时间比对，已吊销 / 错误 secret / 记录缺失返回 `null`；`revoke(tokenId)`；`list()` 导出不含明文 / hash / salt。
- 空 `userId` 签发抛 `McpTokenError`。

**派生令牌 `DerivedTokenService`**：

- 按 `{ mainTokenId, userId, pluginId, sessionId, server, allowedTools, ttlMs }` 签发；scope 限该 `server` + `allowedTools`；`expiresAt = 签发时刻 + ttlMs`，**TTL 跟会话**。
- `rotate(tokenId, ttlMs)`：签发新令牌并继承会话 / scope，`rotatedFrom` 指向旧令牌，旧令牌吊销；`revoke`；`auditExport()` 不含明文 / hash / salt。
- 非法入参（空 `userId` / `pluginId` / `sessionId` / `server`、非正 `ttlMs`、空 `allowedTools` 或含空串项）抛 `McpTokenError`；`mainTokenId` 必须反查到存在且未吊销的主令牌，且派生 `userId` 与主令牌主体一致，否则拒绝签发。
- `verify` 联动主令牌状态：主令牌一旦吊销 / 记录缺失，派生令牌立即返回 `null`，不沿用旧有效期；派生令牌自身过期或已吊销同样返回 `null`。

### 9.2 令牌字段表

**主令牌记录**

| 字段 | 来源 | 必填 | 默认 | 生效时机 |
|---|---|---|---|---|
| `tokenId` | 签发生成 `mt-<hex>` | 是 | — | 签发时 |
| `userId` | 调用方 | 是（空拒绝） | — | 签发时绑定 |
| `hash` / `salt` | scrypt 派生 | 是 | — | 库存持久；明文不落库 |
| `plaintext` | 签发返回 | — | — | 仅签发响应出现一次，内存不落明文 |
| `createdAt` / `revokedAt` / `lastUsedAt` | 服务端 | 否 | `null` | 校验 / 吊销 / 使用时更新 |

**派生令牌记录**

| 字段 | 来源 | 必填 | 默认 | 生效时机 |
|---|---|---|---|---|
| `tokenId` | 签发生成 `dt-<hex>` | 是 | — | 签发时 |
| `mainTokenId` / `userId` / `pluginId` / `sessionId` | 签发入参 | 是 | — | 签发时绑定，轮换继承 |
| `server` | 签发入参（限定 MCP server） | 是（空拒绝） | — | 轮换继承 |
| `allowedTools` | 签发入参（令牌授权工具集） | 是（非空） | — | 轮换继承；参与三级交集（§9.4） |
| `ttlMs` → `expiresAt` | 签发入参 / 服务端计算 | 是（> 0） | `expiresAt = now + ttlMs` | 过期即 verify 拒绝 |
| `rotatedFrom` | 轮换时写入 | 否 | `null` | 指向被轮换的旧令牌 |

### 9.3 插件片段 `mcp.fragment.yml`（`mcp/fragment.ts`）

**片段字段表**

| 字段 | 来源 | 必填 | 默认 | 生效时机 |
|---|---|---|---|---|
| `endpoint` | 片段声明 | 是 | — | 验签 + 白名单通过后，随下一轮 patch 合成（§7.2） |
| `tokenRef` | 片段声明 | 是 | — | 同上；仅引用句柄，明文不落 patch |
| `allowedTools` | 片段声明 | 是（非空数组、无空串） | — | 同上；参与三级交集（§9.4） |
| `lazy` | 片段声明 | 否 | — | 同上 |
| `timeout` | 片段声明 | 否 | — | 同上 |
| `nonce` | 签发时生成随机数 | 是 | — | 参与 HMAC；验签通过后一次性消费，重放即拒 |
| `expiresAt` | 服务端计算（epoch ms） | 是 | — | `Date.now() <= expiresAt` 才有效；参与 HMAC |
| `principal` | 签发入参（绑定 userId） | 是 | — | 参与 HMAC；验签时与调用方已认证主体比对 |
| `pluginId` / `signature` | `SignedFragment` | 是 | — | 验签对象 |

**验签**：`HmacFragmentVerifier` 以 HMAC-SHA256 对规范化 JSON（`pluginId + endpoint + tokenRef + sorted(allowedTools) + lazy + timeout + nonce + expiresAt + principal`）签名 / 校验，恒定时间比对；验签失败抛 `McpPolicyError`，拒绝生效。

**策略校验**：

- `endpoint` 精确命中 `endpointWhitelist`（平台预置 MCPHub 地址）；
- `tokenRef` 命中 `tokenRefNamespaceWhitelist`：按 `:` 命名空间**段边界**逐段匹配；拒绝空前缀、空段、`.` / `..` 段与 `/`、`\` 穿越字符，句柄段命中白名单字符集（`[A-Za-z0-9_-]`）；
- `allowedTools` 为非空字符串数组且无空串；
- **时效**：`Date.now() > expiresAt` 拒绝；
- **主体绑定**：传入 `expectedPrincipal` 时，`fragment.principal` 必须一致，否则拒绝；
- **nonce 一次性消费**：验签 / 时效 / 主体 / 白名单全部通过后登记 nonce；同一 nonce 二次使用拒绝。nonce 库存由 `FileNonceStore` 落盘（路径取 `archive.stateRoot` 下 `mcp/fragment-nonces.json`，工厂注入，不硬编码绝对路径），进程重启 / 新实例后已消费 nonce 仍不可重放；过期记录惰性清理。

**向后兼容**：缺 `nonce` / `expiresAt` / `principal` 任一字段的旧格式片段必须拒绝，**不允许降级**为无时效 / 无主体 / 可重放的旧链路。

### 9.4 三级工具交集（`mcp/tool-intersection.ts`）

`intersectTools(platformAllow, pluginDeclared, tokenAuthorized)` → `{ allowed, excluded }`：`allowed` = 平台允许集 ∩ 插件声明集 ∩ 令牌授权集，排序输出；`excluded` = 出现在并集但未进交集的工具。交集在网关侧计算，结果用于注册到该会话可调用的工具。

### 9.5 审计与明文约束（`mcp/audit.ts`）

- principal = `{ user_id, plugin_id, token_id }`；`plugin_id` / `token_id` 可 `null`（平台级动作）。
- 审计条目 `{ ts, principal, action, server?, tools?, result? }`；只记 `tokenId` 标识（非 secret），不记令牌明文。
- **令牌 / 明文不落 patch、日志、审计**；与 §7.1 注入面、§7.2 合成契约一致。`containsPlaintext(secret)` 供测试扫描导出文本是否泄漏。

### 9.6 配置接入点（段 1 走 Options 注入，未接 loader / yaml）

| 键 | 用途 | 默认 / 备注 |
|---|---|---|
| `mcp.fragment.hmacSecret` | 片段验签 HMAC 密钥 | 主线注入，勿入库代码 |
| `mcp.endpointWhitelist[]` | 平台预置 MCPHub endpoint 白名单 | 按部署环境填 |
| `mcp.tokenRefNamespaceWhitelist[]` | 允许的 tokenRef 命名空间前缀 | 如 `mcp:hub:` |
| `mcp.derivedTokenTtlMs` | 派生令牌缺省 TTL（跟会话） | 演示用 60000ms |
| nonce 持久化路径 | 复用 `archive.stateRoot`（`<stateRoot>/mcp/fragment-nonces.json`） | 不新增 mcp 配置键；由工厂注入路径 |

### 9.7 段 1 落地与段 2 遗留

- **段 1 已落地**：主 / 派生令牌内存服务、片段验签与白名单策略、三级交集、审计 principal；BLK-8 修复后片段携带 `nonce / expiresAt / principal` 并纳入 HMAC，验签链覆盖时效、主体绑定与 nonce 一次性消费（`FileNonceStore` 文件持久化，重启不可重放）；IMP-14 签发校验（空主体 / 空工具集 / 主令牌反查）、IMP-15 主吊销联动派生失效、IMP-16 tokenRef 段边界校验；证据与计数见 `_probe/phase2/blockers/mcp/receipt.md`。
- **段 2 遗留**：令牌库存 / 审计 / nonce 库存的 PG 持久化（段 1 nonce 为本地文件持久化，随状态库迁移）；`mcp.fragment.yml` 的 YAML 解析、插件包内读取与签名装载（段 1 只校验已反序列化的 `SignedFragment` 对象）；令牌轮换单独审计条目；会话销毁时派生令牌批量清理联动（session → tokens）；KMS / 密钥托管后置（§7.6）。
