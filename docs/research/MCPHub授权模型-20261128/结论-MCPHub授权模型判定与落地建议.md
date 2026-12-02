# MCPHub 授权模型判定书（供 X-11 裁决使用）

- 日期：2026-11-28
- 对象：MCPHub 开源 MCP 网关（GitHub `samanhappy/mcphub`，npm `@samanhappy/mcphub`，Apache-2.0）
- 基线：v1.2.5（2026-11-16 发布）；版本差异另在 v1.3.2 上补核
- 取证范围：官方文档站 + 公开源码（raw.githubusercontent 原文，附文件路径与行号）+ GitHub Issues/Releases API。未连内网、未改动任何既有业务文件。
- 配套证据：`A-凭据与作用域.md`（凭据与作用域粒度）、`B-服务端强制与透传.md`（授权执行点与上游透传）、`C-部署依赖与ARM64.md`（存储依赖、镜像与离线）

---

## 0. 一句话判定

**MCPHub 在「鉴权层」够用，在「作用域层」不够——它的服务端强制只到 服务器 / 分组 / 工具名 三级白名单（工具级），对工具调用体里的 assistantId / projectId / userId 既不校验归属、也不拒绝越界、更不用凭据覆盖。**

因此对我们的"user + assistant + project 三维共限取四库"这件事，它**等于零约束力**：作用域强制必须落在它前面（薄代理）或后面（上游 MCP server 自己的 token 校验）。

---

## 1. Q1：能否按 user / assistant / project 三层嵌套作用域签发或派生凭据

### 判定：①——凭据身份维度停在用户级，资源维度只到 group / server；②③均不成立。

| 粒度 | 是否支持 | 依据 |
|---|---|---|
| ① 只有用户级（一把 key 绑一个用户，不能再限定到 assistant / project） | **是（且只到这里）** | `BearerKey` 只多出 group/server 名单，无 assistant/project 维度 |
| ② 任意标签 / 自定义 scope 字符串，语义由下游解释 | 否 | `accessType` 是固定枚举，不是自由字符串；OAuth scope 只有 read/write(/admin) |
| ③ 原生分层作用域，能表达"这个 assistant 的私有规则 + 这个 project 的知识库" | 否 | 全量源码中不存在 assistant / project / workspace 作为资源维度 |

### 硬证据

1. 凭据实体的资源维度是固定枚举 + 名单，不是嵌套作用域：
   - `src/db/entities/BearerKey.ts`
   - raw: https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/db/entities/BearerKey.ts
   - 原文：`accessType: 'all' | 'groups' | 'servers' | 'custom' | 'exclude'`；`allowedGroups?: string[]`；`allowedServers?: string[]`；`excludedGroups?: string[]`；`excludedServers?: string[]`

2. 源码里根本没有 assistant / project / workspace 这些概念：
   - `src/db/entities/User.ts` 的用户模型只有 `username / password / isAdmin / email / ssoUserId / userGroups`
   - raw: https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/db/entities/User.ts
   - 对 v1.2.5 全量源码检索 `assistant|project|workspace`，在授权实体、策略选择器、字段定义中零命中（命中项均为 `projection` 之类误匹配）

3. 工具策略的选择器里同样没有这两个维度：
   - `src/types/toolPolicy.ts`（L1-9）选择器仅 `username / keyId / groupId / serverId / tool`
   - raw: https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/types/toolPolicy.ts

4. 官方文档也把"作用域"这个词直接定义成 group/server 名单：
   - https://docs.mcphub.app/features/authentication
   - 原文：「Scoped values are `groups`, `servers`, `custom`, and `exclude` (all resources except `excludedGroups` / `excludedServers`).」

### 两个营销词的真实语义

- **"scoped credentials"**：文档站正文里没有这个说法（该词组只出现在 README / npm 页面）。它实际指的是上表的 `accessType` + group/server 名单——**资源级 ACL，不是作用域嵌套**。
- **"per-user visibility"**：指每台上游 server 有 `visibility`（`private` / `group` / `public`）+ `sharedWithUsers` 名单，由 `DataService.filterData` 按 **服务器归属与共享名单** 过滤（https://docs.mcphub.app/features/authentication ）。它是"这台 server 你能不能看见"，不是"同一把凭据在工具内部只能读自己那份数据"。

