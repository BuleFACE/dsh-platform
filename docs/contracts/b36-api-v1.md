# DSH B36 平台侧契约（v1）：四库写 API 对外化

| 项 | 值 |
| --- | --- |
| 文档版本 | v1（B36 · I09 端点与错误码登记；对外化 B36-I01 已合入实现） |
| 基线 | `batch/36` @ `6d108d4` |
| 基线契约 | `docs/contracts/b29-api-v1.md`（B29 v1.1.0）、`docs/contracts/b30-api-v1.md`（B30 v1） |
| 权威来源 | `packages/platform-core/src/fourlib/fourlib.controller.ts`（I01，PR #417）＋ `fourlib/ownership.ts` ＋ `fourlib/fourlib.service.ts` |
| 枚举口径 | 本文件每条端点、字段、状态码、错误码均从上述现行代码逐条枚举；代码里没有的分支不写进本文件 |
| 不在本条范围 | 客户端改动、Nest 挂载 / DI 接线（`mount/**`、`app.module.ts`）、按令牌 scope 细分 fourlib 权限、分页与幂等表 |
| 与 `docs/fourlib-endpoint-contract.md` 的关系 | 那份契约定义的是**内网真实四库的入向端点**（平台作为客户端去调外部四库）；本文件定义的是**平台自身对外的四库写 / 读 API**（平台作为服务端）。两者正交，互不覆盖 |

## 0. 规矩

- 写的是**已实现**的路径与分支。实现里没有的错误码、状态码、字段，本文件一律不登记。
- 出参字段名与类型从 `fourlib.controller.ts` 的视图函数抄，不自行改名（`metaOf` L427-438、`readViewOf` L440-446）。
- HTTP 映射就是从 `handleHttp` / `handleServiceError` 的分支翻译出来的，**不是设计意图**；实现与判据不符的，记在附录 A，不在正文"美化"。
- v1 内只增不改；路径或字段语义一变即升 v2。

## 1. 通用约定

| 项 | 约定 | 代码位 |
| --- | --- | --- |
| 路径前缀 | `/v1/orgs/<orgId>/fourlib/resource`（`ORG_CONFIG_PATH_PREFIX = '/v1/orgs'`） | `org/org-config.controller.ts:32`、`fourlib.controller.ts:50-52` |
| 路由形状 | 只认两种：集合 3 段（`<orgId>/fourlib/resource`）、单条 6 段（`.../<type>/<scope>/<key>`）；段数不是 3 或 6、`fourlib` / `resource` 段名不符、任一段为空 → 路由不命中 | `matchFourLibPath` L180-209 |
| 尾斜杠 / query | 尾斜杠剥掉，query 不参与路由判定 | L181 |
| 编码 | 路径段做 `decodeURIComponent`；解码失败按不命中处理 | L190-208 |
| 鉴权 | `Authorization: Bearer <平台令牌>`（`Bearer` 大小写不敏感，取 `Authorization` 头，头名大小写不敏感） | L86-101 |
| 错误信封 | `{ "error": { "code": string, "message": string, "details"?: object } }` | `org-config.controller.ts:136-145` |
| 时间 | 毫秒精度 ISO 8601（`createdAt` / `updatedAt`），**写与读同一出口归一**（B36-I15 起：写响应不再回 `Date.toString()` 形态；同一行写后 GET 与写响应等值） | L417-418、`pg-provider.ts` 读写共用 `toIso` |
| body 上限 | 256 KB（`FOURLIB_MAX_BODY_BYTES = 256 * 1024`），按 UTF-8 字节数计 | L54、L619-627 |
| 分页 | **无**。list 单层全量返回，量级由四库自身规模决定（L28-30） | L546-564 |
| 幂等 | **无幂等表**；upsert 对同一身份天然幂等，重复提交结果一致 | L29-30、L516 |

**租户维度只认路径。** `orgId` 恒取 `:orgId` 路径段；body 里多带 `orgId` 一律 `400 INVALID_ARGUMENT`（白名单外键）。令牌绑定了组织且与路径不符 → `403 ORG_MISMATCH`。

