# 四库远端端点契约 v1（knowledge / rule / param / memory）

> 平台自身的四库写 API 见 docs/contracts/b36-api-v1.md（本文件定义的是内网真实四库的入向端点）

- 状态：**冻结 v1**（2026-11-23）
- 适用范围：`platform-core` 四库远端适配器、本地仿真服务、内网四库网关实现
- 依据：`docs/local-vs-intranet-scope.md` B 类判据——**字段/错误码/鉴权头/分页/超时必须在本地冻结，真实端点连通留内网**
- 变更规则：v1 内只允许加可选字段；破坏性变更升 v2，适配器同时兼容 v1

---

## 0. 一句话

内网四库只需实现本契约的 HTTP 端点；平台侧通过 `config/<env>.yaml` 的 `gateway.knowledge.* / gateway.rule.* / gateway.param.*` 切换 endpoint / token / timeout，**不改代码、不改清单结构**。

---

## 1. 通用协议

### 1.1 基础

| 项 | 约定 |
|---|---|
| 协议 | HTTP/1.1 或 HTTP/2，JSON（`Content-Type: application/json; charset=utf-8`） |
| 方法 | 读：`GET`；记忆写：`POST`；删除/更新不在 v1 暴露 |
| Base URL | 每类一个，来自 `gateway.<type>.endpoint`；不得在代码中拼接业务地址 |
| 路径前缀 | `/v1/<type>`，`<type> ∈ knowledge|rule|param|memory` |
| 字符集 | UTF-8；响应不得带 BOM |
| 时间 | ISO-8601 UTC，如 `2026-11-23T10:00:00.000Z` |

### 1.2 鉴权头

所有请求必须带：

```http
Authorization: Bearer <token>
X-DSH-Client: platform-core
X-Request-Id: <uuid-v4>
Accept: application/json
```

- `token` 来自 `gateway.<type>.token`，由 `DSH__GATEWAY__<TYPE>__TOKEN` 注入；空值 = 未配置，适配器按“远端禁用”处理，不发送请求。
- 服务端必须校验 token；缺失/错误一律 `401`，不得返回 200 空列表。
- `X-Request-Id` 由适配器生成；服务端原样回填到响应与错误体，便于审计对账。
- 写请求（memory add）另带 `Idempotency-Key: <uuid-v4>`；同一 key 重复提交必须幂等，返回同一 `id`。

### 1.3 响应包络

成功：

```json
{
  "requestId": "3f8c...",
  "items": [],
  "nextPageToken": null,
  "total": 0
}
```

- `items` 必须为数组；`nextPageToken` 为 `null` 或非空字符串；`total` 可省略。
- 分页：请求 `limit` 默认 100、最大 500；`pageToken` 原样回传上一页的 `nextPageToken`。服务端不得在 token 中放会话凭据。
- 分页必须稳定：同一查询在无写入时，翻页不得重复/漏条；排序键固定为 `key` 升序（param 同）。

### 1.4 错误包络

非 2xx 必须返回：

```json
{
  "requestId": "3f8c...",
  "error": {
    "code": "UNAUTHORIZED",
    "message": "human readable",
    "retryable": false,
    "details": {}
  }
}
```

错误码（v1 冻结）：

| HTTP | code | 触发 | 适配器行为 |
|---|---|---|---|
| 400 | `BAD_REQUEST` | 参数非法/缺必填 | 不重试，映射 `FOURLIB_BAD_REQUEST` |
| 401 | `UNAUTHORIZED` | token 缺失/错误 | 不重试，映射 `FOURLIB_UNAUTHORIZED` |
| 403 | `FORBIDDEN` | 作用域越权 | 不重试，映射 `FOURLIB_FORBIDDEN` |
| 404 | `NOT_FOUND` | 资源/路径不存在 | 不重试，映射 `FOURLIB_NOT_FOUND` |
| 429 | `RATE_LIMITED` | 限流 | 可重试（最多 2 次，指数退避） |
| 5xx | `UPSTREAM_ERROR` | 服务端错误 | 读请求最多重试 2 次；写请求不自动重试 |
| — | `TIMEOUT` | 客户端超时 | 不重试，映射 `FOURLIB_TIMEOUT` |
| — | `SCHEMA_INVALID` | 响应缺字段/类型错 | 不重试，映射 `FOURLIB_SCHEMA_INVALID` |

