# DSH B30 平台侧契约（v1）

| 项 | 值 |
| --- | --- |
| 文档版本 | v1（B30 · I16 端点补齐与契约冻结；I19 增补 agent ↔ preset 最小绑定；I21 增补内部读预设口；I37a 增补内部读 agent 口） |
| 基线 | `batch/30` @ `2a5120d` |
| 基线契约 | `docs/contracts/b29-api-v1.md`（B29 v1.1.0） |
| 枚举口径 | 本文件每条端点均从 `packages/platform-core` 现行代码枚举；代码未挂出的路径不写成已实现 |
| 不在本条范围 | provider 编排、组织管理面、引擎桥内部事件契约；`@dsh/shared` 既有契约形状本条不动 |

## 0. 规矩（口径原文）

- 只写已经实现的路径，没实现的不许写成"计划中"混进去；B31 的 provider / org 另起 v2。
- 路径或字段一变就升 v2，不许原地改；改代码不改文档视为未完成。
- 错误信封统一 `{error: {code, message}}`，与现有实现对齐。

## 通用约定

- **鉴权方案**（按端点分组见各节）：
  - `Authorization: Bearer <平台令牌>`：用户/服务/agent 档 JWT，携带 `act`、`orgId`、`scope[]`、`epoch` claim。
  - `Authorization: Bearer <门户 accessToken>`：仅 `POST /v1/auth/exchange` 入口使用。
  - `X-Internal-Token`：仅 `/internal/**` 内部端点使用，不对外（本契约五组 v1 端点不涉及）。
  - facade apiKey：`POST /v1/chat/completions` legacy 模式使用；enforce 模式改走平台令牌守卫。
- **错误信封**：`{ "error": { "code": string, "message": string, "details"?: object } }`；HTTP 状态码与 `code` 对照见各节。不存在的路径/方法一律 `404 NOT_FOUND`（契约 v1 不定义 405）。
- **时间格式**：出参一律毫秒精度 ISO 8601（`createdAt` / `publishedAt` 等）。
- **分页**：`{ items, nextCursor, hasMore }`；`nextCursor` 为不透明 base64url，无下一页时为 `null`。
- **scope 定稿 8 词**：`org:read`、`org:write`、`preset:rw`、`task:rw`、`agent:rw`、`event:write`、`session:read`、`ticker:fire`。
- **跨组织口径**：令牌绑定了 `orgId` 的主体，访问其他组织资源一律 `403 ORG_MISMATCH`（不回 404，避免探测组织存在性）。

---

## 1. 认证

### 1.1 `POST /v1/auth/exchange`

门户访问令牌换平台用户令牌。

| 项 | 内容 |
| --- | --- |
| 方法 / 路径 | `POST /v1/auth/exchange` |
| 鉴权 | `Authorization: Bearer <门户 accessToken>`（门户 HS256 JWT；校验签名、`iat` 年龄，默认上限 300s）；无请求体 |
| 查询参数 | `?org=<orgId>`（可选）：命中多个组织时必填；形状须非空、无空白、无点号 |
| 成功响应 | `200`：`{ "accessToken": string, "tokenType": "Bearer", "expiresIn": 3600, "orgId": string, "roles": ("owner" \| "member")[], "scope": string[] }` |
| 错误码 | `401 UNAUTHORIZED`（缺令牌 / 无效 / 过期或签发过久 / 缺主体）；`400 INVALID_ARGUMENT`（`org` 形状非法，`details.field=org`）；`403 ORG_MISMATCH`（零命中，或指定 org 不在命中内）；`409 ORG_AMBIGUOUS`（多组织未指定 `org`，`details.candidates=string[]`）；`503 UPSTREAM_UNAVAILABLE`（组织归属查询失败 / 吊销代数不可用，fail-closed）；`500 INTERNAL`（令牌签发失败）；`404 NOT_FOUND`（路径或方法不匹配） |
| 备注 | `roles` 仅展示、不参与鉴权；`role → scope` 映射在本端点定稿：`owner` 拿全 8 词，`member` 取日常 6 词（去掉 `org:write`、`ticker:fire`） |

### 1.2 `POST /v1/auth/token`

服务凭据换服务令牌。