**鉴权端口。** 控制器只依赖 `FourLibAuthPort.authorize(headers)`（L82-84）。演示期实现 `staticFourLibTokenAuth` 为 fail-closed：未配置令牌 → 恒 401；比较先比长度再 `timingSafeEqual`（L108-124）。端口可返回 `401 UNAUTHORIZED` 或 `403 TOKEN_SCOPE_MISMATCH`，原样透出（L470-474）。

**主体 → 上下文。** `contextFromSubject`（L222-231）：

| 令牌主体 `typ` | `ctx` 派生 |
| --- | --- |
| `user` | `userId = uid` |
| `agent` | `assistantId = uid`，`userId = ownerUserId`（缺省则无） |
| `service` | 无 `userId` / `assistantId`，只有 `orgId`（可跨 org） |

`subject.projectId` 有值才进 `ctx.projectId`（项目层读写的唯一来源，令牌未绑项目则 project 层不可写、不可读）。

`subject.uid` 为空串 → `401 UNAUTHORIZED`（`缺少主体`，L476-478）。

---

## 2. 端点

三条端点全部落在 `/v1/orgs/:orgId/fourlib/resource` 之下。`orgId` 形状：非空、不含空白、不含点号，否则 `400 INVALID_ARGUMENT`（`details.field=orgId`，L484-486）。

### 2.1 `POST /v1/orgs/:orgId/fourlib/resource`

写入（upsert）一条四库资源。**判据 1 的落点：写响应不回明文 `value`。**

| 项 | 内容 |
| --- | --- |
| 方法 / 路径 | `POST /v1/orgs/:orgId/fourlib/resource`（集合 3 段） |
| 鉴权 | `Bearer` 平台令牌；令牌绑组织且 `≠ :orgId` → `403 ORG_MISMATCH` |
| 请求体 | `{ "resourceType": "memory"\|"knowledge"\|"rule"\|"param", "scope": "platform"\|"assistant"\|"user"\|"project", "scopeId"?: string, "key": string, "value": string, "label"?: string, "payload"?: object }` |
| body 白名单 | 只收上面 7 个键（`UPSERT_KEYS`，L265）；多任何一个键 → `400 INVALID_ARGUMENT`，`message` 明示"四库资源只接受 {…}，不接受 <多出的键>" |
| 字段校验 | `resourceType` 必须在 4 值枚举内；`scope` 必须在 4 值枚举内；`key` 非空串（服务端 `trim`）；`value` 必须是字符串（**允许空串**）；`label` 给定时必须是字符串；`payload` 给定时必须是对象（非 `null`、非数组）。违反 → `400 INVALID_ARGUMENT`，`details.field` 指向该字段（L302-325） |
| `scopeId` 形状 | `platform` ⇒ 必须省略或显式 `null`，带了值 → `400 FOURLIB_SCOPE_INVALID`；非 `platform` ⇒ 必须是非空字符串（服务端 `trim`），缺 / 空串 → `400 FOURLIB_SCOPE_INVALID`（L327-351） |
| 归属断言 | 在 `FourLibService.upsertFor` 内、落库前执行（`fourlib.service.ts:40-45` → `ownership.ts:231-292`）；失败 → `403`，**`error.code` = `FOURLIB_NOT_OWNED` / `FOURLIB_OWNERSHIP_UNREGISTERED`**（B36-I07 起落 body，不再塌成 `FORBIDDEN`） |
| 成功响应 | `201`：`FourLibResourceMeta`（**不含 `value`、不含 `payload`**） |
| 错误码 | `401 UNAUTHORIZED`；`403 ORG_MISMATCH`；`403 TOKEN_SCOPE_MISMATCH`（写要 `org:write`，`details={required,have}`）；`403 FOURLIB_NOT_OWNED` / `403 FOURLIB_OWNERSHIP_UNREGISTERED`（归属失败，见 §4）；`400 INVALID_ARGUMENT`；`400 FOURLIB_SCOPE_INVALID`；`503 UPSTREAM_UNAVAILABLE`；`404 NOT_FOUND`（路径 / 方法不匹配） |
| 语义 | **upsert，不是 create**：同一 `(orgId, resourceType, scope, scopeId, key)` 重复写覆盖旧值，仍回 `201`（L516 注释：判据 1 钉死 201）。表无 version 列，重复写入只推进 `updatedAt` |

请求示例（user 层，带可选字段）：

