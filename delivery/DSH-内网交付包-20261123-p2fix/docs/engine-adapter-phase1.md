# Phase 1 引擎适配器 + 审计骨架实现说明

- 交付范围：任务2（会话模块 / dsh-bridge 适配器 / resolver / 配置切换）+ 任务5（PG 审计骨架 / 接收与查询接口 / 归并对接说明）
- 接口基线：`docs/phase1-interfaces.md` §1/§3/§4/§5、`docs/engine-adapter-contract-v0.md`
- 边界：未实现引擎桥进程、未实现调度器、未改 LibreChat 门户；`packages/portal/**`、`packages/scheduler/**`、`packages/engine-bridge/**`、`scripts/k8s/**`、`deploy/**` 本轮未触碰
- 环境：本机 Windows 开发机 + 测试 VM（192.168.66.10）；全程未连接生产网 192.168.11.x

---

## 1. 代码落点

### 1.1 shared（契约与归一纯函数）

| 文件 | 职责 |
|---|---|
| `packages/shared/src/engine/types.ts` | 五原语类型；`stream.delta` 增加可选 `kind: 'text' \| 'thinking'`，保留思考链不丢语义 |
| `packages/shared/src/engine/bridge-events.ts` | DSH 原生事件 → `EngineEvent` 归一；turn 内归并状态（usage 回填、finished、tool 标记、opened 去重）；`status.turn_end.reason.error` 根因归一为 error |
| `packages/shared/src/engine/errors.ts` | `EngineError`：错误码含 `POOL_QUEUE_FULL`，附 `retryAfterSeconds` |
| `packages/shared/src/engine/bridge-events.test.ts` | 归一规则单测 11 例（含双 opened 去重） |
| `packages/shared/src/facade/openai.ts` | OpenAI 兼容 SSE 装配；`toolCallMode`：`passthrough` 透传 `delta.tool_calls` / `finish_reason=tool_calls`，`suppress` 不外显工具调用、正文照常、`finish_reason` 归一 `stop` |
| `packages/shared/src/index.ts` | 导出桥事件归一模块 |

### 1.2 platform-core

| 文件 | 职责 |
|---|---|
| `src/engine/resolver.ts` | `static` / `scheduler` 两种引擎解析器；调度器 `X-Scheduler-Token` 鉴权；allocate 带 userId；429 `POOL_QUEUE_FULL` 映射 `retryAfterSeconds`；`markBusy` 忙锁回调 |
| `src/engine/resolver-audit.ts` | `AuditingResolver`：resolver 外层包装，allocate/release/busy 写审计（成败 + 耗时 + sessionId） |
| `src/engine/dsh-bridge.adapter.ts` | 桥三接口客户端；NDJSON 逐行解析；空闲超时 / 断流 / 无 final 兜底；close 幂等；turn 开始/结束忙锁回调，失败降级 |
| `src/engine/engine.module.ts` | 按配置装配 adapter + resolver；scheduler 模式外包审计 resolver；代码零改动切换 |
| `src/engine/test-helpers/fake-bridge.ts` | 测试用 fake 桥（Node http，线格式对齐契约 §1） |
| `src/session/session.service.ts` | 会话登记、生命周期审计、幂等封装 |
| `src/session/session.controller.ts` | 内部 REST：open / close / turns(NDJSON) |
| `src/session/session.module.ts` | 会话模块装配 |
| `src/audit/audit.types.ts` | 审计事件 / 查询 / 分页类型 |
| `src/audit/pg-pool.ts` | PG 连接池最小接口抽象（`query` / `end`），惰性加载 `pg` |
| `src/audit/audit.service.ts` | 写入 / 归并接收 / 查询；写入失败降级不阻断主流程 |
| `src/audit/audit.interceptor.ts` | 全局 HTTP 请求审计拦截器 |
| `src/audit/audit.controller.ts` | `POST /internal/audit/events`、`GET /admin/audit/events` |
| `src/audit/audit.module.ts` | 审计模块装配（连接池工厂 + 拦截器注册） |
| `src/audit/migrations/001_audit_events.sql` | 建表 DDL（幂等） |
| `src/audit/migrations/schema.ts` | 同一份 DDL 的内嵌字符串，供迁移脚本在编译产物中执行 |
| `src/audit/migrate.ts` | 迁移入口：`node dist/audit/migrate.js` |
| `src/config/config.loader.ts` | 配置 schema 扩展：`engine.resolver/schedulerUrl/schedulerToken/paths`、`audit.*`；非法 adapter/resolver 拦截 |
| `src/facade/facade.controller.ts` | 改走 `SessionService` 登记/关闭会话；SSE 行为与 Phase 0 一致 |
| `src/app.module.ts` / `src/main.ts` | 装配 AuditModule、SessionModule；`internal/**`、`admin/**` 排除 facade 前缀 |

依赖：`pg` 仅加入 `@dsh/platform-core` 运行依赖（`package.json`），未引其它重依赖；单测用内存 fake pool。

---

## 2. 会话 API

### 2.1 Service（`SessionService`）