| 项 | 内容 |
| --- | --- |
| 方法 / 路径 | `POST /v1/auth/token` |
| 鉴权 | 无 Bearer；凭请求体 `clientId` / `clientSecret` 校验（scrypt + 常量时间比较；失败不区分"主体不存在"与"凭据错"） |
| 请求体 | `{ "clientId": string, "clientSecret": string, "scope"?: string[] }`；`scope` 缺省 = 不要范围；给了必须是非空字符串数组、词表内、不重复、最多 32 项 |
| 成功响应 | `200`：`{ "accessToken": string, "tokenType": "Bearer", "expiresIn": 1800, "orgId": string, "roles": [], "scope": string[] }`（服务令牌 `roles` 恒为 `[]`） |
| 错误码 | `400 INVALID_ARGUMENT`（body 非对象 / JSON 非法 / `clientId`、`clientSecret` 缺失或形状非法 / `scope` 形状非法，`details.field`）；`401 UNAUTHORIZED`（凭据无效，不回显 `clientId`）；`403 TOKEN_SCOPE_MISMATCH`（请求 scope 超出该 client 白名单，`details.beyond` / `details.allowed`；不静默裁剪）；`503 UPSTREAM_UNAVAILABLE`（凭据校验不可用 / 吊销代数不可用）；`500 INTERNAL`（签发失败）；`404 NOT_FOUND` |

---

## 2. 服务账号

### 2.1 `POST /v1/agents`

注册服务账号。

| 项 | 内容 |
| --- | --- |
| 方法 / 路径 | `POST /v1/agents` |
| 鉴权 | `Bearer` 平台令牌；scope `agent:rw` |
| 请求体 | `{ "name": string(≤64), "orgId"?: string \| null, "description"?: string(≤500), "presetId"?: string \| null }`；`orgId` 缺省落到令牌绑定组织；`description` 校验后不落库。`presetId` 可选：`null` / 省略 = 不绑定；给定时先校验预设存在性，不存在回 `404 PRESET_NOT_FOUND`。客户端附带的 `responsibleId` 入口不采信（差异登记附录 B） |
| 成功响应 | `201`：`{ "agentId": string, "name": string, "orgId": string, "status": "active", "presetId": string \| null, "createdAt": string }`。`presetId` 回带创建值（未绑定 `null`），与 `GET /v1/agents/:id` 详情同字段口径；列表项视图仍不带 `presetId` |
| 错误码 | `401 UNAUTHORIZED`；`403 TOKEN_SCOPE_MISMATCH`；`403 ORG_MISMATCH`；`400 INVALID_ARGUMENT`（body / `name` / `orgId` / `description` / `presetId` 形状，或令牌未绑组织且未传 `orgId`）；`404 PRESET_NOT_FOUND`（`presetId` 指向的预设不存在）；`409 CONFLICT`（同组织同名已存在）；`503 UPSTREAM_UNAVAILABLE`；`404 NOT_FOUND` |

### 2.2 `GET /v1/agents`

按组织列出服务账号（游标分页）。

| 项 | 内容 |
| --- | --- |
| 方法 / 路径 | `GET /v1/agents` |
| 鉴权 | `Bearer` 平台令牌；scope `agent:rw` |
| 查询参数 | `orgId`（必填）；`status?` = `active` \| `suspended` \| `retired`；`limit?`（默认 50，上限 200，越界截断）；`cursor?` |
| 成功响应 | `200`：`{ "items": AgentView[], "nextCursor": string \| null, "hasMore": boolean, "truncated"?: boolean }`；`AgentView = { "agentId": string, "name": string, "orgId": string, "status": AgentStatus, "createdAt": string }` |
| 错误码 | `401 UNAUTHORIZED`；`403 TOKEN_SCOPE_MISMATCH`；`403 ORG_MISMATCH`；`400 INVALID_ARGUMENT`（`orgId` / `status` / `cursor` 非法）；`400 INVALID_LIMIT`（`limit` 非正整数）；`503 UPSTREAM_UNAVAILABLE`；`404 NOT_FOUND` |

### 2.3 `GET /v1/agents/:id`（I16 新增）

服务账号详情。