```http
POST /v1/orgs/org_01JABCDEF/fourlib/resource HTTP/1.1
Authorization: Bearer <平台令牌>
Content-Type: application/json

{
  "resourceType": "rule",
  "scope": "user",
  "scopeId": "usr_01JABCDEF",
  "key": "reply.tone",
  "value": "先给结论，再给依据",
  "label": "回复语气",
  "payload": { "source": "cli" }
}
```

`201` 响应（**注意：没有 `value`，也没有 `payload`**）：

```json
{
  "orgId": "org_01JABCDEF",
  "resourceType": "rule",
  "scope": "user",
  "scopeId": "usr_01JABCDEF",
  "key": "reply.tone",
  "label": "回复语气",
  "createdAt": "2026-12-13T02:10:00.000Z",
  "updatedAt": "2026-12-13T02:10:00.000Z"
}
```

`platform` 层示例（`scopeId` 必须省略，响应里恒为 `null`）：

```json
{
  "resourceType": "knowledge",
  "scope": "platform",
  "key": "faq.billing.v1",
  "value": "计费相关 FAQ 正文……"
}
```

```json
{
  "orgId": "org_01JABCDEF",
  "resourceType": "knowledge",
  "scope": "platform",
  "scopeId": null,
  "key": "faq.billing.v1",
  "createdAt": "2026-12-13T02:11:03.412Z",
  "updatedAt": "2026-12-13T02:11:03.412Z"
}
```

形状违规示例（`platform` 带 `scopeId`）：

```json
{
  "error": {
    "code": "FOURLIB_SCOPE_INVALID",
    "message": "platform 作用域不允许携带 scopeId",
    "details": { "field": "scopeId", "scope": "platform" }
  }
}
```

### 2.2 `GET /v1/orgs/:orgId/fourlib/resource`

按**单层**列出资源（不做跨层合并输出；合并只在内部走一次 `merge` 再按层过滤）。

| 项 | 内容 |
| --- | --- |
| 方法 / 路径 | `GET /v1/orgs/:orgId/fourlib/resource`（集合 3 段） |
| 鉴权 | `Bearer` 平台令牌；跨组织 `403 ORG_MISMATCH` |
| 查询参数 | `resourceType`（必填，4 值枚举）；`scope`（必填，4 值枚举）；`scopeId`（`platform` 层禁止携带非空值，其余层必填） |
| 参数校验 | `resourceType` 缺 / 非枚举 → `400 INVALID_ARGUMENT`（`details.field=resourceType`）；`scope` 缺 / 非枚举 → `400 INVALID_ARGUMENT`（`details.field=scope`）；`scopeId` 形状 → `400 FOURLIB_SCOPE_INVALID`（与写入侧同一口径，`resolveScopeTarget` L370-405） |
| 可见性 | `platform` 层恒可读；其余层「请求的 `scopeId` 必须等于主体自身在该层的标识」，否则 `403 FORBIDDEN`（`只能读取自身的 <scope> 作用域层`，`details={scope, scopeId}`，L242-251） |
| 成功响应 | `200`：`{ "orgId": string, "resourceType": ResourceType, "scope": Scope, "scopeId": string\|null, "total": number, "items": FourLibReadView[] }` |
| `FourLibReadView` | `{ orgId, resourceType, scope, scopeId, key, label?, createdAt, updatedAt, value, payload? }`——**读响应带正文**（L422-425） |
| 排序 | `items` 按 `key` 升序（`localeCompare`，L556） |
| 错误码 | `401 UNAUTHORIZED`；`403 ORG_MISMATCH`；`403 TOKEN_SCOPE_MISMATCH`（读要 `org:read`，`details={required,have}`）；`403 FORBIDDEN`（跨层读，`details={scope,scopeId}`）；`403 FOURLIB_NOT_OWNED` / `FOURLIB_OWNERSHIP_UNREGISTERED`（归属断言失败）；`400 INVALID_ARGUMENT`；`400 FOURLIB_SCOPE_INVALID`；`503 UPSTREAM_UNAVAILABLE`；`404 NOT_FOUND` |
| 空结果 | 该层无数据回 `200` + `"total": 0, "items": []`，**不 404** |

请求示例：