---

## 2. Q2：服务端能否强制"同一凭据只能命中本作用域资源"

### 判定：只到工具级（更准确说：server / group / tool 名三级），**不具备工具内资源级或参数级强制**。

| 环节 | MCPHub 做什么 | 能否按资源作用域过滤 |
|---|---|---|
| 服务器发现 / 调用准入 | 动作只有 `server.discover` / `server.invoke` / `server.config.read` / `server.manage`；discover/invoke 委托 `DataService.filterData`，判定字段仅 `owner` / `visibility` / `sharedWithUsers` / `sharedWithUserGroups` | 否（只判"这台 server 归谁、共享给谁"） |
| Bearer key 作用域 | `isBearerKeyAllowedForRequest`：把请求路径解析成 group 或 server，再按 allowed/excluded 名单放行 | 否（只判"这条路能不能进"） |
| 工具策略 | `systemConfig.toolPolicies`，规则选择器 = username/keyId/groupId/serverId/tool；落地是按工具名过滤列表 | 否（只判"这个工具名能不能调"，无入参/资源 URI/数据行维度） |
| 工具调用体 | `tools/call` 的 `arguments` 原样透传给上游；`hiddenParams` 只是删除客户端指定键（上游默认值生效，不是服务端注入）；`toolCallGuard` 是 opt-in 的 RCE/SSRF 正则扫描 | **否（不校验身份与参数一致性、不改写、不覆盖）** |

### 硬证据

1. `src/services/authorizationService.ts`（L10-14、L58-60）
   raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/authorizationService.ts
   原文：`export type ServerAuthorizationAction = 'server.discover' | 'server.invoke' | 'server.config.read' | 'server.manage';`
   `case 'server.discover': case 'server.invoke': return new DataService().filterData([server], user as IUser).length > 0;`

2. `src/services/sseService.ts`（L291-306、L341-347、L349-369、L417-421）
   raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/sseService.ts
   `const isBearerKeyAllowedForRequest = async (req, key, resolvedGroup?) => { ... if (key.accessType === 'all') return true; ... }`，随后按 `allowedGroups.includes(...)` / `allowedServers.includes(...)` 判定。

3. `src/services/mcpService.ts`（L2151-2156；聚合路由 L4637-4647）
   raw: https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/mcpService.ts
   `const result = await currentClient.callTool(toolParams, ...)`；聚合路径只补 `server-tool` 前缀，业务参数其余字段由 `...request.params.arguments` 展开原样带入。

4. 文档侧同样没有任何"按入参/资源匹配"的策略字段：
   https://docs.mcphub.app/configuration/mcp-settings （Tool authorization policies 段）原文：「Operators can configure `systemConfig.toolPolicies` … Blank selectors match any value.」

### 这条为什么对我们等于零约束力（关键判定）

我们的 `brain` 是**固定四件套工具名**（`memory_search` / `memory_add` / `knowledge_search` / `knowledge_read`），所有用户、所有 assistant、所有 project 调的是**同一个工具名**。而 MCPHub 的全部强制手段都落在"server / group / tool 名"上——工具名一样，它就无从区分作用域。

于是：只要请求能到 `brain` 这个 server、能调这四个工具名，请求体里塞 `assistantId` / `projectId` 是谁的都无所谓，网关照原样转给上游。**"携带他人 assistantId 就能跨作用域读"这个洞，MCPHub 一点都堵不住。**

---

## 3. 四件附加事实

### 3.1 凭据模型：能签发，但不能"派生"，也没有"主令牌吊销级联"

- **Bearer key**：`mcphub_` + 32 字节随机 hex；库里存 SHA-256 哈希；一人可多把；可单把删除 / 禁用 / 重置。
  raw: https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/controllers/bearerKeyController.ts