| 方法 | 语义 | 审计动作 |
|---|---|---|
| `open(request: SessionOpenRequest): Promise<SessionHandle>` | 调适配器打开会话并登记到本地 registry | `session.open`（scope=user） |
| `close(sessionId, reason?): Promise<void>` | 关闭并摘除登记；登记中不存在即视为已关闭（幂等） | `session.close`（scope=platform，含 alreadyClosed 标记） |
| `stream(sessionId, turn): AsyncIterable<EngineEvent>` | 转发适配器事件流；finally 记录轮次耗时与成败 | `session.turn`（scope=user） |
| `getHandle(sessionId)` | 供 facade 复用已登记句柄 | — |

### 2.2 内部 REST（不暴露给门户前端，排除 `/v1` 前缀）

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| POST | `/internal/sessions` | `SessionOpenRequest`（`userId` 必填，可带 `sessionId` 续接、`model`、`projectId`、`labels`、`metadata`） | `SessionHandle` |
| DELETE | `/internal/sessions/:id` | `{ "reason": "idle-ttl" }`（可选） | `204`，重复关闭返回 `204` |
| POST | `/internal/sessions/:id/turns` | `TurnRequest`（`messages` / `tools` / `maxTokens` / `temperature`） | `application/x-ndjson`，每行一个 `EngineEvent`；流内错误以 `{"type":"error",...}` 行下发 |

句柄约定：`sessionId` 为平台侧一等 ID（磁盘持久化，可 `--session-id` 续接）；`engineRef` 为引擎侧不透明引用，高层不解析。

---

## 3. 适配器与 resolver

### 3.1 模式正交（全配置驱动，代码零改动）

| 配置键 | 取值 | 说明 |
|---|---|---|
| `engine.adapter` | `mock` \| `dsh-bridge` | 适配器实现；`mock` 不依赖 resolver |
| `engine.resolver` | `static` \| `scheduler` | 引擎地址解析；与 adapter 正交 |
| `engine.baseUrl` | URL | static 模式直连地址 / bridge 兜底地址 |
| `engine.schedulerUrl` | URL | scheduler 模式分配服务地址 |
| `engine.schedulerToken` | string | `X-Scheduler-Token`，空串表示不带鉴权头 |
| `engine.timeoutMs` | number | 分配 / 建会话 HTTP 超时 |
| `engine.stream.idleTimeoutMs` | number | turn 流空闲超时（毫秒） |
| `engine.paths` | 路径模板 | `openSession` / `stream` / `closeSession` |

### 3.2 dsh-bridge 线格式（对齐 phase1-interfaces.md §1）

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| POST | `{engineUrl}/v1/sessions` | `{ "sessionId"?, "cwd"?, "env"? }` | `{ "sessionId", "cwd" }`；已知 id 走磁盘续接 |
| POST | `{engineUrl}/v1/sessions/{sid}/turns` | `{ "input": "...", "stream": true, "turnId" }` | `application/x-ndjson`，每行一个 JSON，末行后连接关闭 |
| DELETE | `{engineUrl}/v1/sessions/{sid}` | — | `204`（仅回收桥内进程，磁盘会话数据保留） |

- `input` 由 `TurnRequest.messages` 最后一条 user 消息拼装；多轮上下文由引擎侧磁盘会话携带。
- 建会话 / turn 的 HTTP 4xx/5xx 按 `{"error":{"code","message"}}` 归一为 `EngineError(ENGINE_UNAVAILABLE, retryable=5xx)`。
- 凭据（`DOUBAO_API_KEY` 等）只经进程环境变量由调度器注入 Pod，适配器不读写凭据明文。

### 3.3 resolver

- **static**：`resolve()` 直接返回 `engine.baseUrl`；`release()` / `markBusy()` 空操作。
- **scheduler**：
  - `resolve({ sessionId, userId?, affinity? })` → `POST {schedulerUrl}/v1/allocate`，头 `X-Scheduler-Token: <token>`，响应取 `engineUrl`（`pod` / `created` 透传）；`userId` 有则带上、无则省略；缺 `engineUrl` 判 `PROTOCOL_ERROR`。
  - **排队满额 429**：`error.code=POOL_QUEUE_FULL` 时解析 `retryAfterSeconds`，抛 `EngineError(POOL_QUEUE_FULL, retryable=true, retryAfterSeconds)`，消息含建议等待秒数；适配器/门户按建议等待重试，resolver 自身不做无限重试。
  - `release(sessionId)` → `POST {schedulerUrl}/v1/release`，`204` / `404` 视为幂等成功；分配失败 `ENGINE_UNAVAILABLE`（retryable）。
  - `markBusy(sessionId, busy, ttlSeconds?)` → `POST {schedulerUrl}/v1/sessions/{sid}/busy`，`{busy:true|false, ttlSeconds?}`；`404`（旧版调度器无忙锁端点）视为降级成功；非 2xx 抛 `ENGINE_UNAVAILABLE`。
  - 同 sessionId 粘滞由调度器保证，resolver 不做本地缓存。

### 3.4 流处理与异常兜底