```http
GET /v1/orgs/org_01JABCDEF/fourlib/resource?resourceType=memory&scope=assistant&scopeId=agt_01JABCDEF HTTP/1.1
Authorization: Bearer <平台令牌>
```

`200` 响应：

```json
{
  "orgId": "org_01JABCDEF",
  "resourceType": "memory",
  "scope": "assistant",
  "scopeId": "agt_01JABCDEF",
  "total": 1,
  "items": [
    {
      "orgId": "org_01JABCDEF",
      "resourceType": "memory",
      "scope": "assistant",
      "scopeId": "agt_01JABCDEF",
      "key": "mem.turn.15",
      "label": "第 15 轮摘要",
      "createdAt": "2026-12-12T09:00:00.000Z",
      "updatedAt": "2026-12-13T01:20:44.008Z",
      "value": "用户问的是发票抬头修改流程……",
      "payload": { "turns": [15, 16] }
    }
  ]
}
```

跨层读示例（user 令牌读 assistant 层）：

```json
{
  "error": {
    "code": "FORBIDDEN",
    "message": "只能读取自身的 assistant 作用域层",
    "details": { "scope": "assistant", "scopeId": "agt_01JABCDEF" }
  }
}
```

### 2.3 `GET /v1/orgs/:orgId/fourlib/resource/:type/:scope/:key`

取单条。

| 项 | 内容 |
| --- | --- |
| 方法 / 路径 | `GET /v1/orgs/:orgId/fourlib/resource/:type/:scope/:key`（单条 6 段） |
| 鉴权 | `Bearer` 平台令牌；跨组织 `403 ORG_MISMATCH` |
| 路径参数 | `:type` 必须在 4 值枚举内；`:scope` 必须在 4 值枚举内；`:key` 非空（`trim` 后，L589-592）。路径段均经 `decodeURIComponent` |
| 查询参数 | `scopeId`：`platform` 层禁止携带非空值，其余层必填；形状违规 → `400 FOURLIB_SCOPE_INVALID` |
| 可见性 | 同 §2.2（`platform` 恒可读，其余层只读自身层，否则 `403 FORBIDDEN`） |
| 成功响应 | `200`：单个 `FourLibReadView`（**不是数组、不包 `items`**，L613） |
| 错误码 | `401 UNAUTHORIZED`；`403 ORG_MISMATCH`；`403 TOKEN_SCOPE_MISMATCH`；`403 FORBIDDEN`；`400 INVALID_ARGUMENT`（`:type` / `:scope` 非枚举、`key` 为空）；`400 FOURLIB_SCOPE_INVALID`；`404 NOT_FOUND`（资源不存在，`details={resourceType, scope, scopeId, key}`）；`503 UPSTREAM_UNAVAILABLE` |
| 不命中 | 段数不是 3 或 6（如 `/fourlib/resource/t/s` 只有 5 段）→ 路由不命中 → `404 NOT_FOUND`（`message=路由不存在`） |

请求示例：

```http
GET /v1/orgs/org_01JABCDEF/fourlib/resource/memory/assistant/mem.turn.15?scopeId=agt_01JABCDEF HTTP/1.1
Authorization: Bearer <平台令牌>
```

`200` 响应：

```json
{
  "orgId": "org_01JABCDEF",
  "resourceType": "memory",
  "scope": "assistant",
  "scopeId": "agt_01JABCDEF",
  "key": "mem.turn.15",
  "label": "第 15 轮摘要",
  "createdAt": "2026-12-12T09:00:00.000Z",
  "updatedAt": "2026-12-13T01:20:44.008Z",
  "value": "用户问的是发票抬头修改流程……",
  "payload": { "turns": [15, 16] }
}
```

`404` 响应：

```json
{
  "error": {
    "code": "NOT_FOUND",
    "message": "资源不存在",
    "details": {
      "resourceType": "memory",
      "scope": "assistant",
      "scopeId": "agt_01JABCDEF",
      "key": "mem.turn.9999"
    }
  }
}
```

---

## 3. 状态码表

只列 `handleHttp` 实际能吐出的状态码。**没有 405**：方法不支持与路径不匹配一样回 `404 NOT_FOUND`（L465-468，与 I21 / 成员端点同口径）。**没有 409**（无版本列，upsert 不冲突）；**没有 500**（本控制器无兜底分支，存储炸了走 503）。