| 项 | 内容 |
| --- | --- |
| 方法 / 路径 | `GET /v1/agents/:agentId`（仅单段；多级段 / 兄弟路径 `404 NOT_FOUND`） |
| 鉴权 | `Bearer` 平台令牌；scope `agent:rw`；跨组织 `403 ORG_MISMATCH` |
| 请求体 | 无 |
| 成功响应 | `200`：`{ "agentId": string, "name": string, "orgId": string, "responsibleId": string, "status": AgentStatus, "presetId": string \| null, "createdAt": string }`。字段名对齐 I07 `dsh agent show` 与 I08 `AgentsClient.get` 既有解析 |
| 错误码 | `401 UNAUTHORIZED`；`403 TOKEN_SCOPE_MISMATCH`；`403 ORG_MISMATCH`；`400 INVALID_ARGUMENT`（`agentId` 为空）；`404 AGENT_NOT_FOUND`；`503 UPSTREAM_UNAVAILABLE`；`404 NOT_FOUND`（路径形状不匹配） |
| 备注 | 详情视图比列表项多回 `responsibleId` 与 `presetId`；`presetId` 未绑定为 `null`（B30-I19 最小绑定，持久化于 `agent_identity.preset_id`） |

---

## 3. 预设（agentPreset）

### 3.1 `POST /v1/presets`

新建 draft 预设。

| 项 | 内容 |
| --- | --- |
| 方法 / 路径 | `POST /v1/presets` |
| 鉴权 | `Bearer` 平台令牌；scope `preset:write` |
| 请求体 | `{ "name": string(≤64), "orgId"?: string \| null, "manifest"?: object }`；`orgId` 缺省落到令牌绑定组织；`manifest` 缺省为 `{}` |
| 成功响应 | `201`：`{ "presetId": string, "name": string, "version": 1, "status": "draft", "digest": string, "createdAt": string }`（`digest` 服务端对规范化 manifest 算 SHA-256，客户端不得自算；响应不含 `manifest` 原文） |
| 错误码 | `401 UNAUTHORIZED`；`403 TOKEN_SCOPE_MISMATCH`；`403 ORG_MISMATCH`；`403 FORBIDDEN`（用户主体创建 `orgId=null` 平台通用预设）；`400 INVALID_ARGUMENT`（body / `name` / `orgId` / `manifest` 形状）；`409 CONFLICT`（同组织同名）；`503 UPSTREAM_UNAVAILABLE`；`404 NOT_FOUND` |
| 备注 | HTTP 读写层对 `plugins[]` 不做形状 / 明文密钥校验；该类问题在预设合成阶段拦截（附录 A） |

### 3.2 `GET /v1/presets`

按组织列出预设（游标分页）；列表项不带 `manifest`。

| 项 | 内容 |
| --- | --- |
| 方法 / 路径 | `GET /v1/presets` |
| 鉴权 | `Bearer` 平台令牌；scope `preset:read`；跨组织 `403 ORG_MISMATCH`；`status=draft` 仅返回本组织 draft（B30-I31：同组织 `service` 可取本 org draft，跨组织仍拒） |
| 查询参数 | `orgId`（必填）；`status?` = `draft` \| `published`（缺省只看 `published`）；`limit?`（默认 50，上限 200）；`cursor?` |
| 成功响应 | `200`：`{ "items": PresetSummary[], "nextCursor": string \| null, "hasMore": boolean }`；`PresetSummary = { "presetId": string, "name": string, "orgId": string \| null, "version": number, "status": "draft" \| "published", "digest": string, "publishedAt": string \| null, "createdAt": string }` |
| 错误码 | `401 UNAUTHORIZED`；`403 TOKEN_SCOPE_MISMATCH`；`403 ORG_MISMATCH`；`400 INVALID_ARGUMENT`（`orgId` / `status` / `cursor` 非法）；`400 INVALID_LIMIT`（`limit` 非正整数）；`503 UPSTREAM_UNAVAILABLE`；`404 NOT_FOUND` |

### 3.3 `GET /v1/presets/:id`

读取预设单条（含 `manifest` 原文）。