| 情形 | 行为 |
|---|---|
| turn 开始 / 结束 | 开始 `markBusy(true)`，外层 finally 在成功 / fetch 失败 / HTTP 非 2xx / 断流全部退出路径 `markBusy(false)`；忙锁回调失败降级 catch，不阻断正文流 |
| 空行 / 心跳注释行 | 跳过，不产生事件 |
| 非法 NDJSON 行 | 抛 `EngineError(PROTOCOL_ERROR)` |
| 空闲超过 `idleTimeoutMs` | 中止流，抛 `EngineError(STREAM_TIMEOUT, retryable=true)` |
| 连接中断 / 进程退出 | reader 异常归一为 `ENGINE_UNAVAILABLE`（retryable） |
| 进程退出无 `final` | 此前事件保留，末尾补一条 `error` 事件（`ENGINE_UNAVAILABLE`, retryable=true） |
| `tool_call` / `tool_result` | 两种执行模式（引擎自执行 / 平台回填）事件结构一致，原样透传 |

---

## 4. 事件归一映射（DSH 原生 → EngineEvent）

归一实现：`packages/shared/src/engine/bridge-events.ts`，单测：`bridge-events.test.ts`。

| DSH 原生事件 | EngineEvent | 备注 |
|---|---|---|
| `bridge.session` / `session` | `session.opened` | 单 turn 内去重：仅首条出站（`bridge.session` 在前，其 id 与 `engineRef#bridgeSessionId` 一致），第二条 suppressed |
| `status`（turn_start / step_start / step_end / turn_end） | 不外显（`null`）；`reason.kind='error'` 时归一为 `error` | `step_end.usage` 归入状态，回填到后续 `stream.done.usage`；`reason.error.code/message` 作为根因 error 事件 |
| `thinking` | `stream.delta`（`kind='thinking'`） | 思考链，`index` 递增 |
| `text` | `stream.delta`（`kind='text'`） | 正文 |
| `tool_call` | `tool.call` | `callId→toolCallId`、`tool→name`、`input→arguments` |
| `tool_result` | `tool.result` | `status='completed' → ok=true`；`result→content`；`name` 桥侧未回传，留空 |
| `final` | `stream.done` | `text`；有工具调用 `finishReason='tool_calls'`，否则 `'stop'`；携带来自 `status` 的 `usage`；置 `finished` |
| `error`（原生事件 / `status.reason.error`） | `error` | `code` 缺省 `UNKNOWN`，`retryable=false` |
| 未知类型 / 非对象 | `null` | 不阻断流 |

无损覆盖清单：`session.opened`、`stream.delta(thinking/text)`、`tool.call`、`tool.result`、`stream.done`、`error` 全部覆盖。

OpenAI facade SSE 映射：`delta.content` / `delta.tool_calls` / `finish_reason` / `[DONE]`（见 `packages/shared/src/facade/openai.ts`）；error 帧 `error` 对象带 `code`/`message`，当 `EngineError.retryAfterSeconds` 为正有限值时附带 `retry_after`（429 排队满额的建议等待秒数外显到门户）。

---

## 5. 审计骨架

### 5.1 表结构 `audit_events`

DDL：`src/audit/migrations/001_audit_events.sql`（与 `schema.ts` 内嵌串一致，改动需同步）。

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | `BIGSERIAL PRIMARY KEY` | 自增主键 |
| `ts` | `TIMESTAMPTZ NOT NULL DEFAULT now()` | 事件时间 |
| `actor` | `TEXT NOT NULL` | 操作者（用户 id / `platform`） |
| `scope` | `TEXT NOT NULL` | `platform` / `assistant` / `user` / `project`，CHECK 约束 |
| `action` | `TEXT NOT NULL` | 动作标识（`session.open` / `session.turn` / `portal.message` …） |
| `resource_type` | `TEXT` | 资源类型（`session` / `facade` / `portal` …） |
| `resource_id` | `TEXT` | 资源 ID |
| `request_id` | `TEXT` | 请求链路 ID（`x-request-id` 或生成） |
| `session_id` | `TEXT` | 关联会话 |
| `status` | `TEXT NOT NULL` | `success` / `failure` / `unknown` |
| `latency_ms` | `INTEGER` | 耗时 |
| `payload` | `JSONB` | 附加信息（不含消息正文） |

索引：`idx_audit_events_ts(ts)`、`idx_audit_events_actor(actor)`、`idx_audit_events_action(action)`。

迁移：`node dist/audit/migrate.js`（幂等 `IF NOT EXISTS`）；连接串走 `audit.pg.url` / 环境变量，不写死。

### 5.2 AuditService

- 连接池由模块工厂按 `audit.pg.enabled` 创建；未启用时所有记录为 no-op、查询返回空页。
- `record()`：写入异常只记警告日志，**不抛异常、不阻断主流程**。
- `query()`：条件全部参数化；支持 `from` / `to`（ts 范围）、`actor`、`action`、`sessionId`、`resourceType`；`page` / `pageSize`（上限 200）。
- `ingest(events)`：批量归并接收，逐条 `record`。