> 服务端 5xx 的 `error.code` 允许细分，但适配器只按 HTTP 状态归类；`error.requestId` 必须与请求头一致。

### 1.5 超时语义

- 客户端超时由 `gateway.<type>.timeoutMs` 控制，默认 3000ms，必须为正整数。
- 超时后适配器立即 `abort` 请求，抛 `FOURLIB_TIMEOUT`；不得无限重试。
- 服务端建议在 2×timeout 内返回；长查询必须用分页，不得靠单次大响应。

---

## 2. knowledge / rule：合并条目读取

### 2.1 请求

```http
GET /v1/knowledge/entries?userId=u1&assistantId=a1&projectId=p1&scope=user&scopeId=u1&pageToken=&limit=100
Authorization: Bearer <token>
X-Request-Id: <uuid>
```

查询参数：

| 参数 | 必填 | 说明 |
|---|---|---|
| `userId` / `assistantId` / `projectId` | 否 | 调用上下文；服务端按自身归属表校验，越权 403 |
| `scope` | 否 | `platform|user|assistant|project`；不传 = 返回该 ctx 可见的合并结果 |
| `scopeId` | 条件 | `scope != platform` 时必填，与 ctx 一致 |
| `pageToken` | 否 | 分页游标 |
| `limit` | 否 | 1–500，默认 100 |

`rule` 同形，仅路径 `/v1/rule/entries`。`resourceType` 由路径决定，请求体不重复传。

### 2.2 响应条目

```json
{
  "key": "kb-p1",
  "status": "unique",
  "layers": [
    {
      "scope": "project",
      "resource": {
        "resourceType": "knowledge",
        "scope": "project",
        "scopeId": "p1",
        "key": "kb-p1",
        "value": "项目知识正文",
        "label": "项目知识",
        "payload": {},
        "createdAt": "2026-11-23T10:00:00.000Z",
        "updatedAt": "2026-11-23T10:00:00.000Z"
      }
    }
  ],
  "active": { "...同 resource 结构..." }
}
```

约束：

- `status` ∈ `unique|conflict`；跨层 value 不一致时必须 `conflict`，双方保留，不得静默覆盖。
- `layers` 顺序固定 `user → assistant → project → platform`；无层时为空数组，但条目不得出现无 `active` 的情况。
- `active` 必须是某层资源；`active.key` 必须等于条目 `key`。
- `resource.resourceType` 必须与路径类型一致；`scopeId` 在 `platform` 下必须为 `null`，其余非空。
- 适配器对缺字段/类型错抛 `FOURLIB_SCHEMA_INVALID`，不得用空串补齐。

### 2.3 语义

- 服务端负责归属校验（assistant ∈ user、project ∈ user/assistant）；平台侧仍保留本地归属断言作为第二道。
- `GET` 必须幂等，不得产生写副作用。
- 空结果返回 `items: []`，不得 404。

---

## 3. param：参数解析读取

### 3.1 请求

```http
GET /v1/param/resolve?userId=u1&assistantId=a1&projectId=p1&pageToken=&limit=100
```

参数同 2.1（`scope/scopeId` 可选；param 通常按 ctx 解析全层）。`rule` 与 `knowledge` 不共用 param 路径。

### 3.2 响应

```json
{
  "requestId": "3f8c...",
  "items": [
    { "key": "max_tokens", "value": "4096", "scope": "project", "scopeId": "p1" }
  ],
  "nextPageToken": null,
  "total": 1
}
```

- 同名 key 跨层冲突时，按优先级 `user > assistant > project > platform` 只返回生效值；冲突详情可由 `details.conflicts` 可选给出。
- `value` 为字符串；结构化值由调用方 JSON 解析，不在契约层展开。
- 缺 `key`/`value`/`scope`/`scopeId` 视为 `SCHEMA_INVALID`。

---

## 4. memory：写入与召回

> 内网真实实现可以是 dsh-mnemon 的 HTTP 适配层、mem0 代理或统一四库网关；**平台只认本契约**，不认 mnemon/mem0 私有字段。

