# MCPHub 服务端强制能力与上下文透传 研究记录（B 卷）

- 研究日期：2026-11-28
- 研究对象：MCPHub（开源 MCP 网关 / 控制平面），仓库 `samanhappy/mcphub`，主分支 `main`（`package.json` 内 version 标记为 `dev`；npm 包 `@samanhappy/mcphub`，题述版本 1.2.5，Apache-2.0）
- 取证范围：仅互联网公开文档站与公开源码；未连内网、未改动本地既有业务文件。源码原文均从 `https://raw.githubusercontent.com/samanhappy/mcphub/main/<path>` 读取，行号对应该 raw 版本。
- 我方判定尺度（背景，不作为 MCPHub 能力结论）：引擎 Pod 内 Agent 按 user + assistant + project 三维度取数；已知缺陷是"请求体里带别人的 assistantId / projectId 即可跨作用域读"。真正需要的是：服务端凭据本身承载作用域，越界参数被服务端拒绝或覆盖。

---

## 0. 一句话判定

**原生不够：MCPHub 的服务端授权只到「服务器 / 分组 / 工具名」粒度（工具级白名单），没有任何按工具内资源/参数（user_id、assistant_id、project_id 等）做服务端过滤、校验、注入或覆盖的能力。** 对我方场景（服务器名 `brain`、四件套工具名固定、所有作用域共用同一批工具名），其授权层等于零约束力；作用域强制必须放在 MCPHub 之前的薄代理或上游 MCP server 自身的 token 校验里。

---

## 1. 核心问题 Q2：服务端策略能否强制「同一凭据只能命中本作用域资源」

### 1.1 认证主体：网关侧确实先做身份解析，但身份只映射到本地用户对象

认证中间件依次尝试：forward-auth（JWKS 校验的外部 JWT）→ system bearer key → Better Auth 会话 → 本地 JWT；解析结果落到 `req.user = { username, isAdmin, userGroups }`。

- 源码：`src/middlewares/auth.ts`
  - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/middlewares/auth.ts
  - blob: https://github.com/samanhappy/mcphub/blob/main/src/middlewares/auth.ts
  - L125-144：forward-auth 先跑，`authenticated` 才落 `req.user`，`rejected` 直接 401，不回退其他方式；
  - L155-163：bearer key 命中后落 `req.user = { username: owner || 'system', isAdmin: true, ... }`；
  - L197-209：JWT 经 `resolveJwtUser` 解析后落 `req.user`。

> [证据] https://github.com/samanhappy/mcphub/blob/main/src/middlewares/auth.ts#L125-L163 原文：`// Forward auth runs first: a JWT from the configured issuer either authenticates here or is rejected, and never falls back to other methods.`；`if (matchingBearerKey) { (req as any).user = { username: matchingBearerKey.owner || 'system', isAdmin: true, credentialEligible: false }; ... }`

注意：身份解析是网关侧完成的，这一点没有争议；但解析出的身份只携带 `username / isAdmin / userGroups`，**不携带任何资源作用域声明（无 assistant、project、tenant 之类字段）**。

### 1.2 服务器 / 分组可见性：网关侧过滤，但维度是「服务器归属与共享名单」

`AuthorizationService` 的可执行动作只有四类：`server.discover`、`server.invoke`、`server.config.read`、`server.manage`；discover/invoke 委托给 `DataService.filterData`。

- 源码：`src/services/authorizationService.ts`
  - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/authorizationService.ts
  - L10-14：`export type ServerAuthorizationAction = 'server.discover' | 'server.invoke' | 'server.config.read' | 'server.manage';`
  - L58-60：`case 'server.discover': case 'server.invoke': return new DataService().filterData([server], user as IUser).length > 0;`

`filterData` 的判定字段只有：`owner`、`visibility`（private/group/public）、`sharedWithUsers`、`sharedWithUserGroups`。

- 源码：`src/services/dataService.ts`
  - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/dataService.ts
  - L6-31：
    ```ts
    filterData(data: any[], user?: IUser): any[] {
      const currentUser = user || UserContextService.getInstance().getCurrentUser();
      if (!currentUser || currentUser.isAdmin) { return data; }
      return data.filter((item) => {
        if (item.owner === currentUser?.username) return true;
        if (item.visibility === 'public') return true;
        if (item.visibility === 'group' &&
          ((Array.isArray(item.sharedWithUsers) && item.sharedWithUsers.includes(currentUser.username)) ||
           (Array.isArray(item.sharedWithUserGroups) && item.sharedWithUserGroups.some((group) =>
             currentUser.userGroups?.includes(group))))) { return true; }
        return false;
      });
    }
    ```