| 状态码 | 触发条件 | 代码位 |
| --- | --- | --- |
| `201` | `POST` 集合路径，鉴权与 body 校验通过，`upsertFor` 成功（含覆盖写） | L511-517 |
| `200` | `GET` 集合路径（按层列表）或 `GET` 单条路径，命中数据（列表可为空集合） | L557-564、L613 |
| `400` (`INVALID_ARGUMENT`) | body 为空 / 非 JSON / 非对象 / 含白名单外键 / 某字段类型或枚举不合法 / body 超 256 KB / `orgId` 含空白或点号 / `resourceType` 或 `scope` 缺失或非枚举 / `:type`、`:scope` 非枚举 / `key` 为空 / `FourLibValidationError` | L484-486、L499-510、L577-592、L619-627、L639-643 |
| `400` (`FOURLIB_SCOPE_INVALID`) | `scope/scopeId` 形状违反 001 `chk_fourlib_scope_id` 同口径约束：`platform` 带了非空 `scopeId`，或非 `platform` 缺 / 空 `scopeId` | L327-351、L383-403、L503-508 |
| `401` (`UNAUTHORIZED`) | 鉴权端口拒绝（缺头 / 非 `Bearer` / 令牌不匹配 / 令牌未配置）、或令牌主体 `uid` 为空 | L470-478 |
| `403` (`ORG_MISMATCH`) | 令牌绑定的 `orgId` 与路径 `:orgId` 不同 | L481-483 |
| `403` (`TOKEN_SCOPE_MISMATCH`) | 鉴权端口判定令牌范围不覆盖（端口返回该码） | L79、L470-474 |
| `403` (`FORBIDDEN`) | 归属断言失败（`FourLibOwnershipError`，含未登记子类），或读请求跨层 | L242-251、L543-544、L594-595、L636-638 |
| `404` (`NOT_FOUND`) | 路径形状不命中（段数 / 段名 / 空段 / 解码失败）；集合路径上用了 `GET`、`POST` 以外的方法；单条路径上用了 `GET` 以外的方法；单条资源不存在 | L460、L465-468、L605-612 |
| `503` (`UPSTREAM_UNAVAILABLE`) | 存储层抛非业务异常（SQL 失败、连接不可用等）；**不透传上游错误原文** | L644 |

---

## 4. 错误码表

登记口径：`HTTP body code` = 客户端在 `error.code` 拿到的字符串；`内部 code` = 代码里 `Error` 子类的 `.code`，用于端口 / 审计判定，**不一定出现在 body 里**（差异见附录 A-1）。