### 5.3 覆盖范围

| 来源 | 记录点 | scope |
|---|---|---|
| facade HTTP 请求 | 全局 `AuditInterceptor`：方法+路由、actor（`x-user-id` / body.user）、requestId、耗时、成败；payload 仅记 `model` / `messageCount` | user |
| 会话生命周期 | `SessionService`：`session.open` / `session.close` / `session.turn`，带 `sessionId` 与耗时；`open` 透传 facade 的 `x-request-id` 到审计 `requestId`，串联门户请求 → 会话链路 | user / platform |
| 调度调用 | `AuditingResolver`（`resolver-audit.ts`）在 resolver 外层包装：`resolve` 前后记 `scheduler.allocate`、`release` 前后记 `scheduler.release`、`markBusy` 前后记 `scheduler.busy`（payload 带 `busy`），带 `sessionId`、成败、耗时；失败 payload 带 error 文案；审计失败由 `AuditService` 内部降级，不影响分配/释放主流程 | platform |

### 5.4 接口

**接收：`POST /internal/audit/events`**

- 鉴权：头 `X-Audit-Token`，值取 `audit.ingestToken`；常量时间比较（`crypto.timingSafeEqual`，长度不等直接 401）。配置 token 为空时 fail-closed 一律 401，不再短路放行。
- Body 三种形态：裸事件对象、`{ "event": ... }`、`{ "events": [...] }`。
- 字段校验：`actor` / `scope` / `action` 必填，否则 `400`。
- 响应：`{ "accepted": <n> }`。

**查询：`GET /admin/audit/events`**

- 鉴权：头 `X-Admin-Token`，值取 `audit.adminToken`；常量时间比较；配置为空时 fail-closed 一律 401。

**空 token 启动策略**：非 local 环境 `audit.ingestToken` 或 `audit.adminToken` 为空 → 启动守卫拒绝启动（`ConfigError`），除非显式 `audit.allowNoAuth: true`；逃生舱生效时启动日志打醒目 WARN，仅限内网联调，禁止生产开启。local 允许空 token 但同样打 WARN。环境变量 `DSH__AUDIT__INGESTTOKEN` / `DSH__AUDIT__INGEST_TOKEN` 两种写法同效（键名大小写不敏感、下划线不敏感）。
- 查询参数：`from`、`to`、`actor`、`action`、`session_id`、`resource_type`、`page`、`page_size`。
- 响应：`{ "items": AuditEventRecord[], "total", "page", "pageSize" }`。

### 5.5 配置

```yaml
audit:
  pg:
    enabled: false                      # true 时创建连接池并执行写入
    url: postgres://127.0.0.1:5432/dsh  # 连接串，环境变量覆盖
    poolMax: 5
  ingestToken: ""
  adminToken: ""
  allowNoAuth: false                  # 非 local 空 token 逃生舱；true 仅内网联调并打 WARN
```

---

## 6. LibreChat 日志归并对接说明

### 6.1 目标

门户（LibreChat）侧的操作日志（发消息、会话切换、工具调用结果反馈等）归并到 platform-core 审计库，与 `session.open/close/turn` 记录按 `sessionId` / `requestId` 串成完整链路。

### 6.2 接收端契约（已实现）

- URL：`POST {platform-core}/internal/audit/events`
- 鉴权：`X-Audit-Token: <audit.ingestToken>`
- Body 示例：

```json
{
  "events": [
    {
      "actor": "u-1024",
      "scope": "user",
      "action": "portal.message",
      "resourceType": "portal",
      "resourceId": "conv-88",
      "sessionId": "s-9f2c",
      "requestId": "req-abc",
      "status": "success",
      "latencyMs": 320,
      "payload": { "model": "dsh-default", "messageCount": 1 }
    }
  ]
}
```

### 6.3 对接方式（交集成阶段决策，本轮不改门户源码）

**方式 A — 不改 LibreChat 源码（首选）**：在门户出口链路（custom endpoint 代理 / 网关 / 日志采集侧）把操作事件异步 POST 到接收端；映射约定：门户用户 id → `actor`；门户会话 id 与平台 `sessionId` 的对应关系由会话建立链路回写；消息正文不入 `payload`，只记数量与模型。

**方式 B — 必须改源码时的边界**：只允许在 LibreChat 消息发送链路的服务层/控制器**出口**追加一次异步 webhook 调用，不得改消息主流程、不得阻塞渲染；具体文件与函数位置在集成阶段读门户源码后定位记录。本轮未对 `packages/portal/**` 做任何修改。

### 6.4 待集成阶段确认

- 门户 ↔ 平台 `sessionId` 透传通道（custom endpoint 请求头 / 会话元数据）。
- 归并事件的 `scope` 细化（assistant / project 维度由四库网关上线后补齐）。
- 敏感字段脱敏规则（当前发送端自控，服务端不二次清洗）。

---

## 7. 本地运行与模式切换

前置：`pnpm -F @dsh/shared build`、`pnpm -F @dsh/platform-core build`。

### 7.1 mock 模式（本地默认，facade 可直接跑）