> [证据] 文档 https://docs.mcphub.app/features/authentication 原文：「The same filter is applied to dashboard listings, direct tool and prompt calls, group routes, and `$smart` routing.」；「'group': the owner, usernames listed in `sharedWithUsers`, and members of groups listed in `sharedWithUserGroups` can see and call it.」

**判定**：这是服务端过滤，不是客户端传参；但过滤对象是"哪台上游 server 对该用户可见/可调用"，不是同一台 server 内的哪条资源。

### 1.3 Bearer key 作用域：粒度仍是 group / server 名单

Key 实体字段：`accessType`（`all | groups | servers | custom | exclude`）、`allowedGroups`、`allowedServers`、`excludedGroups`、`excludedServers`；没有任何参数/资源类选择器字段。

- 源码：`src/db/entities/BearerKey.ts`
  - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/db/entities/BearerKey.ts
  - L34-53：`accessType: 'all' | 'groups' | 'servers' | 'custom' | 'exclude'`；`allowedGroups?: string[]`；`allowedServers?: string[]`；`excludedGroups?: string[]`；`excludedServers?: string[]`

MCP 路由上的强制判定在 `sseService.ts` 的 `isBearerKeyAllowedForRequest`：先把路径参数解析成 group 或 server，再按 allowed/excluded 名单放行或拒绝。

- 源码：`src/services/sseService.ts`
  - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/sseService.ts
  - L291-306：`const isBearerKeyAllowedForRequest = async (req, key, resolvedGroup?) => { ... if (key.accessType === 'all') return true; ... }`
  - L341-347：groups 作用域 → `allowedGroups.includes(matchedGroup.id/name)`
  - L349-369：servers 作用域 → 组内每台 server 都必须在 `allowedServers` 内（full containment）
  - L417-421：server 作用域 → `allowedServers.includes(matchedServer.name)`

> [证据] 文档 https://docs.mcphub.app/features/authentication 原文：「accessType … Scoped values are `groups`, `servers`, `custom`, and `exclude` (all resources except `excludedGroups` / `excludedServers`).」「The key scope always intersects with the owner's current group/server visibility and group capability selections; it never grants additional permissions.」

### 1.4 工具级策略 toolPolicies：选择器只到 tool 名，无参数/资源选择器

策略规则类型定义：

- 源码：`src/types/toolPolicy.ts`
  - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/types/toolPolicy.ts
  - L1-9：
    ```ts
    export interface ToolPolicyRule {
      id: string;
      effect: 'allow' | 'deny';
      username?: string;
      keyId?: string;
      groupId?: string;
      serverId?: string;
      tool?: string;
    }
    ```

求值器 `evaluateToolPolicy` 的匹配维度就是上述选择器；`tool` 选择器按工具名全等匹配。

- 源码：`src/utils/toolPolicy.ts`
  - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/utils/toolPolicy.ts
  - L43-70：`const matches = (rule) => (!rule.groupId || rule.groupId === target.groupId) && (!rule.serverId || rule.serverId === target.serverId) && (!rule.tool || ... rule.tool === target.tool);`

策略在工具列表上的落地是按工具名过滤：

- 源码：`src/services/toolPolicyService.ts`
  - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/toolPolicyService.ts
  - L41-48：`filterTools: (name, tools) => tools.filter((tool) => authorize(name, <bare tool name>).decision === 'allow')`

> [证据] 文档 https://docs.mcphub.app/configuration/mcp-settings 原文（Tool authorization policies 段）：「Operators can configure `systemConfig.toolPolicies` … Blank selectors match any value.」文档未提供任何按工具入参、资源 URI 或数据行做匹配的策略字段。

### 1.5 网关在 `tools/call` 参数层面能干预到哪一步

逐条核查请求路径上对 arguments 的处理：

**(a) hiddenParams：从客户端入参中删除指定键（白名单式剥离），不是服务端注入/覆盖。**

- 源码：`src/utils/toolConfig.ts`
  - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/utils/toolConfig.ts
  - `removeHiddenArguments` 原文：「Call arguments without the hidden parameters, so a model that guesses one cannot reach it; the upstream default applies instead.」实现：从 args 对象 `delete visible[name]`，删除后交由上游默认值生效；**没有写回任何服务端计算的值**。