| 项 | 内容 |
| --- | --- |
| 方法 / 路径 | `GET /v1/presets/:presetId` |
| 鉴权 | `Bearer` 平台令牌；scope `preset:read`；跨组织 `403 ORG_MISMATCH`；**draft 可见性（B30-I31）**：`draft` 仅对**本组织** `service` 主体可见（同组织 `200` 回 `manifest` 原文）；跨组织 `service`、未绑 `orgId` 的 `service`、平台通用（`orgId=null`）draft 一律按 `404 PRESET_NOT_FOUND` 回；`user` / `agent` 主体口径不变 |
| 请求体 | 无 |
| 成功响应 | `200`：`{ "presetId": string, "name": string, "orgId": string \| null, "version": number, "status": "draft" \| "published", "digest": string, "publishedAt": string \| null, "createdAt": string, "manifest": object }` |
| 错误码 | `401 UNAUTHORIZED`；`403 TOKEN_SCOPE_MISMATCH`；`403 ORG_MISMATCH`；`404 PRESET_NOT_FOUND`；`503 UPSTREAM_UNAVAILABLE`；`404 NOT_FOUND` |

### 3.4 `POST /v1/presets/:id/publish`

draft 发布为新版本。

| 项 | 内容 |
| --- | --- |
| 方法 / 路径 | `POST /v1/presets/:presetId/publish` |
| 鉴权 | `Bearer` 平台令牌；scope `preset:write`；跨组织 `403 ORG_MISMATCH` |
| 请求体 | 无 |
| 成功响应 | `200`：`{ "presetId": string, "version": number, "status": "published", "digest": string, "publishedAt": string \| null }` |
| 错误码 | `401 UNAUTHORIZED`；`403 TOKEN_SCOPE_MISMATCH`；`403 ORG_MISMATCH`；`404 PRESET_NOT_FOUND`；`409 PRESET_STATE_CONFLICT`（重复发布同一 draft / 状态不允许发布 / 并发改写，请重新读取）；`503 UPSTREAM_UNAVAILABLE`；`404 NOT_FOUND` |

### 3.5 `PUT /v1/presets/:id`（I16 新增）

全量回写 draft 的 `manifest`（`plugin set` 落点）。

| 项 | 内容 |
| --- | --- |
| 方法 / 路径 | `PUT /v1/presets/:presetId` |
| 鉴权 | `Bearer` 平台令牌；scope `preset:write`；跨组织 `403 ORG_MISMATCH` |
| 请求体 | `{ "manifest": object }`，全量回写；只改 `manifest` 内容，`status` / `version` / `presetId` / `orgId` / `createdAt` 一律不动 |
| 写期校验 | 复用合成期同一套 `plugins[]` 规则（附录 A）：条目形状、`name` 命名与重名、`config` 敏感字段明文密钥（含嵌套对象 / 数组）一律落库前拦截；`${VAR}`、`${credential:REF}` 占位符放行。校验错误映射到 `400 INVALID_ARGUMENT`，`details.field=manifest`，`details.reason=bad-plugin \| bad-manifest` |
| 成功响应 | `200`：完整预设视图，形状同 §3.3（含 `manifest` 原文） |
| 错误码 | `401 UNAUTHORIZED`；`403 TOKEN_SCOPE_MISMATCH`；`403 ORG_MISMATCH`；`400 INVALID_ARGUMENT`（body / `manifest` 形状或 `plugins[]` 校验失败）；`404 PRESET_NOT_FOUND`；`409 PRESET_STATE_CONFLICT`（**`published` 预设不可改内容：请改 draft 后重新 publish 升版本**；或状态并发改写）；`503 UPSTREAM_UNAVAILABLE`；`404 NOT_FOUND` |
| 并发 / 冲突 | 沿用既有仓储 `updateManifest` 语义；不引入 ETag；published 守卫在打库前拒绝，拒绝后 `GET` 回读内容与版本号均不变 |

---

## 4. 会话（v1 公开面：本批未实现）

> 本节三条在 B30 平台 v1 公开面**均未挂出**，本批不做、不补实现。内部等价路径与现状差异逐条登记如下；是否补实现由批次负责人裁决。

### 4.1 `POST /v1/sessions` —— 未实现（本批不做）