```bash
DSH_ENV=local node packages/platform-core/dist/main.js
# baseUrl: http://127.0.0.1:3100/v1
curl -N -X POST http://127.0.0.1:3100/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{"model":"dsh-default","messages":[{"role":"user","content":"你好"}],"stream":true}'
```

### 7.2 dsh-bridge + static（联调 fake 桥 / 引擎 Pod 直连）

覆盖层（`config/local.yaml` 或环境变量）：

```yaml
engine:
  adapter: dsh-bridge
  resolver: static
  baseUrl: http://127.0.0.1:8100
```

### 7.3 dsh-bridge + scheduler（对接暖池调度器）

```yaml
engine:
  adapter: dsh-bridge
  resolver: scheduler
  schedulerUrl: http://127.0.0.1:8200
  schedulerToken: "<token>"
```

调度器未就绪时，resolver 两模式均有 fake HTTP server 单测覆盖（`resolver.test.ts`）。

### 7.4 三态切换一览（只改配置，不改代码）

| 态 | `engine.adapter` | `engine.resolver` | 地址来源 | 用途 |
|---|---|---|---|---|
| mock | `mock` | `static`（忽略） | 内置 MockEngineAdapter | 本地开发 / facade 联调，不依赖外部进程 |
| bridge+static | `dsh-bridge` | `static` | `engine.baseUrl` 直连指定引擎 Pod / fake 桥 | 单实例调试 |
| bridge+scheduler | `dsh-bridge` | `scheduler` | `engine.schedulerUrl` allocate 取 `engineUrl`，close 时 release | 暖池生产形态 |

#### facade 工具调用外显模式（`facade.toolCallMode`，只改配置）

| 模式 | SSE 行为 | 适用方 |
|---|---|---|
| `passthrough`（base 默认） | 工具调用映射为 `delta.tool_calls`（id/name/arguments），`finish_reason=tool_calls`；工具仍在引擎内部执行，不要求调用方二次执行 | API / Agent 直连、契约与证据回放 |
| `suppress` | 不输出 `delta.tool_calls`，`tool.result` 空帧也抑制；工具在引擎内部照常执行、正文增量照常；`finish_reason` 由 `tool_calls` 归一为 `stop`；可选 `annotateSuppressedTools` 在正文末尾附一行轻量提示（默认关闭，不污染正文主体） | LibreChat 门户（custom endpoint） |

**对接边界（重要）**：LibreChat 收到 `tool_calls` 后会拿工具名去它自己的本地工具表（`ToolService.js`）查找执行；引擎内部工具（如 `bash`、`read`）不在门户工具表内，即报 `Tool "bash" not found`，37/37 失败并重试。门户环境必须用 `suppress`：工具调用留在引擎侧闭环，门户只收到正文文本。`config/test.yaml`（门户环境覆盖层）已设 `facade.toolCallMode: suppress`；`config/local.yaml` 不覆盖，保持 base 的 `passthrough`（API 证据用）。

覆盖层优先级：`config/<DSH_ENV>.yaml` overlay 深合并 `config/base.yaml`，再叠 `DSH__<SECTION>__<KEY>` 环境变量。Phase1 真实链路 E2E 用 `DSH_ENV=test`，engine 段写在 `config/test.yaml`（适配器线归属段）；schedulerUrl/token 为 Phase1 内部测试值，不写入本文档。

### 7.5 真实链路 E2E（VM 暖池，2026-11-22 最终验收）

- 调度器：NodePort `192.168.66.10:30820`，`GET /healthz` 返回 `ready=8/max=8`；`/v1/status` 会话映射可查。
- 引擎池：8 实例 Running，allocate 返回 `engineUrl=http://192.168.66.10:<nodePort>`，`/healthz` 可达。
- 平台-core：`DSH_ENV=test DSH__SERVER__PORT=3199 node packages/platform-core/dist/main.js`，装配日志 `adapter=dsh-bridge`。
- 走通的链路：facade `/v1/chat/completions` 与内部 `/internal/sessions` → resolver `allocate` → 桥 `POST /v1/sessions` → `POST /v1/sessions/:id/turns`(NDJSON) → 归一 EngineEvent → SSE；close → 桥 `DELETE` → resolver `release`。
- 时间线标注：下列成功 E2E 跑在调度器健康窗口（pool 8/8、`/v1/status` 可登记/移除）；验收后 VM 出现 DiskPressure 引发的调度器 CrashLoopBackOff，故障期间未对链路做新的重试断言，故障观察与恢复过程见 §9.8，复核快照 `scheduler-status-final3.json`。

**facade 轮次**（平台会话 `s-ee9pqvtq` → Pod `p4ntd` / NodePort `31154`）：`POST /v1/chat/completions`（`stream:true`），共 12 帧；`delta.content` 出真实增量（英文思考链 + 中文正文）；`delta.tool_calls` 两条：`read`（`arguments={"file_path":"/tmp/x.txt","limit":1}`）、`bash`（`ls`/`head` 检查命令），call id / name / arguments 齐全；`finish_reason` 序列 `null×9 → tool_calls → stop`，末尾 `data: [DONE]`；无 error 帧；usage 回填 `prompt 155 / completion 89 / total 6188`。