- 调用点：`src/services/mcpService.ts` L2054-2068、L2118-2122
  - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/mcpService.ts
  - L2119-2122：`toolParams = { ...toolParams, arguments: withoutHiddenArguments(serverInfo, toolParams.name, toolParams.arguments) };`

**(b) toolCallGuard：可选的 RCE / SSRF 正则扫描，按危险特征阻断，与作用域无关。**

- 源码：`src/middlewares/toolCallGuard.ts`
  - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/middlewares/toolCallGuard.ts
  - L1-30 头注：「Opt-in pre-call guard for `tools/call` requests. … inspected for a small set of high-confidence dangerous payloads — shell command injection/RCE and cloud instance-metadata (SSRF / credential-hijack) targets」；`TOOL_CALL_GUARD_ENABLED=true` 才开启，默认关闭。
  - L491-530：递归扫描字符串值是否命中命令注入/IMDS 等规则；不命中即放行，**不做身份-参数一致性校验，也不改写参数**。

**(c) 其余 `tools/call`：arguments 原样透传给上游 SDK `callTool`。**

- 源码：`src/services/mcpService.ts`
  - L2151-2156：`const result = await currentClient.callTool(toolParams, toolDefinition ? { ...callOptions, ... } : callOptions);`
  - 聚合路由路径 L4637-4647：仅在需要补全 `server-tool` 前缀时改写 `params.name` / 包装参数里的 `toolName`，**业务 arguments 其余字段保持 `...request.params.arguments` 展开**（L4641-4642）。

**(d) 在已审的核心源码集合（auth / authorization / dataService / sseService / toolPolicy / mcpService / mcpTools / credentialBinding / requestContext 等）中，未发现任何按凭据推导 user/assistant/project 并写入、覆盖或校验 arguments 的代码。** 已审源码里 `_meta` 仅用于会话状态 ID（`X-MCPHub-State-Id` / `openai/session`），未发现 `assistantId`、`projectId`、`user_id` 之类作用域字段注入逻辑。

> [证据] https://github.com/samanhappy/mcphub/blob/main/src/services/mcpService.ts#L2118-L2122 与 L2151-L2156；`src/utils/toolConfig.ts` `removeHiddenArguments` 注释「the upstream default applies instead」。

### 1.6 【关键判定专节】工具级授权 vs 资源级强制 —— 边界在哪里

| 层次 | MCPHub 是否具备服务端强制 | 作用对象 | 证据 |
| --- | --- | --- | --- |
| 认证（你是谁） | 具备：JWT / bearer key / forward-auth JWKS / Better Auth | 凭据 → 本地 `{username, isAdmin, userGroups}` | `auth.ts` L110-213 |
| 服务器可见性（能连哪台上游） | 具备：owner / visibility / 共享名单，网关侧过滤 | server 实体 | `dataService.ts` L6-31；`authorizationService.ts` L58-60 |
| 分组可见性 / key 组服务名单 | 具备：allowed/excluded group、server 名单 | group、server 实体 | `sseService.ts` L291-436；`BearerKey.ts` L34-53 |
| 工具名白/黑名单 | 具备：toolPolicy 按 username/keyId/groupId/serverId/tool 匹配 | tool 名称字符串 | `toolPolicy.ts` L43-70；`toolPolicyService.ts` L41-48 |
| 工具内资源级过滤（同一工具下按 owner/assistant/project 限定可见数据） | **不具备** | —— | 策略类型无参数选择器；`filterData` 只过滤 server/group 实体；全仓无资源/参数维度 ACL |
| 工具参数级校验 / 注入 / 覆盖（按凭据写入或拒绝 user_id、assistant_id、project_id） | **不具备** | —— | 仅 hiddenParams 删除键值；arguments 原样转发；无服务端作用域 claims → 参数映射 |
| 危险载荷阻断（RCE/SSRF 特征） | 可选具备，opt-in，与业务作用域无关 | 参数字符串特征 | `toolCallGuard.ts` L48-49、L491-530 |