- **过期能力分版本**（重要）：
  - v1.2.5：**没有** `expiresAt` 字段，属长期静态令牌。
  - v1.3.2：新增 `expiresAt`（`expires_at timestamptz`，可空，null = 永不过期）+ `lastUsedAt`（sidecar 表 `bearer_key_usage`，只读）；创建/更新 key 的 body 支持 `expiresInDays`（1–3650）或 `expiresAt`（ISO），二选一，null 清除过期。过期 key 在三条鉴权路径被过滤。
  - 证据：`src/db/entities/BearerKey.ts:55`（v1.3.2）、`src/db/entities/BearerKeyUsage.ts:18`、`docs/migrations/0010-bearer-key-expiry.sql`；issue #1526（closed/feature）。
  - **两版一致：没有"批量吊销全部 key"的接口**，只有单 key 删/禁/重置 + 删用户时级联。
- **OAuth 2.0 server**（内置 `@node-oauth/oauth2-server`）：
  - grant 仅 `authorization_code`（PKCE）+ `refresh_token`，**没有 `client_credentials`**；
  - access token 默认 3600s，配置项 `systemConfig.oauthServer.accessTokenLifetime`；refresh 14 天；
  - scope 只有 read/write(/admin)，**不绑定任何资源**；**令牌明文落库**。
  - 证据：`src/constants/oauthServerDefaults.ts:7-15`、`src/controllers/oauthServerController.ts`（`grant_types_supported: ['authorization_code', 'refresh_token']`）、`src/services/oauthServerService.ts:389`
- **没有派生 / 委托令牌，没有父子吊销链**。签发 key 必须走已认证会话下的 `POST /api/auth/keys`（CLI 只是包了同一个接口）。

→ **对我们的直接结论**：设计里那条「派生令牌 TTL 跟会话、吊销主令牌使派生立即失效」（BL-G07 / R-33）**MCPHub 承接不了**，只能由引擎外层自己签（自建 JWT + 台账），MCPHub 侧留一把静态接入凭据即可。

### 3.2 多服务聚合与上游凭据："用户自己的凭据"成立，但身份权威必须是 MCPHub 自己

- 默认：网关用**共享连接** + server 配置里的静态 `headers` / `env` / 共享 OAuth 连上游。
- **per-user credentials 机制**：同一份 server 定义，每个用户一份绑定；用户在 UI 的 server 卡片里填，网关以 AES-256-GCM 加密存储，调用时按**已认证主体**代注入；槽位目标仅 `url` / `headers` / `env`（stdio 的 `args` 只替换命令行占位符 `{{args.NAME}}`，**不是**往 `tools/call` 的 JSON 里塞字段）。
  - 原文：「MCP session/OIDC users resolve their own binding; user-level bearer keys resolve their live owner user. **A route name or caller-supplied username never selects a credential.**」「there is no implicit organization fallback」
  - 证据：https://docs.mcphub.app/features/per-user-credentials ；`src/services/personalOAuthService.ts`（`identityMode === 'personal'`）
- **请求级凭据透传默认阻断**：`authorization` / `proxy-authorization` / `cookie` / `x-auth-token` / `x-api-key` 以及 MCPHub 自己的 bearer / forward-auth 头**永不转发**；唯一例外是 `systemConfig.routing.allowAuthorizationPassthrough`（默认 `false`）+ 把 MCPHub 认证头换成独立头 + 把 `Authorization` 列入该 server 的 `passthroughHeaders`。
  - 原文：「MCPHub never forwards the token header to upstream servers, even when it is listed in `passthroughHeaders`.」
  - 证据：https://docs.mcphub.app/configuration/mcp-settings ；`src/utils/passthroughHeaders.ts`（L5-26）

→ 能做到"用户 A 的请求用用户 A 的上游凭据"，但前提是**凭据预先绑定在 MCPHub 侧、身份来自 MCPHub 账号体系**。它不是"把调用方手里的上游 token 原样透传"。

### 3.3 与四库类自建 MCP server 对接：能只做网关，但作用域强制点不在网关