- 现状：平台内部会话打开走 `POST /internal/sessions`（`X-Internal-Token` 校验，不对外）；`/v1/sessions` 是平台 → 引擎桥的上游路径，不是平台对外端点。

### 4.2 `POST /v1/sessions/:id/turns` —— 未实现（本批不做）

- 现状：内部等价 `POST /internal/sessions/:id/turns`，响应 `application/x-ndjson`，每行一个 `EngineEvent`，`X-Internal-Token` 校验。

### 4.3 `GET /v1/sessions/:id`（事件 NDJSON）—— 未实现（本批不做）

- 现状：不存在裸 `GET /v1/sessions/:id`。v1 面现有会话观测子路径（非本节三条，仅作现状备注）：`GET /v1/sessions/:sid/agui/snapshot`、`GET /v1/sessions/:sid/agui/events`、`GET /v1/sessions/:sid/agui/stream`、`GET /v1/sessions/:sid/trace`、`GET /v1/sessions/:sid/bind`，以及 `POST /v1/sessions/:sid/bind`。

---

## 5. 对话

### 5.1 `POST /v1/chat/completions`

OpenAI 兼容门面入口（SSE 流式）。

| 项 | 内容 |
| --- | --- |
| 方法 / 路径 | `POST /v1/chat/completions`（前缀 `facade.basePath`，缺省 `/v1`） |
| 鉴权 | legacy：`Authorization: Bearer <facade.apiKey>`；enforce：平台令牌经门面守卫判定，scope `session:read` |
| 请求体 | `{ "model": string, "messages": ChatMessage[], "stream"?: boolean, "user"?: string, "max_tokens"?: number, "temperature"?: number, "sessionId"?: string, "metadata"?: { "agentPreset"?: string } }`。`user` 字段不采信（principal 服务端派生）；`metadata.agentPreset` 有值时按预设合成 `systemPrompt` / `model` / 插件清单下发，预设不存在或合成失败静默降级为无预设，不打断对话。**B30-I24**：`agentPreset` 可为 `agt_` 开头的 agentId；门面在打开会话前解析其绑定的 presetId（agent 不存在 / 未绑定 / 查询失败 → 按无预设降级），下游合成与下传桥的均为解析后的 presetId；桥与进程池键只认 presetId，不识别 agentId |
| 成功响应 | `200`，`content-type: text/event-stream; charset=utf-8`；逐帧 `data: {chat.completion.chunk}`，收尾 `data: [DONE]`；chunk 形状 `{ id, object:"chat.completion.chunk", created, model, choices:[{ index, delta:{ role?, content?, tool_calls? }, finish_reason }], usage? }` |
| 错误码 | 鉴权拒绝：`401 UNAUTHORIZED`（含 `EPOCH_STALE` 令牌已吊销）；`403 FORBIDDEN_POLICY`（缺端点要求 scope，`details.missing=string[]`）。会话 / 引擎期错误不回 HTTP 错误体，写入 SSE error 帧 `{ error:{ message, type, code, retry_after? } }` 后收尾 `[DONE]`；客户端断连不补发 error 帧 |

---

## 6. 内部端点（仅供引擎桥使用，不对外）

> 本组路径只服务平台 ↔ 引擎桥之间的内部调用，**不对外门户 / 用户暴露**；鉴权统一走 `X-Internal-Token`（与 `internal/sessions` 同一套内部令牌，常量时间比较；缺头 / 空串 / 错值 / 多段空白一律 `401 UNAUTHORIZED` fail-closed），不走平台 Bearer 令牌与 scope 判定。

### 6.1 会话内部端点（既有现状登记）

- `POST /internal/sessions`：打开会话。
- `DELETE /internal/sessions/:id`：关闭会话（幂等）。
- `POST /internal/sessions/:id/turns`：turn 流（`application/x-ndjson`，每行一个 `EngineEvent`）。

### 6.2 `GET /internal/presets/:presetId`（B30-I21 新增）

引擎桥按 `presetId` 回读预设（含 `manifest` 原文）；补 I18 返工遗留的注入缝——桥手里只有内部令牌与平台地址、没有服务账号令牌，故平台侧开此内部读口。