**结论（明确写成一节，避免误用）**：MCPHub 的访问控制落在"**这把 key / 这个用户能不能看到并调用这台 server、这个组、这个工具名**"。一旦工具名可达，该工具调用的 `arguments` 内容（包含其中的 assistantId、projectId、userId 等资源定位参数）网关不解读、不绑定、不校验、不覆盖；上游返回什么数据，网关只按结果压缩等通用处理后回传。因此"请求体里带别人的 assistantId / projectId 就能跨作用域读"这一类缺陷，**MCPHub 原生策略堵不住**。对我方而言：`brain` 一台 server、`memory_search` 等固定工具名对所有作用域都相同，server 可见性与工具名白名单都无法区分作用域，等于零约束力。

---

## 2. 多 MCP 服务聚合方式与上游凭据

### 2.1 默认形态：网关与上游之间是共享连接 + 静态配置凭据

未开 per-session / personal 模式时，MCPHub 为每台上游 server 维护**一条共享连接**，跨所有下游会话复用；上游凭据写在 server 静态配置里：

- `headers`：每个上游请求都带上的静态头；
- `env`：stdio 子进程环境变量；
- `url`：上游端点；
- 共享 OAuth（`oauth.identityMode` 默认 shared）：网关侧保存一份 token，所有调用共用。

> [证据] 文档 https://docs.mcphub.app/configuration/mcp-settings 原文：「`headers` object — Static headers sent on every request.」；「`env` object — Extra environment variables for the child process.」；「By default MCPHub keeps a **single** upstream connection per server and shares it across every downstream MCP session.」

样例配置（仓库 `mcp_settings.json`）：slack 用 `env.SLACK_BOT_TOKEN` 等静态键。
- raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/mcp_settings.json

### 2.2 "让每位用户使用自己的凭据" 的真实含义：用户在 UI 绑定、网关加密存储、按已认证主体代注入

机制为 **credentialTemplate 凭据槽绑定**：管理员/server 定义声明式槽位，每个已认证用户在 Dashboard → Credentials（或凭据 API）里填入自己的值；网关用 AES-256-GCM 加密落库，`(serverName, username)` 作为 AAD 绑定；运行时按**当前已认证主体**解析绑定，把值注入上游连接配置。

- 源码：`src/services/credentialBindingService.ts`
  - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/credentialBindingService.ts
  - L89-100：`bindingIdentity(serverName, username) = Buffer.from(JSON.stringify([serverName, username]))`，作为 GCM AAD；
  - L321-368：`resolveCredentialBinding` 解出槽位值后写回 `config.url / config.headers / config.env`，args 槽位值放入 `argumentCredentialBindings` WeakMap；
  - L353-359：「Caller-supplied passthrough headers must never override a bound slot.」绑定头会把同名 passthrough 头剔除。

槽位（slot）允许的注入目标与位置：

- 源码：`src/utils/credentialTemplate.ts`
  - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/utils/credentialTemplate.ts
  - stdio：`env`、`args`；HTTP（sse / streamable-http / openapi）：`headers`、`url`；
  - `args` 槽位只替换 stdio 命令行里的占位符 `{{args.NAME}}`（L8-19），**不是**往 MCP `tools/call` JSON arguments 里塞字段；
  - L33-40（`validateCredentialTemplate`）：HTTP server 的 target 只能是 `headers`/`url`。

> [证据] 文档 https://docs.mcphub.app/features/per-user-credentials 原文：
> - 「Use one shared MCP server definition with a separate credential binding for each user.」
> - 「Use `env` or `args` slots for stdio and `headers` slots for SSE, Streamable HTTP, and OpenAPI. … Declared personal headers override static, passthrough, and OpenAPI tool-parameter headers.」
> - 「**Runtime behavior** — MCP session/OIDC users resolve their own binding; user-level bearer keys resolve their live owner user. **A route name or caller-supplied username never selects a credential.**」

**粒度判定**：可以做到"用户 A 的请求用用户 A 的上游凭据"，但前提是凭据在**网关侧预先绑定并存储**，身份来源是 MCPHub 已认证主体；**不是**请求级把调用方手里的上游 token 透传给上游。绑定缺失时报错，无组织级回退（文档：「there is no implicit organization fallback」）。

### 2.3 个人上游 OAuth（identityMode = personal）

HTTP 上游可在 server 配置里置 `oauth.identityMode: "personal"`：每个用户走独立 OAuth 授权流程，access/refresh token、客户端注册、PKCE state 加密存在同一套个人绑定存储里；调用该用户绑定的上游。共享/system key 与匿名调用不能使用个人 OAuth，无共享 token 回退。