| code | 通路 / HTTP | 触发条件 | 语义 |
| --- | --- | --- | --- |
| `INVALID_ARGUMENT` | body code · 400 | 请求体为空 / 非法 JSON / 非对象；含白名单外键；`resourceType`、`scope`、`key`、`value`、`label`、`payload` 任一形状或枚举不合法；`orgId` 含空白或点号；query / 路径里的 `resourceType`、`scope` 缺失或非枚举；`key` 为空；body 超 256 KB | 入参形状错误。`details.field` 指向出错字段（`body` / `orgId` / `resourceType` / `scope` / `key` / `value` / `label` / `payload`） |
| `FOURLIB_SCOPE_INVALID` | body code · 400 | `platform` 层带了非空 `scopeId`；非 `platform` 层缺 `scopeId` 或为空白串。写入（body）、列表（query）、单条（query）三处共用同一判定 | **作用域形状**错误，与数据库 `chk_fourlib_scope_id` 同口径（`platform ⇒ NULL`，其余 ⇒ 非空）。与 `INVALID_ARGUMENT` 分开是为了让调用方能区分"填错了值"与"这一层根本不该有这个字段"。`details={field:'scopeId', scope}` |
| `FOURLIB_NOT_OWNED` | 内部 code（HTTP 落 `403 FORBIDDEN`） | `assertWriteOwnership` / `assertContextOwnership` 判定目标主体与调用主体不一致，或已登记归属不属于调用主体：`user` 层 `scopeId ≠ ctx.userId`；`assistant` 层 `scopeId ≠ ctx.assistantId` 或该 assistant 登记的 `owner_user_id ≠ ctx.userId`；`project` 层 `scopeId ≠ ctx.projectId` 或该 project 不属于 `ctx.userId` / `ctx.assistantId` | **登记了但不属于你**——重试无效，属越权。`FourLibOwnershipError.code`（`ownership.ts:44`） |
| `FOURLIB_OWNERSHIP_UNREGISTERED` | 内部 code（HTTP 落 `403 FORBIDDEN`） | `assistant` 层在 strict 归属注册表下**未登记**，且注册表未提供 `resolveAssistantOwner` 端口或反查不到 owner。写入前 / 组装前各一处 | **未登记、可对账修复**：先 `POST /v1/agents` 建代理或补登记归属后重试即可。刻意与 `FOURLIB_NOT_OWNED` 分开，避免把"数据缺行"误报成"越权"（`ownership.ts:57-79`）。注意 `project` 层未登记在 strict 下仍报 `FOURLIB_NOT_OWNED`（`ownership.ts:284-291`），不走本码 |
| `AGENT_ORPHANED` | body code · 503（登记于 `POST /v1/agents`） | agent 创建成功后归属登记失败、**且**反向补偿（置 `retired`）也失败：agent 留在 `active` 但无归属行 | **孤儿态，必须人工对账**，绝不静默 201。`details={agentId, code, orgId}`（`identity/agents.controller.ts:90、509-537`）。本码不由 §2 三条四库端点产出，登记在此是因为它与 `FOURLIB_OWNERSHIP_UNREGISTERED` 是同一条归属链的两端 |
| `AGENT_OWNERSHIP_REGISTER_FAILED` | body code · 503 | 归属登记失败但补偿成功（agent 已置 `retired`） | 可**重试创建**；与 `AGENT_ORPHANED` 的区别只在补偿是否成功（`agents.controller.ts:88、540-547`） |
| `FORBIDDEN` | body code · 403 | 归属断言失败（承载上面两个内部码）、或读请求的 `(scope, scopeId)` 不等于主体自身层 | 通用拒绝。`details.reason` 是归属异常的原 `message` 文本（`reason` 字段名承载的是 message，不是 code，见附录 A-1） |
| `ORG_MISMATCH` | body code · 403 | 令牌绑定组织 ≠ 路径 `:orgId` | 跨组织访问被拒；不回 404，避免探测组织存在性 |
| `UNAUTHORIZED` | body code · 401 | 鉴权端口拒绝（未配置令牌 / 缺 `Authorization` / 非 `Bearer` / 值不匹配）、主体 `uid` 为空 | fail-closed：认证任何不确定都回本码 |
| `TOKEN_SCOPE_MISMATCH` | body code · 403 | **控制器**判定令牌 scope 不覆盖目标操作：`GET` 要 `org:read`、`POST` 要 `org:write`（B36-I07 起；与成员面同码）。`details={required, have[]}`；主体没透传 scopes 时**fail-closed 一律拒**，`message` 明示「装配缺口」 | 令牌范围不足；写权限不足也回本码 |
| `NOT_FOUND` | body code · 404 | 路径 / 方法不匹配；单条资源不存在 | 通用 404。**v1 不定义 405** |
| `UPSTREAM_UNAVAILABLE` | body code · 503 | 存储层非业务异常 | 四库数据暂不可用。响应固定文案"四库数据暂不可用，稍后重试"，**不回显 SQL / 上游原文** |

---

## 5. 隔离与作用域

### 5.1 层可见性（读）

| 调用主体 | `platform` | `user` | `assistant` | `project` |
| --- | --- | --- | --- | --- |
| `user` 令牌 | 可读 | 只读自身 `uid` | 不可读 | 不可读（令牌无 `projectId` 时） |
| `agent` 令牌 | 可读 | 只读其归属用户 `ownerUserId` | 只读自身 `uid` | 令牌带 `projectId` 时可读该层 |
| `service` 令牌 | 可读 | 不可读（无 `userId`） | 不可读 | 不可读 |

判定就是 `ownScopeId(ctx, scope) === 请求的 scopeId`（L234-239、L242-251）；`platform` 提前放行。跨层只读台账（管理员视角）走 `FourLibService.adminOverview()`，**不在对外端点**。