**内部会话轮次**（平台会话 `s-brrvek62` → Pod `pm5fk` / NodePort `30938`，桥磁盘会话 `session-ab4766fa-f9c1-436a-a487-8e62be299b83`）：

- turn1「读取 /tmp/x.txt 第一行并原样回答」：11 个归一事件，顺序 `opened×2 → thinking → tool.call(read) → tool.result(ok=false, not found) → thinking → tool.call(bash) → tool.result(ok=true, ls 输出) → thinking → text → stream.done(finishReason=tool_calls, usage 1188/86/6194)`。
- turn2「复述上一轮查到的文件检查结果」：5 个事件 `opened×2 → thinking → text → done(stop, usage 1215/293/6428)`；正文正确引用上一轮 read/bash 结果，证明磁盘会话续接生效；两轮 `/v1/status` 映射均粘滞同一 Pod `pm5fk`。
- close 返回 `204`；after-close 与 final 快照 `sessions=0`，pool 仍 `8/8`，release 回收暖池实例。

**审计 PG 实测**：VM 临时 `postgres:16-alpine`（amd64，容器名 `dsh-p1-pg`，宿主端口 `55432`，库 `dsh`，验收后容器已清理），`node dist/audit/migrate.js` 幂等建表；本轮会话的 `scheduler.allocate` / `session.open` / `session.turn×2` / `scheduler.release` / `session.close` 全部落库；`GET /admin/audit/events?session_id=...` 查出 7 条，加 `action=scheduler.allocate` 过滤查出 1 条；`/internal/audit/events` 归并接收 `accepted=1`。证据见 §8 `integration/audit-*`。

> 夹具说明：暖池滚动重建后 8 个 Pod 均未内置 `/tmp/x.txt`，故工具结果为 not found；工具循环、SSE 帧形状与续接粘滞的验收不受影响，夹具分发问题见 §9.2。

### 7.6 环境变量覆盖

约定 `DSH__<SECTION>__<KEY>=value`，深合并进 yaml；注意 loader 按小写单词匹配键，camelCase 键（`schedulerToken` / `ingestToken` / `adminToken`）的覆盖请走 overlay yaml，或在 loader 中补 camelCase 归一（留待后续）。

---

## 8. 证据索引

证据目录：`_probe/phase1/adapter/`（绝对路径见交付回执）。