### 4.1 写入

```http
POST /v1/memory/add
Authorization: Bearer <token>
X-Request-Id: <uuid>
Idempotency-Key: <uuid>
Content-Type: application/json
```

```json
{
  "userId": "u1",
  "assistantId": "a1",
  "projectId": "p1",
  "entry": {
    "key": "pref-report-style",
    "value": "蓝底白字黄突出",
    "label": "汇报风格",
    "payload": { "source": "self-iteration" }
  }
}
```

响应 `200/201`：

```json
{ "requestId": "3f8c...", "id": "mem-...", "status": "committed" }
```

- `status` ∈ `committed|queued|skipped`；`queued` 表示异步抽取，调用方不得假设立即可召回。
- 同一 `Idempotency-Key` 重放必须返回同一 `id`，不得重复写。
- 缺 `entry.key`/`entry.value` → 400 `BAD_REQUEST`。

### 4.2 召回

```http
POST /v1/memory/recall
```

```json
{
  "userId": "u1",
  "assistantId": "a1",
  "projectId": "p1",
  "query": "汇报风格",
  "limit": 10
}
```

响应：

```json
{
  "requestId": "3f8c...",
  "items": [
    {
      "key": "pref-report-style",
      "value": "蓝底白字黄突出",
      "scope": "user",
      "scopeId": "u1",
      "score": 0.82,
      "source": "mnemon"
    }
  ],
  "nextPageToken": null
}
```

- `scope` / `scopeId` 为**不可信后端输入**，平台端口层必须按 ctx 白名单复核；越界条目丢弃并审计。
- `score` 可选；`source` v1 固定 `mnemon`（若接 mem0 也归一到该值，出处放 `payload.provenance`）。
- `query` 最大 500 字符；空查询允许，返回按时间/重要性排序的条目。

---

## 5. 配置键（平台侧）

```yaml
gateway:
  knowledge:
    enabled: false
    endpoint: ""        # 例：http://127.0.0.1:4310
    token: ""           # 由 DSH__GATEWAY__KNOWLEDGE__TOKEN 注入
    timeoutMs: 3000
    limit: 100
  rule: { enabled: false, endpoint: "", token: "", timeoutMs: 3000, limit: 100 }
  param: { enabled: false, endpoint: "", token: "", timeoutMs: 3000, limit: 100 }
  mnemon:              # memory 复用既有 mnemon 客户端，路径已对齐本契约 /v1/memory/*
    endpoint: ""       # 例：http://127.0.0.1:4310；空表示 no-op 记忆通路
    token: ""          # Bearer；由 DSH__GATEWAY__MNEMON__TOKEN 注入
    timeoutMs: 3000
```

- `enabled=false` 时使用本地 FourLibService（离线门禁/无后端）；`enabled=true` 且 `endpoint` 空 → 启动失败（fail-closed），不允许静默回落。
- 新增键必须同时改 `PlatformConfig` 类型与 `config.loader.ts` 拼装；不存在“环境变量自动进配置”。
- 到内网只改：`endpoint`、`token`、`timeoutMs`、`limit`；不改代码、不改部署清单结构。

---

## 6. 本地仿真服务约定

- 路径：`scripts/sim/fourlib-sim.mjs`，端口来自 `FOURLIB_SIM_PORT`（默认 4310）。
- 路由按本契约实现四类，内存态种子数据，支持：
  - 正常（200 + 合法 items）
  - `401`（缺/错 token）
  - `5xx`（`?fail=500` 或 `X-Sim-Fail: 500`）
  - 超时（`X-Sim-DelayMs: 4000`，大于适配器 timeout）
  - 字段缺失（`X-Sim-Schema: missing`）
- 仿真服务不得要求外部依赖；`node scripts/sim/fourlib-sim.mjs` 即可起。
- 适配器五类用例必须对仿真服务真跑，不以纯函数 mock 代替。

---

## 7. 兼容与版本

- 平台请求固定带 `X-DSH-Contract: fourlib-v1`；服务端可忽略，但便于灰度。
- 未知可选字段必须忽略，不得因新增字段 500。
- 破坏性变更：路径/字段语义/错误码含义变化 → v2；v1 适配器保留至少一个发布周期。