| 项 | 内容 |
| --- | --- |
| 方法 / 路径 | `GET /internal/presets/:presetId` |
| 用途 | 桥内部按预设 ID 读取预设契约；**仅供桥调用，不对外** |
| 鉴权 | `X-Internal-Token`（与 `internal/sessions` 同一套 `archive.internalToken`；不复用 `facade.apiKey`） |
| 请求体 | 无 |
| 成功响应 | `200`：`{ "presetId": string, "name": string, "orgId": string \| null, "state": "draft" \| "published", "manifest": object }`。`state` 即仓储 `status`；`manifest` 原样回带，不裁剪、不改结构；不回 `version` / `digest` / 时间戳等公开视图字段 |
| 错误码 | `401 UNAUTHORIZED`（内部令牌缺失 / 无效）；`404 PRESET_NOT_FOUND`（预设不存在，错误码沿用既有预设端点）；`503 UPSTREAM_UNAVAILABLE`（PG 未配置 / 仓储休眠） |
| 备注 | 与 §3.3 `GET /v1/presets/:id` 是两条独立路径：公开面走平台令牌 + scope + 跨组织 `403` 口径；本内部口只验内部令牌，不做组织 / draft 可见性过滤 |

### 6.3 `GET /internal/agents/:agentId`（B30-I37a 新增）

引擎桥按 `agentId` 解析其绑定的 `presetId`：SDK 契约把 agentId 经 `metadata.agentPreset` 下传，桥侧需先解析成 presetId 再 mount 预设；平台侧此前只有 I21 的 preset 读口，本口补 agentId → presetId 的内部解析出口。数据与 I24 门面 agent→preset 解析同一份 `agent_identity` 仓储，是该数据的第二个出口，不另写绑定逻辑。

| 项 | 内容 |
| --- | --- |
| 方法 / 路径 | `GET /internal/agents/:agentId` |
| 用途 | 桥内部按 agentId 读取其绑定的 presetId（连同 orgId / status）；**仅供桥调用，不对外** |
| 鉴权 | `X-Internal-Token`（与 `internal/sessions` 同一套 `archive.internalToken`；不复用 `facade.apiKey`） |
| 请求体 | 无 |
| 成功响应 | `200`：`{ "agentId": string, "orgId": string, "presetId": string \| null, "status": "active" \| "suspended" \| "retired" }`。`presetId` 未绑定时显式 `null`（不省略字段、不回空串） |
| 错误码 | `401 UNAUTHORIZED`（内部令牌缺失 / 无效）；`404 AGENT_NOT_FOUND`（agent 不存在，错误码沿用既有 agent 端点）；`503 UPSTREAM_UNAVAILABLE`（PG 未配置 / 仓储休眠） |
| 备注 | 与 §2.3 `GET /v1/agents/:id` 是两条独立路径：公开面走平台令牌 + scope + 跨组织 `403` 口径；本内部口只验内部令牌，不做组织 / 状态可见性过滤 |

### 6.4 `agentPreset` 在 SDK 形态下的语义（B30-I42 新增）

SDK 形态（`dsh-sdk-app` profile）下，`metadata.agentPreset` 是**平台侧绑定提示**：取值为平台 id（`agt_…` agentId / `ps_…` presetId）时，桥**不向引擎 registry 发起 mount**，预设生效路径是 I37b 解析 → 进程级 patch 渲染（profile 注册表覆盖行 + 插件 insert 行），不走引擎 npm 包注册表。其余取值（npm 包名、本地绝对路径）沿用既有装载通道行为，本条不改。

| 项 | 内容 |
| --- | --- |
| 分流形态 | `metadata.agentPreset` 命中正则 `^(agt_\|ps_)` 即判为平台 id |
| 桥行为 | 跳过引擎 mount；返回 `{ mounted: false, status: 'skipped', detail: 'platform-id' }`；留痕日志 `[bridge-preset] mount=skipped reason=platform-id value=<原值>` |
| 生效路径 | 平台 id 经 I37b 解析器解析为绑定 presetId，再由进程级 patch 渲染落到 SDK profile；引擎 registry 不参与本路径 |
| 不变项 | 非平台前缀取值（npm 包名 / 绝对路径）原样进既有装载通道；dormant / unwired / 既有失败路径判据一律不变 |

---