| 文件 | 内容 | 对应验收口径 |
|---|---|---|
| `test-results.txt` | 边界包 lint/test/build 输出：desktop 2、engine-bridge 7、scheduler 21、shared 23、platform-core 46，共 99 例全过，边界包 lint 退出码 0，build Done。`packages/dsh-plugin-agent-memory` 为另一线并发 WIP（lint/test 有失败），不计入本线 tally，详见证据文件末尾标注 | 包级 lint/test/build 全绿 |
| `mock-facade-sse.out` | mock 模式 facade SSE 原始帧：16 帧、`[DONE]`、`delta.content` / `delta.tool_calls` / `finish_reason` | ① 本地 mock facade 行为与 Phase 0 一致 |
| `mock-models.json` | `/v1/models` 模型清单 | facade 兼容性 |
| `internal-session-open.json` / `internal-session-turn.ndjson` | 内部会话 open / turn(NDJSON)；close 返回 204（见 `smoke-summary.json`） | 会话 API 可用 |
| `fake-bridge-normal.ndjson` | 正常流：opened / thinking / text / done(usage) | ③ 事件归一无损 |
| `fake-bridge-tools.ndjson` | 工具调用：`tool.call` → `tool.result` → text → done(tool_calls) | ③ 工具事件无损 |
| `fake-bridge-abnormal.ndjson` | 进程退出无 final：文本保留 + 兜底 `error` | 断流/异常退出 |
| `fake-bridge-broken.txt` | 非法 NDJSON → `PROTOCOL_ERROR` | 协议错误 |
| `fake-bridge-timeout.txt` | 空闲挂起 → `STREAM_TIMEOUT` | 超时兜底 |
| `fake-bridge-requests.json` | 桥三接口请求记录（方法 / 路径 / body） | ② 真实模式 fake 桥自动化证据 |
| `resolver-scheduler-requests.json` | scheduler allocate/release 请求、`X-Scheduler-Token`、engineUrl | resolver 两模式 |
| `probe-summary.json` | 五场景 + resolver 汇总 | 证据索引 |
| `audit-ingest.json` / `audit-query.json`（parent 目录，早期降级路径证据） | 审计接收 `accepted=2`；查询空页（当时 PG 未启用，降级 no-op 路径） | ⑤ 接口可用；真实 PG 链路见 `integration/audit-*` 与 §7.5 |
| `bridge_probe.mjs` / `smoke_http.mjs` | 可复跑探针脚本 | 证据可复核 |
| `integration/open-fresh.json` | 真实链路新建会话句柄：平台 sessionId + `engineUrl#bridgeSessionId`（`s-brrvek62` → `30938#session-ab4766fa…`） | allocate 到暖池 |
| `integration/scheduler-status-{baseline,baseline2,after-open,after-turn1,after-turn2,after-close,final,final3}.json` | 调度器状态快照：allocate 登记 Pod `pm5fk`、两轮 turn 粘滞同 Pod、close 后 `sessions=0`、pool 8/8；`final3` 为压力恢复后复核快照 | ② 调度联动 / 粘滞 / release |
| `integration/turn1.ndjson` | turn1 归一事件 11 条：`opened×2`、thinking、`tool.call(read/bash)`、`tool.result(ok=false/ok=true)`、text、`done(tool_calls, usage)` | ③ 工具事件归一顺序 |
| `integration/turn2.ndjson` | turn2 归一事件 5 条：`opened×2`、thinking、text、`done(stop, usage)`；正文引用上一轮结果，磁盘会话续接 | ③ 续接 / 粘滞 |
| `integration/facade-sse.out` / `facade-sse-summary.json` | 门户 SSE 原始帧 12 条：`delta.content` 增量、`delta.tool_calls`(name/arguments)、`finish_reason=tool_calls→stop`、`[DONE]`，无 error 帧 | ① facade 链路 |
| `integration/audit-pg-query.txt` | PG `psql` 原始查询：全量 20 行 + 按 action 分组计数（allocate/release/open/close/turn/portal.message 各 2） | ④ PG 写入与按会话/动作可查 |
| `integration/audit-pg-setup.txt` | 临时 amd64 PG 搭建过程、arm64/QEMU/Docker Hub 阻塞核查、迁移命令与清理记录 | ④ PG 实测可复核 |
| `integration/audit-ingest.json` | `/internal/audit/events` 归并接收 `accepted=1`（探针补录 `portal.message`） | ④ 归并接收接口 |
| `integration/audit-query-session.json` | `GET /admin/audit/events?session_id=s-brrvek62`：7 条（allocate/open/turn×2/release/close/portal.message） | ④ 按 sessionId 查询 |
| `integration/audit-query-allocate.json` | 叠加 `action=scheduler.allocate` 过滤：1 条，含 engineUrl / pod / 耗时 407ms | ④ 按 sessionId+action 查询 |
| `integration/raw-verify-allocate.json` / `raw-verify-open.json` / `raw-verify-turn.ndjson` | 直连调度器+引擎桥对照：allocate 响应、open 返回桥会话 id、turn 原始 NDJSON | 桥协议对照 |
| `integration/e2e_lib.mjs` / `facade_probe.mjs` / `audit_probe.mjs` / `raw_verify.mjs` / `raw_no_id.mjs` / `vm_ssh.py` | 可复跑 E2E 探针与 VM 只读核查脚本 | 证据可复核 |

---

## 9. 未完成项与遗留阻塞