### 5.2 写入门槛（写）

| 目标层 | 要求 | 违反结果 |
| --- | --- | --- |
| `platform` | `scopeId` 必须为空。**代码不校验主体归属**（`assertWriteOwnership` 无 `platform` 分支，落到底直接返回） | 只有形状错误回 `400 FOURLIB_SCOPE_INVALID`；任意已认证主体均可写（见附录 A-3） |
| `user` | `ctx.userId` 非空且 `= scopeId` | `403 FORBIDDEN`（`FOURLIB_NOT_OWNED`）。`service` 令牌无 `userId`，恒拒 |
| `assistant` | `ctx.assistantId` 非空且 `= scopeId`，且该 assistant 已登记归属调用者 | `403 FORBIDDEN`（不一致 → `FOURLIB_NOT_OWNED`；未登记 → `FOURLIB_OWNERSHIP_UNREGISTERED`，可补登记后重试） |
| `project` | `ctx.projectId` 非空且 `= scopeId`，且该 project 属于调用者或其 assistant | `403 FORBIDDEN`（未登记在 strict 下也报 `FOURLIB_NOT_OWNED`） |

**user 层只能写自己**：`user` 层写入的唯一合法 `scopeId` 就是令牌主体自身的 `userId`（`agent` 令牌则是其 `ownerUserId`）。传别人的 `userId` → `403 FORBIDDEN`，不存在"代写"通道。

### 5.3 与数据库 CHECK 的同口径

| 层 | `scope_id` 列值 | 契约 | DB 约束 |
| --- | --- | --- | --- |
| `platform` | `NULL` | 请求不得携带 `scopeId` | `chk_fourlib_scope_id` |
| `assistant` / `user` / `project` | 非空字符串 | 请求必须携带非空 `scopeId`（服务端 `trim`） | 同上 |

两侧同一条规则，目的是一旦 HTTP 层漏判，DB 仍会在落库前拒绝——而不是写进一条半合法行。

### 5.4 响应不带明文的方向

- **写响应（`POST`）不回 `value`，也不回 `payload`**（判据 1）。写接口回显正文只会把密文 / 长文在日志与链路里多铺一遍。回的是身份五元组 + `label` + 两个时间戳。
- **读响应（两条 `GET`）带 `value` / `payload`**：读接口不给正文就没有存在意义（L17-18）。

---

## 6. 判据对照（I01 → 本文件）

| I01 判据 | 契约落点 | 代码位 |
| --- | --- | --- |
| 判据 1：写入只走 `upsertFor`；写响应不回明文 `value` | §2.1 请求 / 响应示例、§5.4 | L511-517、L409-419 |
| 判据 2：`scope/scopeId` 形状与 001 CHECK 同口径 | §2.1、§2.2、§2.3、§5.3、`FOURLIB_SCOPE_INVALID` | L327-351、L370-405 |
| 判据 3：重复写入靠 `updatedAt` 前移体现（无 version） | §2.1「语义」行 | L23-24、L516 |
| 判据 4：读只能读自身层 + `platform` 层 | §2.2、§2.3、§5.1 | L241-251 |
| 判据 5：不暴露 `id` / `version` | §2.1 响应字段表 | L409-419 |

---

## 附录 A. 与本实现的一致性登记（如实记账）

> **修订记录**
> - v1（2026-11-23 / B36-I09 冻结）：按当时实现记账，附录 A-1～A-6 登记差异。
> - **v1.1（2026-12-13 / B36-I07 + I15 回写）**：A-1、A-2 已消解，A-3 已缓解；§1 时间口径、§2.1 归属错误码与写入错误码、§2.2 读错误码、§3 错误码表按实现改写。
>   改写依据：I07 判权与错误码落 body（PR #426 `c4ea08ec`）、I15 时间字段统一 `toIso`（PR #431 `cbc78b11`）。