## 附录 A. 预设 manifest 与 `plugins[]` 字段口径（沿用 I06）

### A.1 manifest 字段

预设 manifest 是一个对象。B29 既有字段保持不变，B30 追加 `plugins[]`：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `systemPrompt` | string | 否 | 人设 / 指令文本（裁剪后原样透传） |
| `model` | string | 否 | 模型选择标识；缺失时取部署级默认模型 |
| `mcp[]` | array | 否 | MCP 服务清单（B29 既有） |
| `tools[]` | string[] | 否 | 允许调用的工具白名单（B29 既有） |
| `skills[]` | string[] | 否 | 技能引用清单（B29 既有） |
| `limits{}` | object | 否 | 代次 / 时长 / 预算限额（B29 既有） |
| `plugins[]` | array | 否 | 随预设固化的插件声明清单；未声明时合成结果为空数组 |

### A.2 `plugins[]` 元素结构

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `name` | string | 是 | 预设内唯一名称（展示与引用键）；匹配 `^[A-Za-z0-9][A-Za-z0-9_-]*$`；同一预设内不可重复 |
| `package` | string | 是 | 插件包名（npm 包名或本地包标识）；非空白字符串 |
| `config` | object | 否 | 插件配置对象；缺省 `{}`。非敏感值可为 string / number / boolean / object / array；敏感字段按 A.3 处理 |

### A.3 密钥引用规则

- `config` 中**敏感字段**（键名命中 `/api[-_]?key|secret|token|password|passwd|credential/i`，大小写不敏感）的值**必须是变量引用占位符**；明文密钥一律拒绝。
- 占位符形式：`${VAR}`（`VAR` 为非空标识）；兼容 `${credential:REF}`。
- 非敏感字段（`endpoint`、`window`、`channel` 等）不做占位符约束，原样保留。
- 扫描递归进入嵌套对象与数组元素；嵌套层敏感字段同样适用。
- 校验位置：`POST /v1/presets` 与 `GET` 读写层只做 manifest 对象透传，插件规则在合成阶段拦截；`PUT /v1/presets/:id` 在写期落库前复用同一套规则拦截（§3.5）。

允许：`{ "apiKey": "${KB_API_KEY}", "endpoint": "https://kb.local" }`
拒绝：`{ "apiKey": "sk-abc123" }`、`{ "token": "plain-token" }`、`{ "nested": { "secret": "plain" } }`。

### A.4 合成结果

`ComposedPreset` 在 `{ systemPrompt, model, mcp[], meta }` 基础上追加 `plugins[]`：归一后插件清单，顺序保持声明顺序，无插件为 `[]`；`meta.digest` 规范化摘要纳入 `plugins[]`，插件清单变化必然导致 digest 变化。

## 附录 B. 实现差异与未决登记

| # | 差异点 | 现状 | 处置口径 |
| --- | --- | --- | --- |
| B-1 | 预设端点 scope 用词 | 既有代码写期判定 `preset:write`、读期判定 `preset:read`；8 词定稿词表为 `preset:rw` | 本条按代码真值记录；词表归一归后续 issue，本批不改判定 |
| B-2 | agent ↔ preset 绑定 | B30-I19 已落地：`agent_identity.preset_id` 可空列；`POST /v1/agents` 采信可选 `presetId`（不存在 → `404 PRESET_NOT_FOUND`）；`GET /v1/agents/:id` 回带 `presetId`（未绑定 `null`）。B30-I24：`POST` 201 响应同样回带 `presetId`；门面把 `agt_` agentId 解析成绑定 presetId 后再下传桥 | 本条为最小绑定（1 agent : 0..1 preset，存在性校验不区分组织）；组织 / 权限 / 多预设绑定语义归 B31 |
| B-3 | 会话 v1 公开面 | §4 三条未在平台 v1 面挂出；打开 / turn 流走 `/internal/sessions`（内部令牌） | 本批不补实现；是否对外暴露由负责人裁决 |
| B-4 | 预设 ID 前缀 / 版本号 | 仓储 `preset_id` 前缀为 `ps_`；新建 version=1，首次发布 version=2 | 出参原样回存储值；前缀与版本语义与 B29 契约示例的偏差沿用既有记账 |
