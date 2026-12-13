# B29 平台 API 契约 v1（冻结版）

> 代号 **I50**。冻结日期 2026-12-04，冻结人：顶层专家组。版本 `v1.2.0`（v1.0.0 → v1.1.0 → v1.2.0 见 §0.0）。
>
> 这份文件不是"再写一遍接口文档"，它只解决一件事：**把 B29 剩下 19 条阻塞在同一个形状上**。
> 在此之前，每个 E2/E3 issue 都能自己决定字段叫什么、错误码怎么编号、鉴权头用哪个，
> 四个人（现在是串行一个人）各写各的，合到一起就必须返工。冻结的意思是：**从这一刻起，
> 实现只能照着长，不许自己发明。**

---

## 0.0 变更记录

**v1.2.0（2026-12-13，B37-I08）**——新增**可选** claim `ttlClass` 与第四档 TTL `serviceLong`，旧令牌行为一字不变：

1. **`ttlClass` 是可选 claim，取值闭集只有 `'long'`**：载荷出现 `"ttlClass":"long"` ⇔ 该令牌走 `serviceLong` 档（2592000s）。**没有这个键的老令牌与 v1.1.0 逐字一致**（`exp−iat` 仍按 `act` 那一档），`act` 仍是 `user|service|agent`——长效档**不是**新 `act`。其它取值 / 非 `act=service` 带它 ⇒ `bad-claims`（不静默忽略）。
2. **`serviceLong` 只能由管理面签发**：`POST /v1/auth/token` 带 `ttlClass:"long"` 时，除服务凭据外**还要** `X-Admin-Token`（§2.1 第 6 行）。无/错凭据 ⇒ `403 TOKEN_LONG_TTL_FORBIDDEN`，**不降级成 1800s 静默签**。仍受 `revocation_epoch` 约束（epoch 变更即时失效），不引入第二套吊销语义。
3. **`ttlClass` 不进鉴权**：守卫只看 `scope`/`act`/`epoch`；`ttlClass` 只用于审计与"到期前 7 天告警"（告警串 `fourlib-context-token-expiring`）。