| # | 差异点 | 现状（代码真值） | 契约处置 |
| --- | --- | --- | --- |
| A-1 | ~~归属错误码没落到 `error.code`~~ **已消解（B36-I07）** | `handleServiceError` 现按 `error.code` 回 `orgConfigError(403, error.code, …)`：`FOURLIB_NOT_OWNED` / `FOURLIB_OWNERSHIP_UNREGISTERED` **已落 body**；`FORBIDDEN` 只剩「跨层读」一种语义（`只能读取自身的 <scope> 作用域层`） | 契约 §2.1 / §2.2 错误码表已按真值改写，不再区分「通路」与「内部码」 |
| A-2 | ~~四库无 `scope` 词表~~ **已定案（B36-I07）** | 控制器**按令牌 scope 判权**：`GET` 要 `org:read`、`POST` 要 `org:write`，缺则 `403 TOKEN_SCOPE_MISMATCH`（`details={required,have}`）；主体没透传 `scopes` 时 **fail-closed 一律拒**（不把「装配忘传」读成「权限无限」） | **复用 B35 成员面的两个原子词**，不新增 `fourlib:read` / `fourlib:write` 词表（用户 Q2 裁决）；网关层 `route-table.ts` 仍只做 `org:read` 预判，写级别由控制器补——这是刻意的分层，不是遗漏 |
| A-3 | `platform` 层写入不校验主体归属 | `assertWriteOwnership` 仍无 `platform` 分支（`ownership.ts:231-292`）；**但 B36-I07 已在控制器层用 `org:write` 闸覆盖 `scope='platform'`**（POST 一律要 `org:write`，不按层例外），故「任意已认证主体可写公共层」在生产路径上不再成立 | `ownership.ts` 的分支缺口仍在（该文件不在 I07 白名单），已登记 B37；契约 §5.2 改为「写平台层需 `org:write`」 |
| A-4 | `value` 允许空串 | `parseFourLibUpsertBody` 只校验 `typeof value === 'string'`（L314-317），空串放行 | 契约不擅自写"`value` 非空"；如需非空校验需改实现 |
| A-5 | node 薄壳的超限响应与控制器不一致 | 控制器超限回 `400 INVALID_ARGUMENT` + `details.field='body'` + 文案「body 超过上限 N 字节」；`createFourLibNodeHandler` 读 body 超限时直接回 `{error:{code:'INVALID_ARGUMENT', message:'body 读取失败或超限'}}`，**无 `details`**、文案不同（L682-687） | 两者状态码与 code 一致、仅 `details` 与文案有差；契约按控制器口径写，薄壳差异记于此 |
| A-6 | 路由 / 方法不匹配统一 404 | 无 405；`POST` 打单条路径、`PUT` / `DELETE` 打集合路径均回 `404 NOT_FOUND`（`message='路由或方法不支持'`） | 契约 v1 不定义 405，与 I21 / 成员端点同口径 |
| A-7 | 读路径实际是「先 merge 再按层过滤」 | `merge(ctx)` 是服务层唯一读入口（未暴露 `list` / `get`），列表与单条都先整体合并再挑目标层（L546-556、L597-604）。因此**跨层覆盖语义不体现在响应里**（响应只含请求层的行），但 `merge` 会先跑一次归属断言 | 契约按"单层返回"写；调用于是 O(全层) 而非 O(单层)，属实现效率问题，不改契约 |

## 附录 B. 客户端（`clients/`）影响核查

范围：仓库 `clients/` 全量（`clients/python/dsh-sdk`、`clients/python/dsh-cli`，含 tests，共 35 个文件）。

| # | 命令 | 结果 |
| --- | --- | --- |
| B-1 | `grep -rniE 'fourlib' clients/` | 0 命中 |
| B-2 | `grep -rnE '/fourlib' clients/` | 0 命中 |
| B-3 | `grep -rniE '四库' clients/` | 0 命中 |
| B-4 | `grep -rniE 'memory\|knowledge' clients/` | 命中仅 `clients/python/dsh-cli/tests/test_plugin.py` 中 `org-memory` / `@dsh/plugin-memory` 预设插件**测试夹具**（manifest 里的插件名），无任何 HTTP 调用面 |
| B-5 | `grep -rn 'resource' clients/python/ -i` | 0 命中 |

**结论：无调用面，客户端不受影响，本批不改客户端。** 三条端点是纯新增对外面，`dsh-sdk` / `dsh-cli` 既没有对应命令也没有对应 client 方法，因此不存在"契约已冻结而客户端已实现错形状"的返工风险。