- 源码：`src/services/personalOAuthService.ts`
  - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/personalOAuthService.ts
  - L18-19：`hasPersonalOAuth = config?.oauth?.identityMode === 'personal'`；L33-34：锁作用域 `['oauth', serverName, username]`。
> [证据] 文档 https://docs.mcphub.app/features/per-user-credentials 「Personal upstream OAuth」段：「Each user connects from their server card in **Servers**. … Shared/system keys and anonymous callers cannot use personal OAuth. An unbound caller receives **Personal authorization required**; there is no shared-token fallback.」

### 2.4 请求级凭据透传：默认阻断，仅一处显式例外

- 默认敏感头拦截：`authorization`、`proxy-authorization`、`cookie`、`x-auth-token`、`x-api-key`，以及 MCPHub 自己的 bearer / forward-auth 头，都不会透传。
  - 源码：`src/utils/passthroughHeaders.ts` L5-26
    - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/utils/passthroughHeaders.ts
- 例外 `systemConfig.routing.allowAuthorizationPassthrough`（默认 false）：管理员显式开启、并把 MCPHub 认证头换成独立头（如 `X-MCP-Authorization`）、再把 `Authorization` 列入该 server 的 `passthroughHeaders` 后，才会把调用方上游 Bearer 转发；`Cookie`、`Proxy-Authorization`、`X-Auth-Token`、`X-Api-Key` 永远阻断。
- forward-auth 校验用的那个 JWT 头**永不**转发给上游，即使列入 passthrough 名单。

> [证据] 文档 https://docs.mcphub.app/features/authentication 原文：「MCPHub never forwards the token header to upstream servers, even when it is listed in `passthroughHeaders`.」；https://docs.mcphub.app/configuration/mcp-settings 原文：「`allowAuthorizationPassthrough` defaults to `false`. To forward a caller's upstream `Authorization`, an administrator must explicitly enable it, use a separate MCPHub authentication header …, and list `Authorization` in the trusted server's `passthroughHeaders`.」

---

## 3. 把 user / assistant / project 上下文透传给上游的可行性

### 3.1 可用手段一：自定义 HTTP 头透传（白名单制，可靠但受限）

每台上游 server 可配置 `passthroughHeaders: string[]`（HTTP）或 `openapi.passthroughHeaders: string[]`（OpenAPI）；网关从入站请求上下文中按名单取值，注入到对上游的 fetch 初始化头里。

- 源码：`src/services/mcpService.ts`
  - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/mcpService.ts
  - L1760-1788：`collectPassthroughHeaders(requestHeaders, passthroughHeaderNames)`，逐个名取值并经 `isSafePassthroughHeader` 过滤；
  - L1790-1824：`createRequestContextAwareFetch` 把收集到的头合并进 `init.headers`（同名先剔除再覆盖）；
  - L1799：入站头来自 `RequestContextService.getInstance().getHeaders()`。
- 源码：`src/services/requestContextService.ts`
  - raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/requestContextService.ts
  - `createRequestContext` 直接保存 `headers: req.headers`；`getHeader(name)` 大小写不敏感取值。

> [证据] 文档 https://docs.mcphub.app/configuration/mcp-settings 原文：「`passthroughHeaders` string[] — Inbound HTTP header names to forward from the caller to the upstream server.」

限制：
1. 只转发名单内显式列出的头；未列出的丢弃；
2. 敏感身份头默认阻断（见 2.4）；
3. 透传值来自调用方请求——**网关不从中解析身份、不与已认证主体做一致性校验**，调用方伪造一个业务头（如 `X-Project-Id`）网关原样照转；这解决"带过去"，不解决"不能乱带"。

### 3.2 可用手段二：`tools/call` arguments 原样透传（网关不改写业务参数）

除 1.5 所述 hiddenParams 剥离与可选 guard 扫描外，JSON-RPC body 的 `params.arguments` 原样交给上游 SDK。也就是说，调用方把上下文放在 MCP 工具参数里，上游能收到；但这些值完全由调用方给出，网关不绑定凭据。

### 3.3 不可用 / 未覆盖的手段

- **网关把已认证身份写进上游请求**：除 2.2 的静态绑定槽位（url/headers/env/stdio-args）与共享/个人 OAuth 外，未见把 `username`、`userGroups` 或 JWT claims 自动注入上游头或参数的通用机制。文档未覆盖"按主体向下游传递结构化身份声明"的配置项。（推测：forward-auth 的 claim 仅用于本地用户映射，角色 claim 被忽略——见下条证据。）
  > [证据] 文档 https://docs.mcphub.app/features/authentication 原文：「Admin status comes only from the local user record. Role claims in the JWT are ignored.」