- **可以只做网关、不做内容处理**：per-server `passthroughHeaders` 白名单头会转发给上游；`tools/call` 的业务 `arguments` 原样透传（仅聚合路由补 `server-tool` 前缀、`hiddenParams` 删键两种情况会动）。
- **但没有"身份 claim 自动注入上游"的机制，也没有脱离 server/group/tool 模型的纯代理模式**（文档未覆盖 passthrough-only 部署）。
- 所以可行的透传路径是：把 user/assistant/project 编进**我们自己的短期 token**，经一个非敏感的自定义头（如 `X-DSH-Scope`）随 `passthroughHeaders` 送到上游 `brain`，由 `brain` 自己验签、自己按三维度过滤。
  - 说明：默认被阻断的是 `authorization` / `cookie` / `x-api-key` 等固定名单，自定义头不在该名单，机制上可透传——**此点属推断（推测），上线前需实测一次**。
  - 若坚持用 `Authorization` 送 scope token，则必须开 `allowAuthorizationPassthrough` 并把 MCPHub 自身认证换到独立头，配置复杂度上升。

### 3.4 部署与硬依赖：不新增有状态组件，但 ARM64 需实测

| 项 | 结论 | 证据 |
|---|---|---|
| 是否强依赖 PG | **否**。`USE_DB` / `DB_URL` 未设置即走 JSON 文件 DAO，启动不连库 | `src/dao/DaoFactory.ts`、`src/index.ts`；https://docs.mcphub.app/zh/configuration/database-configuration 「作为 mcp_settings.json 的替代方案」 |
| PG + pgvector 用途 | **仅** `$smart` 语义路由（`vector_embeddings`），总开关 `SMART_ROUTING_ENABLED` 默认 false，且需外部嵌入 API | https://docs.mcphub.app/zh/features/smart-routing ；`src/db/connection.ts` |
| Redis / 对象存储 | Redis 仅 `HUB_MODE=hosted` 时订阅事件；无 S3/MinIO | `src/services/hostedEventSubscriber.ts` |
| 文件模式缺什么 | Better Auth SSO（会话必须 PG）、活动审计、多副本、智能路由 | issue #1532（deferred） |
| ARM64 | CI 声明 `platforms: linux/amd64,linux/arm64`，基础镜像 `python:3.13-slim-trixie` 多架构，lockfile 含 `@esbuild/linux-arm64`、`@swc/core-linux-arm64` | `.github/workflows/build.yml`、`Dockerfile`、`pnpm-lock.yaml` |
| ARM64 实证缺口 | Docker Hub 在调研环境与本机均超时，**未直接读到 arm64 manifest**；已发布产物属"高概率支持、需离线实测" | — |
| K8s 物料 | 无 Helm chart；有 compose 与 K8s 示例；可 ConfigMap 挂 `mcp_settings.json` + env 全量注入；探针 `/livez`、`/readyz` | 文档 deployment 页 |
| 启动联网 | 文件模式启动不强制联网，未见 telemetry；stdio 上游靠 `npx`/`uvx` 拉包需预装（我们反正禁 stdio） | — |
| 版本成熟度 | 1.2.5 = 2026-11-16，最新 1.3.2 = 11-27，**2–4 天一版** | Releases API / npm registry |
| 许可证 | Apache-2.0，未见附加商用限制 | `package.json`、`LICENSE`、README |
| 安全 | **P0 鉴权漏洞 #1565（CVSS 9.8，影响 ≤ v1.3.1，11-26 修复）**：Better Auth 会话解析把 IdP 声明的 email/username 与本地账号匹配，可导致管理员接管；文件模式本地密码路径不经该逻辑。镜像另有 #1558（5 critical CVE） | issues #1565 / #1558 |

---

## 4. 对我们的落地建议

### 结论取向

**MCPHub 只当"入口 + 工具目录 + 上游凭据代管"，作用域强制放到上游 `brain`；或者干脆现在跳过它。**

三条路都写清楚，按代价排序：