1. **凭据注入（本轮已恢复，留档）**：前轮 Pod 缺 `DOUBAO_API_KEY` 导致 `MISSING_CREDENTIAL` 退出；本轮暖池滚动重建后正文流式与工具调用事件已真实出现。Secret 注入链路由引擎部署线维护，平台适配器不读写凭据明文；本轮未改 `deploy/**` / 镜像。
2. **夹具分发缺口（镜像/部署侧，未修）**：暖池滚动重建后 8 个 Pod 均未内置 `/tmp/x.txt`（实测 0/8），allocate 落点不可控，落无夹具 Pod 时 `read`/`bash` 工具结果为 not found。工具循环、SSE 帧形状与续接粘滞验收不受影响；夹具应内置进引擎镜像或由初始化下发，该项归镜像/部署线处理。
3. **审计 PG 实测（本轮已完成）**：VM 主机为 amd64，既有 `postgres:16-bookworm` 为 arm64 镜像且主机未注册 `qemu-aarch64` binfmt（`exec format error`），Docker Hub 不可达；本轮经 daocloud 镜像源拉取 amd64 `postgres:16-alpine` 起临时库（容器 `dsh-p1-pg`，`55432`/库 `dsh`），跑 migrate 建表，本轮会话事件落库并按 sessionId/action 查出（§7.5、§8）。临时容器验收后清理；未动其它部署。
4. **桥跨重启磁盘续接未实证**：本轮完成同进程内同 sessionId 两轮续接（粘滞同 Pod，模型正确引用上一轮工具结果）；桥重启后内存登记丢失，依赖 `/root/.dsh` 磁盘会话的跨重启续接待后续补验。桥对显式 `sessionId` 一律按磁盘续接处理，新会话 open 必须省略 id，适配器已据此规避。
5. **双 `session.opened` 去重（已实现）**：`BridgeStreamState` 加 `openedEmitted` 标记，单 turn 内 `bridge.session` 与原生 `session` 只出站首条（首条为 `bridge.session`，id 与 `engineRef#bridgeSessionId` 一致），第二条 suppressed；单测覆盖“两条事件 → 一条 opened、首条 id 不被覆盖”。粒度为单 turn 流内去重；会话级是否只发一次 opened，待门面/LibreChat 消费约定确认后再收紧。
6. **camelCase 配置键的环境变量覆盖**：当前 loader 按小写单词匹配，`schedulerToken` / `ingestToken` / `adminToken` 走 overlay yaml 注入；如需 `DSH__` 覆盖，后续在 loader 补键名归一。
7. **审计 payload 脱敏**：服务端只约束不存消息正文；门户归并事件的字段清洗规则待集成阶段定。
8. **次要观察（不阻断本轮验收）**：`tool.result.name` 桥侧未回传，归一后留空；facade 拦截器记录的 HTTP 审计行未挂平台内部 sessionId（会话级 allocate/open/close/turn 行均带 sessionId）。VM 磁盘压力（DiskPressure）期间调度器进入 CrashLoopBackOff：首轮 reconcile 阻塞在 `server.listen` 之前，liveness 1s 超时杀重启（exit 137），Evicted Pod 堆积至 4000+；GC 清理 stale Failed Pod + 压力解除后自动恢复 8/8。只读代码核对到的放大因素（归调度线评估，本轮未改 `packages/scheduler/**`）：k8s REST client `request()` 未设超时，挂起的 API 调用会永久阻塞 bootstrap；`listPods`/`listServices` 未按 `phase` 过滤，Evicted 对象全部参与对账；`ensurePodService` 每个 Pod 调一次 `listServices`（N+1）；初始 reconcile 应在 listen 之后异步首轮，避免对账拖住启动探活。
9. **调度器/桥交付状态**：调度器 8/8 就绪，allocate 粘滞、release、`/v1/status` 本轮实测通过；探活失败重建、rolling draining 由调度线验收，本轮未重复。引擎桥三接口与 NDJSON 透传本轮实测可达；事件字段以镜像线最终交付为准。
10. **适配器侧调用形态反馈（供调度线核对，未改调度器）**：
    - 频次：`allocate` 每次会话 open 调 1 次（body `{sessionId, userId?, affinity?}`），`release` 每次会话 close 调 1 次；平台侧无轮询、无重试、无心跳探活；facade 每个 `/v1/chat/completions` 请求 open→turn→close（短会话 allocate+release 成对），内部会话 open 一次、N 个 turn、close 一次。
    - 忙锁频次：每个 turn 开始 `markBusy(true)`，结束（成功 / fetch 失败 / HTTP 非 2xx / 断流）在 finally 内 `markBusy(false)`，成对出现；busy 回调失败 `.catch` 降级不阻断正文流；旧版调度器无端点返回 404 视为降级成功；`ttlSeconds` 当前适配器未传（端点可选）。
    - 排队满额：allocate 收到 `429 POOL_QUEUE_FULL` 时映射 `EngineError(POOL_QUEUE_FULL, retryable, retryAfterSeconds)`，resolver 自身不重试；门户 error 帧附 `retry_after`。
    - 释放语义：release 收到 404 视为幂等；release 失败不阻断 close 主流程（适配器 `finally` 清本地登记，审计记 failure）。
    - **泄漏窗口**：`openSession` 先 resolve 拿到 allocate 结果，再 POST 桥 `/v1/sessions`；若桥创建失败抛错，句柄未登记、close 不会被调用，已 allocate 的实例只能等调度器 TTL 回收。建议调度器侧保留 TTL 兜底；适配器侧后续可在 catch 中补一次 release 对账。
    - 故障期观察：调度器 CrashLoopBackOff 期间，平台侧 fetch 直接 `ConnectTimeoutError`，未观察到平台侧重发 allocate；故障恢复后新会话 allocate 正常。
11. **门户工具调用边界（已用 `facade.toolCallMode=suppress` 规避）**：LibreChat custom endpoint 会把 SSE 里的 `delta.tool_calls` 当本地工具调用，拿工具名查它自己的 `ToolService.js` 工具表；引擎内部工具（`bash`/`read` 等）不在门户表内，报 `Tool "bash" not found` 并重试。直连 facade 4/4 成功、引擎侧工具正常。处理：门户环境 `config/test.yaml` 设 `facade.toolCallMode: suppress`（不外显 tool_calls，`finish_reason` 归一 stop，工具引擎内部闭环）；API/Agent 直连保持 `passthrough`。未改 LibreChat 源码。
12. **终验 E2E 待复跑（任务 #15）**：本轮三处适配器侧改动（allocate 带 userId / 429 `POOL_QUEUE_FULL` 映射、忙锁 `markBusy`、opened 去重）及 facade `retry_after` 外显、断连忙锁释放兜底，均以 fake 调度器/桥单测覆盖（不联网）。调度器故障恢复后本次复核 `/healthz` 返回 `ready=8/max=8`、30820 可达；完整 `facade→调度器→暖池→桥` 终验 SSE（`delta.content` 增量 + `delta.tool_calls` + `[DONE]` + 调度器会话登记 + 粘滞 + release）待调度线通知稳定后复跑，证据刷新到 `integration/`；真实满池 429 路径不可在 8 实例暖池上强制构造，仅以单测覆盖。