- **session 上下文携带作用域**：`mcp-session-id` / `X-MCPHub-State-Id` 仅用于连接复用与有状态工具隔离，不承载业务作用域。
- **上游 token 内编码作用域后由网关回传**：个人 OAuth / 绑定槽存的是用户绑定的凭据；请求级把上游 token 透传只有 2.4 的显式例外通道。

### 3.4 是否存在"纯代理 / passthrough 模式"

**不存在脱离其 server/group/tool 模型的裸代理模式。** 网关仍需为每台上游登记 server 配置（type/url/command 等），路由仍走 `/mcp`、`/mcp/{group}`、`/mcp/{server}`、`/mcp/$smart`；可见性、key 作用域、工具策略、hiddenParams、结果压缩等环节都会介入。但就请求内容而言：body 的业务 arguments 不做改写（除 hiddenParams 剥离），名单内自定义头可透传——"内容处理"很薄，"接入模型"仍是它自己的一套。

> [证据] 文档 https://docs.mcphub.app/index 端点定义：Unified `/mcp`、Group `/mcp/{group}`、Server `/mcp/{server}`、Smart `/mcp/$smart`；源码路由见 `src/routes/index.ts`（未逐行展开，文档已列端点）。

---

## 4. 对我方架构口径的映射

| 我方事实 | MCPHub 原生能力对照 | 判定 |
| --- | --- | --- |
| 服务器名 `brain`，工具名固定 memory_search / memory_add / knowledge_search / knowledge_read | server 可见性、toolPolicy 都按 server 名 / tool 名判定 | 工具名对所有作用域相同，白名单无法区分作用域 |
| 取数范围须由 user + assistant + project 三维度限定 | 无参数/资源维度 ACL，不解析 arguments 中的作用域 ID | **原生堵不住越界参数** |
| 已知缺陷：请求体带别人 assistantId/projectId 即可跨读 | 网关对 arguments 只剥离 hiddenParams、可选 RCE/SSRF 扫描，不校验归属 | 缺陷在原生网关层不可见、不可拦 |
| 集群只允许 streamable-http | 上游 HTTP 支持 headers / url 槽位、passthroughHeaders | 通道可用，但强制须另置 |
| rule/param 直连数据库不经网关 | 与本卷结论无关，不在网关授权面内 | —— |

**参照性补法（来自我方既有口径，非 MCPHub 自带）**：
1. MCPHub 前加极薄代理：校验 token → 注入/覆盖作用域参数 → 转发；
2. 或作用域编进上游 MCP server 自身的 token 校验，网关只透传白名单头。

---

## 5. 关键源码文件清单（main 分支）