#### 方案 A（推荐，最小代价）：保留 MCPHub 做入口，作用域落在上游 brain（约 2 人日新增）

- `brain`（自建 MCP server）自己验我方签发的短期 token，token 载荷里带 `{ userId, assistantId, projectId }`，取数前按三维度过滤，越界参数直接拒绝——**这才是堵洞的地方**。
- MCPHub 侧配置：单 Pod 文件模式；定义 1 个 server（`brain`，streamable-http）；`passthroughHeaders` 加一个自定义头（如 `X-DSH-Scope`）承载 token；engine → MCPHub 用一把静态 bearer key（**Pod 级接入凭据，不承担用户身份**）。
- 工作量：MCPHub 部署 + 配置调试 0.5–1 人日；`brain` 接受透传头并验签的适配 ≈ 1 人日（三维过滤本身属既有工作，不计入）；联调 0.5 人日。
- 代价说明：这条路里 **MCPHub 对作用域一条都没帮上**，它的价值只剩统一入口、工具聚合、配置热插拔。要不要为这点价值多养一个组件，是 X-11 要拍的。

#### 方案 B（若坚持"网关侧强制"）：在 MCPHub 前面加薄代理（3–5 人日）

- 单文件代理（Node/Go，约 200 行）：校验我方短期 token → 解出 user/assistant/project → 覆盖 `tools/call` 的 arguments 或注入头 → 转发 MCPHub。
- 风险：MCPHub 聚合路由会改 `params.name` / 包装 `toolName`，代理需与其对齐；多一个组件，违背"依赖越少越好"；且仍要自己维护 token 台账，与 BL-G07 重复。

#### 方案 C（现在就可执行）：绕过 MCPHub，引擎内 mcp-manager 直连 `brain`（新增 0 组件）

- 现有设计 BL-G05 本来就是"原生 mcp-manager + streamable-http 连 MCPHub"，把目标换成直连自建 `brain`，配置量最小（0.5 人日）。
- MCPHub 留作"以后要接第三方 MCP 工具 / 市场"时的可选项，届时在 1.3.2+ 稳定版上重新评估（且必须先过 ARM64 实测）。

### 不推荐现在押 MCPHub 的理由（事实层，不带情绪）

1. 我们对它的核心诉求（三维作用域强制）它**原生不具备**，补法都在它外面；
2. per-user credentials 要求 MCPHub 自己是身份权威，与我们"引擎侧身份 + 短期令牌台账"是两套体系，映射成本高于收益；
3. 静态 key 无派生、无批量吊销，接不住 R-33；
4. 发版节奏 2–4 天一版，P0 鉴权漏洞 11-26 才修（1.2.5 不在修复线），单人维护不该此时押注；
5. 唯一确定收益是"统一入口 + 工具聚合 + 热插拔"，而这三件在只有 `brain` 一个上游时价值很薄。

### 若仍要上，上线前必做的三件事

1. 用 **1.3.2 或其后稳定 tag**（不要 1.2.5，不要 `latest`），导入前离线扫镜像 CVE；
2. 在可联网 ARM64 环境实测：`node dist/index.js` 启动、前端可访问、arm64 manifest 真实存在；
3. 用文件模式（`/app/data` 挂 PVC），不开 `$smart`、不开 `HUB_MODE=hosted`、不用 Better Auth SSO，确认 PG 零依赖。

---

## 5. 本文档未覆盖 / 需实测的点

- arm64 已发布镜像 manifest 未直接读取（Docker Hub 超时）——需实测。
- 自定义头能否稳定经 `passthroughHeaders` 透传到上游——机制上可（不在敏感头黑名单），但无文档明文，需实测一次。
- 麒麟 V10 4.19 内核上 Node 22 与原生模块（`better-sqlite3` / `bcrypt`）行为——文件模式运行期主路径已规避 `bcrypt` 原生模块，仍需真机验证。
- MCPHub 是否会改写非聚合路由下的 `params.name`——B 卷给出为"仅补前缀时改写"，边界情况未逐条穷举。