判据同 v1.1.0：新增字段一律可选 + 有服务端默认值 + 有"老客户端不发这个字段"的用例（`token.service.test.ts`「不传 ttlClass ⇒ 载荷不含该键、exp−iat 仍 1800」、`service-auth.controller.test.ts`「不带 ttlClass ⇒ 1800s 逐字不变」）。起因与取舍见 issue [#449](https://github.com/BuleFACE/dsh-platform/issues/449)。

**v1.1.0（2026-12-04，顶层裁定）**——与已合入的 **I11**（`identity/token.service.ts`）对表后只做两件事，其余条款一字未动：

1. **`typ` 改名 `act`**：payload 里的主体类型键是 `act`，`typ` 只属于 JOSE header（`{"alg":"ES256","typ":"JWT"}`）。同一个 `typ` 在头里是 token type、在载荷里是 actor type，验签实现与排障会永久歧义。I11 已按 `act` 落地并有 32 条用例，改名是纯 churn，故**契约向实现让步**。
2. **I11 扩三档 TTL 与两个新 claim**：现状只有 `agent 12h / service 5min` 两档且无 `user`，导致 I14 的"用户令牌"根本发不出来。裁定 I11 扩为 `user 3600 / service 1800 / agent 7200`（秒），并支持可选 `scope[]`、`roles[]`。**这属于对已合入代码的扩展，不走新 issue，挂 I11 名下记 `I11-扩`。**

判据：本批尚未对外发布、SDK 未建、无任何外部消费方，所以"改实现对齐契约"与"改契约对齐实现"没有兼容包袱，**取总改动量更小、歧义更少的一侧**。

---


**权威顺序**：本文件 ＞ 各 issue 正文 ＞ 代码注释。三者冲突时以本文件为准，并在对应 issue 的回执里记一条"与契约不符，已按契约实现"。

**分工边界**：本文件只管**平台对外面**（认证、组织、任务、事件、会话观测、SSE）。引擎侧原语（`session.open`/`stream`/`tool-call`）仍以 `docs/engine-api-contract.md` 为权威，本文件不重复定义，只引用。

**变更纪律**（违反即打回，不看理由）：

1. v1 生命周期内**只增不改**。新增字段必须可选、必须有服务端默认值、必须能通过"老客户端不发这个字段"的用例。
2. 改字段语义、改错误码含义、删字段、收紧校验 → 一律 `v2`，不在 v1 上做。
3. 每个 E2/E3 issue 收口时，回执必须有一行「契约核对：§x.y 已对齐 / 偏差 n 处（已列）」。
4. 实现里出现契约没写的端点或字段，视为**私开接口**，合入前必须回到本文件补条款，不允许"先合了再说"。

**冻结闸门的效果**：本文件落地即视为 I50 完成，I14–I17、I21、I23、I25、E7 全部（I47–I49）、E8 全部（I51–I59）解冻。其中 **I17 是守卫本身**，它解冻后 facade 才允许切 `AUTH_MODE`，但 B29 的发布值仍是 `shadow`（见 §6.3）。

---

## 1. 通用约定

### 1.1 路由前缀

| 面 | 前缀 | 谁在用 | 出不出网关 |
|---|---|---|---|
| 对外产能面 | `/v1/*` | CLI、Python SDK、试点组织 | 出，经门户反代 `/api/dsh` |
| 内部面 | `/internal/*` | 门户、butler、运维 | **不出**，仅集群内 |
| 管理面 | `/admin/*` | 运维看板 | 不出 |
| MCP 面 | `/mcp` | 外部 Agent 工具调用方 | 出，独立端口/路径 |
| facade 面 | `facade.basePath`（默认 `/v1`） | LibreChat custom endpoint | 出 |

对外完整地址 = `http://<portal>/api/dsh` + `/v1/...`。dsh23 现值：`http://192.168.66.10:30180/api/dsh`。

### 1.2 编码、时间、标识

- 请求/响应一律 `application/json; charset=utf-8`，REST 字段 **camelCase**。
- **唯一例外**：`OrgEvent` 信封保持 **snake_case**（`event_id`/`org_id`/`occurred_at`/`subject_ref`/`idempotency_key`）。它在 `shared/src/org-events` 已冻结，REST 侧不得改写字段名，原样收发。
- 时间一律 ISO8601 UTC、毫秒精度、`Z` 结尾（`2026-12-04T09:30:00.000Z`）。**禁止**回传 `Date.toString()` 形态（第 8 波 I36 踩过的坑，见 §7.3）。
- 标识前缀定死，服务端生成、客户端不得构造：`tsk_`（任务）、`sch_`（排程）、`prs_`（预设）、`agt_`（Agent）、`u-`（用户，来自门户）、`org-`（组织，门户分配）。
- `org_id` 只校验"非空、无空白、无点号"（它要拼进 NATS subject），不做格式假设。

### 1.3 错误信封

所有非 2xx 响应体统一：

```json
{ "error": { "code": "TASK_STATE_CONFLICT", "message": "任务已 done，不可回到 created", "details": { "from": "done", "to": "created" } } }
```

- `code` 取自 §5 总表，**大小写敏感、全大写下划线**。
- `message` 给人读，**不得含凭据、SQL、堆栈、内部路径**。
- `details` 可选，结构按 code 定义，不加未知键。
- 5xx 不得回显上游原文；上游错误统一折成 `UPSTREAM_UNAVAILABLE` / `PROTOCOL_ERROR`。

### 1.4 幂等

| 场景 | 幂等键 | 同键同体 | 同键异体 | 保留 |
|---|---|---|---|---|
| 一般写端点（POST/PUT） | 请求头 `Idempotency-Key` | 回首次结果 + `idempotent: true` | `409 IDEMPOTENCY_CONFLICT` | 24h |
| 事件注入 `POST /v1/events` | `OrgEvent.event_id`（ULID 本身） | `duplicate: true` + 首次 `seq` | 不可发生（ULID 唯一） | 永久 |
| ticker 触发 | `tick:<scheduleId>:<fireAt>`（服务端生成） | 该到期项只发一次 | — | 7 天（流保留期） |
| 任务创建 | `Idempotency-Key` | 同 §1.4 首行 | `409` | 24h |

未带幂等键的写请求按"每次都执行"处理，不报错。

### 1.5 分页

列表端点统一 `?cursor=<opaque>&limit=<1..200，默认 50>`，响应：

```json
{ "items": [], "nextCursor": "…|null", "hasMore": false }
```

`cursor` 对客户端不透明，服务端可换实现；`limit` 超界按 200 截断而不是报错（`limit` 非数字才 `400 INVALID_LIMIT`）。

### 1.6 限流与超时

- `/v1/*` 默认 60 req/min/主体，超限 `429 RATE_LIMITED` + `Retry-After`。
- 服务端单请求处理上限 30s；SSE 不受此限（按空闲超时算，见 §4）。
- CLI/SDK 侧：连接 5s、非流式 30s、流式空闲 90s。

---

## 2. 鉴权矩阵（本批最容易被写歪的一节）

### 2.1 五种凭据，不许串用

| 面 | 凭据 | 头 | 校验依据 | 失败 |
|---|---|---|---|---|
| 用户面 `/v1/*` | 平台访问令牌（JWT） | `Authorization: Bearer <accessToken>` | `platform-token-secret`，HS256 | `401 UNAUTHORIZED` / `401 EPOCH_STALE` |
| 服务面 `/v1/*` | 平台服务令牌（JWT，`typ=service`） | 同上 | 同上 + `scope` | `401` / `403 TOKEN_SCOPE_MISMATCH` |
| 内部面 `/internal/*` | 共享密钥 | `X-Internal-Token` | `archive.internalToken`，timingSafeEqual | `401 UNAUTHORIZED` |
| facade 面 | facade apiKey（现状）或平台令牌（I17 后） | `Authorization: Bearer <...>` | `facade.apiKey` 或 `AUTH_MODE` 判定 | `401` |
| MCP 面 | 服务令牌 | `Authorization: Bearer <...>` 或 `X-Dsh-Service-Token` | `DSH_MCP_SERVICE_TOKEN` | `401` |
| 管理签发口（**仅** `/v1/auth/token` 的 `ttlClass:"long"` 分支，v1.2.0） | 服务凭据**＋**管理端共享密钥 | `X-Admin-Token`（与 `clientId`/`clientSecret` 同时给） | `config.audit.adminToken`，timingSafeEqual，空配置 fail-closed | `403 TOKEN_LONG_TTL_FORBIDDEN` |

> **§2.1 第 6 行（管理签发口）两句钉死（v1.2.0）**：
>
> 1. **复用，不是新增独立凭据**：`X-Admin-Token` 复用的就是既有管理凭据 `DSH__AUDIT__ADMINTOKEN`（`config.audit.adminToken`，与 `admin/*` 同一枚），**不为长效档新开一套凭据**。⇒ 该凭据一旦泄漏，影响面**包含长效令牌签发**（能签出 30 天 `serviceLong`），轮换它同时影响管理面与长效签发；拆分独立凭据列入 `B37-debt-07`（触发＝管理凭据轮换或泄漏事件），v1.2.0 **不拆**。
> 2. **唯一点位**：`/v1/*` 上认 `X-Admin-Token` 的**仅此一处**——`/v1/auth/token` 的 `ttlClass:"long"` 分支；且该分支**必须同时通过服务凭据**。除这一处外，任何 `/v1/*` 端点都**不得**读该头；要在别处加管理凭据通道 ⇒ 先改本文件，否则视为私开接口。

**三条铁律**：

1. 用户令牌**不得**用于 `/internal/*` 与 `/mcp`；内部令牌**不得**用于 `/v1/*`。四套凭据的边界就是审计边界，混用等于审计失效。
   - v1.2.0 补充（不破铁律）：管理端凭据（`X-Admin-Token`）**只允许**出现在 `/v1/auth/token` 的 `ttlClass:"long"` 分支，且该分支**必须同时通过服务凭据**；除此之外不得用于任何 `/v1/*` 端点。内部令牌（`X-Internal-Token`）**仍然禁止**用于 `/v1/*`——长效档因此不接受内部令牌作为签发凭据。
2. 服务令牌**不得**代表人类用户写 `created_by`；服务主体写事件时 `principal.type` 必须是 `service`。
3. facade 的 `AUTH_MODE` 三个值语义（I17）：`legacy`=只认 apiKey（现状）；`shadow`=apiKey 必过，**同时**用平台令牌判一次并把结果写日志/响应头 `x-dsh-auth-result: allow|deny`，但不拦；`enforce`=只认平台令牌。**B29 发布值 = shadow。**

### 2.2 平台访问令牌 claims（v1 定稿）

```json
{
  "iss": "dsh-platform",
  "aud": "dsh",
  "sub": "u-1234",
  "act": "user",
  "org": "org-a",
  "roles": ["owner"],
  "scope": ["task:rw", "preset:rw", "event:write", "session:read"],
  "epoch": 0,
  "iat": 1796400000,
  "exp": 1796403600,
  "jti": "01J9Z6Q0R7X2M4T8V1B3N5C9KD"
}
```

- `act ∈ {user, service, agent}`（v1.1 定：**键名是 `act`，不是 `typ`**，见 §0.0）；`agent` 令牌仅在 I16 注册 + I47 两组织演示时使用。`act` 与 JOSE header 的 `typ:"JWT"` 是两件事，实现不得混用。
- `epoch` 必须与 `revocation_epoch`（I12）比对，**严格相等**才放行；`0` = 无行（I12 定死口径）。令牌里的 epoch 小于表值 → `EPOCH_STALE`。
- TTL：用户 1h（3600s），服务 30min（1800s），agent 2h（7200s），**`serviceLong` 30 天（2592000s）**。刷新走重新 exchange，**不做 refresh token**（B29 不引入第二套生命周期）。**I11 现状是 `agent 12h / service 5min` 且无 user 档，由 `I11-扩` 改成这三档**；改完前 I14/I15 不开工。
  - **`serviceLong`（v1.2.0，B37-I08）**：`act='service'` + 可选 claim `ttlClass:"long"`，TTL **2592000**。只在 `POST /v1/auth/token` 且请求体带 `ttlClass:"long"`、**同时带对 `X-Admin-Token`** 时签发（§2.1 第 6 行）；服务凭据仍必须有效，且**先校验服务凭据（失败即 401）、再判管理凭据闸（失败 403）**——顺序不得颠倒，否则无凭据者可凭 401/403 之差试探共享管理密钥。用途：引擎内插件（I03b）回连 `GET /v1/fourlib/context` 的运维凭据，避免 1800s 到期后「401 累积 + 插件静默降级注入空」。**仍受 `epoch` 严格相等约束**，不新开吊销语义。到期前 7 天告警的告警串为 `fourlib-context-token-expiring`：**7 天告警口径已定义，实现未落地，见 B37-debt-09（由 I07 承接）**——当前无 cron/巡检消费该告警串，实际护栏只有 epoch 吊销 + 401 审计。
- `scope` 是**权限的唯一来源**，`roles` 只用于展示与成员判定，不参与鉴权（防"role 一改权限全变"的隐式放大）。
- `scope`/`roles` 都是**可选 claim**：不带 `scope` 的令牌只能过"只校验组织归属"的端点；标了 `scope` 要求的端点，令牌无 `scope` 一律 `403 FORBIDDEN_POLICY`。**不按 `act` 自动推导默认 scope**——策略藏在令牌服务里等于没有策略。
- **可选 claim `ttlClass`（v1.2.0）**：闭集只有 `"long"`，且只允许出现在 `act="service"` 的令牌上；带它 ⇔ 该令牌为 `serviceLong` 档。**不进鉴权**（守卫只看 `scope`/`act`/`epoch`），仅供审计与到期告警。没有该键的令牌行为与 v1.1.0 逐字一致。

### 2.3 门户凭据怎么换成平台令牌（I14 的前置，原文档没写清，这里定死）

CLI/SDK 不直接拿平台令牌，先登录门户（LibreChat，cookie 会话），再用门户 accessToken 换平台令牌：

```
POST /v1/auth/exchange
Authorization: Bearer <portal accessToken>      ← LibreChat 签的 JWT（HS256，JWT_SECRET）
（无 body）
```

平台侧校验：签名（`portal-jwt-secret`，与门户 `JWT_SECRET` 逐字一致）→ `exp` → `iat` 不超过 `maxTokenAgeSeconds`（默认 300）→ `sub` 非空。

**这一条依赖两个尚未落地的配置值**（台账 §7.2 已挂）：`portal-jwt-secret` 键名与 `maxTokenAgeSeconds` 正式值，由 I13 收尾时与门户侧核对后写入 `platform-core-secret`。**在它们落地前，I14 只能联调不能验收**。

### 2.4 members 与门户角色的映射（原挂起项，现裁定）

平台侧 `members[].role` 只有 `owner` / `member` 两值。映射规则：

| 门户侧 | 平台侧 |
|---|---|
| `admin` | `owner` |
| `user` / `viewer` / 其它 | `member` |

多组织场景下以 `org_config.members` 为准，门户角色只用于**首次建 org 时初始化**，之后以平台库为真源。I14 开工前不再讨论此条。

### 2.5 mainTokenId 来源（原挂起项，现裁定，I44 前置）

**butler 服务主体在启动期用 `MainTokenService` 自签一枚主令牌**（`typ=service`，`sub=svc:butler`，TTL 24h，到 80% 自动轮换），进程内持有，**不**把 `MainTokenLookup` 改查 I17 facade 服务令牌。

理由三条：① I17 是**守卫**不是**令牌源**，让它签发会把依赖方向掉过来；② B29 发布值 `shadow` 下 facade 不拦，反查只会制造一次启动期死锁；③ 自签不引入新表、新密钥，`MainTokenService` 已经是现成的。

---

## 3. 端点规格

标记说明：`[已实现]` = 现状即权威，本契约只登记不改；`[本批]` = 按本节实现，逐字段对齐。

### 3.1 A 组 · 认证与主体

#### A1 `POST /v1/auth/exchange` [本批 · I14]

请求：见 §2.3。响应：

```json
{
  "accessToken": "eyJ…",
  "tokenType": "Bearer",
  "expiresIn": 3600,
  "orgId": "org-a",
  "roles": ["owner"],
  "scope": ["task:rw", "preset:rw", "event:write", "session:read"]
}
```

错误：`401 UNAUTHORIZED`（门户令牌无效/过期/签名不符）、`403 ORG_MISMATCH`（该 uid 不在任何 `org_config.members` 里）、`409 ORG_AMBIGUOUS`（一个 uid 命中多个 org 且请求未带 `?org=`）。多组织时必须显式带 `?org=<orgId>`，否则 409——**不猜**。

#### A2 `POST /v1/auth/token` [本批 · I15]

服务凭据换令牌（client credentials）：

```json
{ "clientId": "svc-portal", "clientSecret": "…", "scope": ["event:write"] }
```

响应同 A1 形态，`roles` 为 `[]`。错误：`401 UNAUTHORIZED`（凭据错）、`403 TOKEN_SCOPE_MISMATCH`（请求的 scope 超出该 client 的白名单——**收敛不放大**，不静默裁剪）。`clientSecret` 只比对 PBKDF2 哈希，明文不落库、不进日志。

**v1.2.0（B37-I08）可选请求字段 `ttlClass`**：

```json
{ "clientId": "svc-fourlib", "clientSecret": "…", "ttlClass": "long", "scope": ["org:read"] }
→ 200 { "accessToken": "…", "tokenType": "Bearer", "expiresIn": 2592000, "orgId": "org-a", "roles": [], "scope": ["org:read"] }
```

- 缺省（不发该字段）⇒ 与 v1.1.0 **逐字一致**：`expiresIn` 1800、载荷无 `ttlClass` 键。
- `"long"` ⇒ 档位 `serviceLong`，`expiresIn` **2592000**，载荷 `act` 仍是 `"service"` 且多一个 `"ttlClass":"long"`。
- **必须同时带 `X-Admin-Token`**（§2.1 第 6 行）。无/错凭据 ⇒ `403 TOKEN_LONG_TTL_FORBIDDEN`，**绝不回落到 1800s 照签**。
- 其它取值（`"short"`/空串/非字符串）⇒ `400 INVALID_ARGUMENT`（`details.field = "ttlClass"`），**不静默忽略**。
- 服务凭据与 scope 白名单校验**照旧**在长效分支上生效（长效不是绕过二者的后门）。

#### A3 `POST /v1/agents`、`GET /v1/agents` [本批 · I16]

```json
POST /v1/agents  { "name": "晨会管家", "orgId": "org-a", "description": "" }
→ 201 { "agentId": "agt_01J…", "name": "晨会管家", "orgId": "org-a", "status": "active", "createdAt": "…" }
```

`GET /v1/agents?orgId=&status=` 走 §1.5 分页。错误：`400 INVALID_ARGUMENT`（name 空/超 64 字）、`403 ORG_MISMATCH`。agent 令牌的 `sub` 即 `agentId`，`typ=agent`。

### 3.2 B 组 · 组织与任务

#### B1 `GET|PUT /v1/orgs/:orgId/config` [本批 · I21]

GET 响应：

```json
{
  "orgId": "org-a", "name": "战略部", "parentOrgId": null,
  "responsibilities": "…",
  "members": [{ "uid": "u-1234", "role": "owner" }],
  "subscriptions": ["business.project-risk", "org.morning"],
  "schedules": ["sch_01J…"],
  "updatedAt": "2026-12-04T09:30:00.000Z"
}
```

PUT 为**全量替换**（非 patch），必须带 `If-Match: <updatedAt>`；版本不符 `409 CONFLICT`（`details.current`），缺头 `428 PRECONDITION_REQUIRED`。`members[]` **只回 `{uid, role}`、不带 `displayName`**（人名在门户，库里拼会过期——I39 已定）。跨 org 访问一律 `403 ORG_MISMATCH`，不返回 404（不泄露 org 是否存在）。

#### B2 预设三件套 [本批 · I23]

```
POST /v1/presets            { "name": "…", "orgId": "org-a", "manifest": { … } }
 → 201 { "presetId": "prs_…", "name": "…", "version": 1, "status": "draft", "digest": "sha256:…", "createdAt": "…" }

POST /v1/presets/:presetId/publish   （无 body，可选 Idempotency-Key）
 → 200 { "presetId": "prs_…", "version": 1, "status": "published", "digest": "sha256:…", "publishedAt": "…" }

GET  /v1/presets?orgId=&status=      → §1.5 分页
GET  /v1/presets/:presetId           → 单条（含 manifest 原文）
```

`digest` 由服务端对 `manifest` 规范化后算 SHA-256，**客户端不得自己算**。`publish` 后 `pluginId` 带版本，旧绑定自然失效（I41 已定）；重复 publish 同一 draft → `409 PRESET_STATE_CONFLICT`。

#### B3 任务四端点 [本批 · I25]

```
POST /v1/tasks
{ "title": "…", "goal": "", "acceptance": "", "assigneeType": "agent|human",
  "assigneeId": "agt_…|u-…", "dueAt": "2026-12-05T01:00:00.000Z|null" }
→ 201 { "taskId": "tsk_…", "orgId": "…", "status": "created", "createdBy": "u-…", "createdAt": "…", …同请求字段 }

GET  /v1/tasks?status=created|in_progress|done&assigneeId=&dueBefore=   → §1.5 分页
GET  /v1/tasks/:taskId
POST /v1/tasks/:taskId/status   { "to": "in_progress|done", "note": "" }
 → 200 { "taskId": "…", "from": "created", "to": "in_progress", "updatedAt": "…" }
```

状态机只顺向 `created → in_progress → done`，跳级或回退 `409 TASK_STATE_CONFLICT`（`details.from/to`）。`done` 是终态，`done → in_progress` 也拒。`dueAt=null` 合法（表示无截止）。

#### B4 `POST /v1/events` [本批 · I32]

body 就是 `OrgEvent` 原文（snake_case），**不加壳、不改名**：

```json
{ "event_id": "01J…", "type": "business.project-risk", "org_id": "org-a",
  "domain": "business", "subject_ref": "task:tsk_…",
  "occurred_at": "2026-12-04T09:30:00.000Z", "idempotency_key": "…",
  "principal": { "type": "user", "id": "u-1234" } }
```

响应：`200 { "eventId": "01J…", "seq": 42, "duplicate": false }`。

鉴权：`scope` 含 `event:write`；仅 `owner` 或服务主体可注入（演示期用管理员 assertion）。校验失败沿用 shared 的 `OrgEventValidationError` 词表，映射见 §5（`BAD_ULID` / `UNKNOWN_DOMAIN` / `DOMAIN_TYPE_MISMATCH` / `EMPTY_FIELD`）。

#### B5 `POST /v1/ticker/fire` [本批 · I37]

```json
{ "orgId": "org-a", "scheduleId": "sch_…|null", "at": "2026-12-04T09:30:00.000Z|null" }
→ 200 { "fired": 2, "events": [{ "eventId": "01J…", "scheduleId": "sch_…", "fireAt": "…" }] }
```

`at` 缺省 = 服务端 now。**手动触发与 15s 定时循环走同一条扫描逻辑**，幂等键仍是 `tick:<scheduleId>:<fireAt>`——重复点两次 fire 不会重复发事件。演示不靠改系统时间。

### 3.3 C 组 · 执行与观测

#### C1 内部会话三端点 [已实现 · 权威]

```
POST   /internal/sessions               body = SessionOpenRequest → SessionHandle
DELETE /internal/sessions/:id?reason=   204（幂等）
POST   /internal/sessions/:id/turns     body = TurnRequest → application/x-ndjson，每行一个 EngineEvent
```

字段以 `shared/src/engine/types.ts` 为准。**本契约不重新定义**，但钉三条：① 三端点只认 `X-Internal-Token`；② `turns` 是 NDJSON 不是 SSE；③ 出错时流内写 `{"type":"error","code","message","retryable":false}` 后正常 `end()`，不中途断连。

#### C2 会话绑定 [已实现 · 权威]

```
POST /v1/sessions/:sid/bind   { "principal": "u-1234", "entries": [ … ] }
 → 200 { "sessionId", "principal", "patchGeneration", "boundAt", "plugins": [] }
GET  /v1/sessions/:sid/bind   → 同上（不含明文/hash/salt）
```

错误：`400 INVALID_*` / `403 FORBIDDEN_POLICY|TOKEN_INVALID|TOKEN_SCOPE_MISMATCH|FORBIDDEN_TOOL` / `404 SESSION_NOT_FOUND` / `409 SESSION_BUSY`（在途 turn，绑定下一轮生效）。鉴权用 `X-Internal-Token`，**不复用 facade.apiKey**。

#### C3 facade 两入口 [已实现 + I17 扩展]

```
GET  {facade.basePath}/models              → OpenAI model list 形态
POST {facade.basePath}/chat/completions    → text/event-stream（OpenAI chunk）
```

I17 只加"判定"，不改线格式：`shadow` 下 apiKey 仍必过，另判一次平台令牌并写日志/`x-dsh-auth-result`。**任何情况下不得改动 `openSession` 的 body**（I08 已用用例钉死：open body 不含 `principalType`/`principalId`/`executorId`/`principal` 任一键）。

#### C4 MCP 面 `POST /mcp` [已实现 · I40]

streamable-http，`initialize` → `tools/list`（5 个：`task.create`/`task.get`/`task.update_status`/`schedule.create`/`org.members`）→ `tools/call`。鉴权 `DSH_MCP_SERVICE_TOKEN`，未配置即 401（fail-closed）。`org_id`/`created_by` 由请求头派生，**不采信工具入参**。错误用 JSON-RPC 码：参数缺失 `-32602`，未授权 `-32001`。

#### C5 会话观测与 trace [已实现 C7 + 本批 I48/I49]

```
GET /v1/sessions/:sid/agui/snapshot
GET /v1/sessions/:sid/agui/events?afterCursor=|afterSequence=&limit=
GET /v1/sessions/:sid/agui/stream?afterCursor=|afterSequence=      （SSE）
GET /v1/sessions/:sid/trace                                        （I49 新增）
```

`agui` 三端点现状只认 `X-Internal-Token`；**I48 追加**平台令牌（`scope=session:read`）+ `C7Authorizer` 绑定 org 匹配（I47）。两种凭据并存，内部令牌优先，**不废弃内部通道**（看板走内部）。

`trace` 响应：

```json
{
  "sessionId": "s-…",
  "orgId": "org-a",
  "timeline": [
    { "at": "…", "kind": "trigger", "source": "event|schedule|user", "ref": "01J…" },
    { "at": "…", "kind": "thinking", "text": "…" },
    { "at": "…", "kind": "tool", "name": "task.create", "ok": true, "ms": 128 },
    { "at": "…", "kind": "answer", "text": "…" }
  ],
  "timing": { "enqueuedAt": "…", "startedAt": "…", "endedAt": "…", "queueMs": 1200, "runMs": 8400 }
}
```

`timeline` 按 `at` 升序，单页最多 500 条；超出由 `?cursor=` 续。**不返回模型原文之外的内部字段**（不泄漏 prompt 模板）。

---

## 4. SSE 规范

### 4.1 两套流，不许混

| 流 | 端点 | 帧形态 | 结束 | 重连 |
|---|---|---|---|---|
| OpenAI 兼容 | facade `chat/completions` | `data: {chunk}\n\n` | `data: [DONE]` | 不支持续传，重发即新 turn |
| AG-UI | `/v1/sessions/:sid/agui/stream` | `id: <cursor>\ndata: {agui事件}\n\n` | 服务端 `end()` | 支持 `Last-Event-ID` |

**AG-UI 不带 `event:` 行**——事件类型在 JSON 里，前端按 `type` 分派（现状实现即如此，`serializeSseFrame` 只写 `id:` 与 `data:`）。新增 `event:` 行属于破坏性变更。

### 4.2 心跳与超时

- 两条流都要求 **15s 空闲发一行注释心跳 `: keep-alive\n\n`**（浏览器/反代 60s 断连的兜底）。
- 服务端空闲超时 15min 主动 `end()`；客户端 90s 无任何字节判死并重连（AG-UI 带 `Last-Event-ID`）。
- 反代必须关缓冲：响应头 `cache-control: no-cache, no-transform`、`connection: keep-alive`、`x-accel-buffering: no`（facade 已设，AG-UI 路径 I48 时补齐）。

### 4.3 断连语义

客户端断开**只退订、不取消**领域动作：不调 bridge cancel、不写领域状态（C7 现状）。facade 的断连语义相反——**要中止引擎流**（I-12 已实现），因为那是用户主动停。

---

## 5. 错误码总表

| code | HTTP | 语义 / 触发 |
|---|---|---|
| `UNAUTHORIZED` | 401 | 缺凭据、格式错、值错（不区分，防枚举） |
| `EPOCH_STALE` | 401 | 令牌 epoch < 表值（已吊销） |
| `TOKEN_INVALID` | 403 | 绑定片段里的令牌无效 |
| `TOKEN_SCOPE_MISMATCH` | 403 | 片段令牌 scope 不覆盖目标工具 / 请求 scope 超白名单 |
| `FORBIDDEN` | 403 | 通用拒绝 |
| `FORBIDDEN_POLICY` | 403 | 片段策略不允许 |
| `FORBIDDEN_TOOL` | 403 | 越权工具 |
| `ORG_MISMATCH` | 403 | 跨 org 访问 |
| `ORG_AMBIGUOUS` | 409 | 一个 uid 命中多 org 且未指定 |
| `ORG_NOT_FOUND` | 404 | org 不存在（仅管理员面用；用户面折 403） |
| `INVALID_ARGUMENT` | 400 | 字段缺失/越界/类型错 |
| `INVALID_LIMIT` | 400 | `limit` 非正整数 |
| `INVALID_EVENT` | 400 | 事件体不合法（`details.reason` 取 shared 词表） |
| `BAD_ULID` | 400 | `event_id` 非 ULID |
| `UNKNOWN_DOMAIN` | 400 | `domain` 不在 `business|org|task` |
| `DOMAIN_TYPE_MISMATCH` | 400 | `type` 前缀与 `domain` 不符 |
| `EMPTY_FIELD` | 400 | 必填字段为空串 |
| `NOT_FOUND` | 404 | 通用 |
| `SESSION_NOT_FOUND` | 404 | 会话未登记 |
| `TASK_NOT_FOUND` | 404 | 任务不存在 |
| `PRESET_NOT_FOUND` | 404 | 预设不存在 |
| `CONFLICT` | 409 | 乐观锁失败（`details.current`） |
| `TASK_STATE_CONFLICT` | 409 | 非法状态迁移（`details.from/to`） |
| `PRESET_STATE_CONFLICT` | 409 | 重复 publish / 非法状态 |
| `SESSION_BUSY` | 409 | 存在在途 turn |
| `IDEMPOTENCY_CONFLICT` | 409 | 同键异体 |
| `PRECONDITION_REQUIRED` | 428 | PUT 缺 `If-Match` |
| `RATE_LIMITED` | 429 | 超限，带 `Retry-After` |
| `PROTOCOL_ERROR` | 502 | 上游/桥协议不符（含 open body 带禁用键） |
| `UPSTREAM_UNAVAILABLE` | 503 | 引擎/库/NATS 不可用 |
| `INTERNAL` | 500 | 兜底，**不回显细节** |
| `NOT_IMPLEMENTED` | 501 | 端点占位（演示期未开的能力统一用它，别造空 200） |

JSON-RPC（`/mcp`）独有：`-32700` 解析错、`-32602` 参数非法、`-32601` 方法不存在、`-32001` 未授权。

---

## 6. 与既有机制的咬合点

### 6.1 三个 durable 命名

`processed_event.consumer` 与 NATS durable 名**统一 `org-<name>` 全名**（`org-wake`、`org-ticker`），让 `nats consumer ls` 与库表直接对得上。已定口径，I43/I46 按此。

### 6.2 I41 片段的生命周期

片段 TTL 5min = 「合成 → bind → spawn」窗口，**合成结果不可缓存**（nonce 一次性）。`pluginId` 带预设版本，publish 后旧绑定自然失效，I44 每轮重新合成即可。

### 6.3 B29 发布值

| 开关 | B29 取值 | 说明 |
|---|---|---|
| `AUTH_MODE` | `shadow` | 只判不拦 |
| `BUTLER_ENABLED` | `true`（dsh23） | I46 装配后开 |
| `C7` 对外鉴权 | 内部令牌 + 平台令牌并存 | I48 |
| 多组织 | 2 个试点 | I47 |

---

## 7. 实现纪律（踩过的坑，写进契约防复发）

### 7.1 时间字段

**任何进字符串键的时间都必须显式归一成 ISO**（`toIso()`），因为 `pg` 的 `timestamptz` 运行时是 `Date`，直接拼会得到随进程时区变化的值（I36 真机案例）。REST 层出入一律 ISO8601，禁 `Date.toString()`。

### 7.2 事件去重

`processed_event` 是消费侧去重唯一依据；`wake_log` **不加唯一约束**（重试就是要多行）。谁想靠 DB 唯一键防重复唤醒，先回来改这一节。

### 7.3 幂等键形状

`tick:<scheduleId>:<fireAt>` 中 `fireAt` 必须是**排程自带的 ISO 值**，不是"扫描时刻"。否则同一到期项每扫一次就一个新键，去重全废。

### 7.4 不许私开的小路

- 不许为演示临时加"跳过鉴权"的 query/头（要演示就带真令牌）。
- 不许在 `/mcp` 里用用户主令牌替代服务令牌。
- 不许把 `members` 的 `displayName` 加回来。
- 不许改 `openSession` body 形状。

---

## 8. 解冻清单

本文件合入 `batch/29` 后，以下 issue 可按 §3 对应小节开工，白名单与依赖不变：

| 组 | issue | 依据章节 |
|---|---|---|
| E2 认证 | I14、I15、I16、I18 | §2.2–§2.4、§3.1 |
| E2 守卫 | I17 | §2.1 三值语义、§3.3-C3 |
| E3 组织 | I21、I23、I25 | §3.2-B1/B2/B3 |
| E3 事件/定时 | I32、I37 | §3.2-B4/B5 |
| E7 | I47、I48、I49 | §3.3-C5、§2.2 |
| E8 | I51–I59 | §1.4/§1.5/§4、§3 全 |

**未解冻的只有 I44**（需 I17 落地后再装配，非契约问题）与 I60（部署面，与契约无关）。

---

## 9. 冻结签署

- 冻结人：顶层专家组（首席架构师）
- 日期：2026-12-04
- 覆盖 issue：19 条（E2 4 + E3 5 + E7 3 + E8 9 − 重叠 2）
- 下次评审点：任一 E2/E3 issue 收口时若报"契约不可实现"，回到本文件出 `v1.1`（只增），不开例外口子。
- `v1.1.0` 已发生（2026-12-04）：`typ → act`、I11 扩三档 TTL 与 `scope`/`roles`，见 §0.0。下次评审点顺延为"`I11-扩` 合入后对表"。
- `v1.2.0` 已发生（2026-12-13，B37-I08）：新增**可选** claim `ttlClass`（闭集 `"long"`）、第四档 TTL `serviceLong 2592000`、§2.1 第 6 行「管理签发口」，见 §0.0。老令牌行为不变，无 v2 迁移。