| # | 路径 | 作用 | 关键行 | raw / blob |
| --- | --- | --- | --- | --- |
| 1 | `src/middlewares/auth.ts` | 认证主体解析（forward-auth / bearer / better-auth / JWT） | L110-213 | https://raw.githubusercontent.com/samanhappy/mcphub/main/src/middlewares/auth.ts |
| 2 | `src/services/authorizationService.ts` | 授权动作定义；discover/invoke 委托 filterData | L10-14, L44-62 | https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/authorizationService.ts |
| 3 | `src/services/dataService.ts` | server/group 可见性过滤（owner/visibility/shared 名单） | L6-31 | https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/dataService.ts |
| 4 | `src/services/sseService.ts` | MCP 路由上 bearer key 作用域强制（group/server 名单） | L291-436 | https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/sseService.ts |
| 5 | `src/db/entities/BearerKey.ts` | key 作用域字段：accessType/allowed*/excluded* | L34-53 | https://raw.githubusercontent.com/samanhappy/mcphub/main/src/db/entities/BearerKey.ts |
| 6 | `src/types/toolPolicy.ts` | 工具策略规则类型（无参数选择器） | L1-9 | https://raw.githubusercontent.com/samanhappy/mcphub/main/src/types/toolPolicy.ts |
| 7 | `src/utils/toolPolicy.ts` | 策略求值器，按 groupId/serverId/tool 匹配 | L43-70 | https://raw.githubusercontent.com/samanhappy/mcphub/main/src/utils/toolPolicy.ts |
| 8 | `src/services/toolPolicyService.ts` | 策略落地：按工具名过滤 tools/list | L34-48 | https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/toolPolicyService.ts |
| 9 | `src/middlewares/toolCallGuard.ts` | 可选 RCE/SSRF 参数扫描（opt-in） | L48-49, L491-530 | https://raw.githubusercontent.com/samanhappy/mcphub/main/src/middlewares/toolCallGuard.ts |
| 10 | `src/utils/toolConfig.ts` | hiddenParams：从入参删除键，不注入值 | `removeHiddenArguments` | https://raw.githubusercontent.com/samanhappy/mcphub/main/src/utils/toolConfig.ts |
| 11 | `src/services/mcpService.ts` | 上游连接、arguments 透传、passthrough 头收集/合并、静态头处理 | L1760-1824, L2054-2068, L2118-2122, L2151-2156, L4637-4647 | https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/mcpService.ts |
| 12 | `src/utils/passthroughHeaders.ts` | 敏感头阻断名单与安全判定 | L5-26 | https://raw.githubusercontent.com/samanhappy/mcphub/main/src/utils/passthroughHeaders.ts |
| 13 | `src/services/credentialBindingService.ts` | 每用户凭据绑定：AES-256-GCM、按 (server,user) 绑定、槽位注入 | L89-130, L321-368 | https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/credentialBindingService.ts |
| 14 | `src/utils/credentialTemplate.ts` | 槽位目标 url/headers/env/args；args 仅 stdio 占位符 | L8-19, L33-40 | https://raw.githubusercontent.com/samanhappy/mcphub/main/src/utils/credentialTemplate.ts |
| 15 | `src/services/personalOAuthService.ts` | 个人上游 OAuth（identityMode=personal） | L18-19, L33-34 | https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/personalOAuthService.ts |
| 16 | `src/services/requestContextService.ts` | 入站请求上下文（headers/session/主体/key 上下文） | `createRequestContext`, `getHeader` | https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/requestContextService.ts |
| 17 | `docs/adr/0005-forward-auth-identity-boundaries.md` | forward-auth 身份边界设计决定 | 全文 | https://raw.githubusercontent.com/samanhappy/mcphub/main/docs/adr/0005-forward-auth-identity-boundaries.md |
| 18 | `mcp_settings.json` | 静态 env/args 配置样例 | 全文 | https://raw.githubusercontent.com/samanhappy/mcphub/main/mcp_settings.json |

## 6. 文档证据清单

- 文档站首页（端点与协议）：https://docs.mcphub.app/index
- 认证与可见性、bearer key 作用域、forward-auth：https://docs.mcphub.app/features/authentication
- 分组与工具发现：https://docs.mcphub.app/features/group-management
- 每用户凭据 / 个人 OAuth / 个人 HTTP 端点：https://docs.mcphub.app/features/per-user-credentials
- 服务器配置字段（headers/env/passthroughHeaders/credentialTemplate/hiddenParams/allowAuthorizationPassthrough/toolPolicies）：https://docs.mcphub.app/configuration/mcp-settings
- 仓库 README（中文）：https://raw.githubusercontent.com/samanhappy/mcphub/main/README.zh.md （L40「个人凭据」、L44「可见性，并控制 Tool、Prompt 与 Resource 的暴露范围」）

## 7. 未覆盖与存疑项

- **文档未覆盖**：任何按工具入参/资源 URI/数据行做服务端 ACL 的配置项；任何把网关注册身份自动注入上游业务上下文的机制。源码核查亦未见对应实现。
- **版本口径**：本卷源码取自 `main`（`package.json` version 为 `dev`）；题述 npm 1.2.5 的已发布包是否与 main 完全一致，未在离线环境逐包比对，部署前应以内网实际镜像对应 tag 复核。
- **推测项**：forward-auth JWT 的业务 claim（除 username/email 映射外）不会向下游透传；依据是文档「Role claims in the JWT are ignored」与 ADR 0005「MCPHub stays the security boundary; it never trusts an unverified header or claim」，未发现相反代码路径。
- 未逐行展开：`src/routes/index.ts` 路由装配、`src/services/mcpTools.ts` 中 OpenAPI 工具的头透传段（L1028-1068、L1295-1336），其机制与 `mcpService.ts` 共享同一 `collectPassthroughHeaders`/`isSafePassthroughHeader`。
