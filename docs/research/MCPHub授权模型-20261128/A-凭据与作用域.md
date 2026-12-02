# MCPHub 凭据与作用域模型研究记录（A 部分：凭据与作用域粒度）

- 研究日期：2026-11-28
- 研究对象：MCPHub，开源 MCP 网关与控制平面；npm 包 `@samanhappy/mcphub`；仓库 `samanhappy/mcphub`；镜像 `samanhappy/mcphub`；许可证 Apache-2.0。
- 取证基线：**v1.2.5 源码**（Git tag `v1.2.5`，commit `6776839f63a77fcd944c9d1dc3961690ecf6b65c`）。说明：npm 页面当前已展示 1.3.0，README 营销措辞与 v1.2.5 一致；本文凡源码结论均以 v1.2.5 为准，与在线文档站冲突处已注明。
- 取证方式：仅查互联网公开资料（npm 页面、docs.mcphub.app 文档站、GitHub 公开仓库源码/raw 原文）；未连接任何内网，未改动本地任何已有文件（源码解压在本 Agent 工作区临时目录，交付目录为本研究新建）。
- 证据格式：每条结论后跟 `[证据] <URL> + <原文片段>`。源码文件路径前缀为仓库根；raw 链接形如 `https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/<path>`。

---

## 0. 一句话判定

**判定落在 ①：凭据的身份维度停在「用户（username）」一级；资源维度只能进一步限定到「server（服务器）」和「group（分组）」两级；源码与 schema 中不存在 assistant、project、workspace 作为资源/身份维度，也不存在把 assistantId/projectId 写进凭据并在服务端强制的通道。②（任意自定义 scope 字符串）与 ③（原生分层复合作用域）均不成立。**

补充定位：MCPHub 的授权模型是「**主体（用户/用户组/key）× 资源可见性（private/group/public）× 资源白名单/排除名单 × 工具策略规则**」，所有过滤都发生在网关层对 server/group/tool 三个对象上；它无法表达「某用户在某 assistant 下对某 project 知识库」这种复合嵌套范围。

---

## 1. Q1：能否按 user / assistant / project 三层嵌套作用域签发或派生凭据

### 1.1 结论

**不能。身份维度只有 user；没有 assistant 层、没有 project 层，也没有任何嵌套作用域实体。** 凭据（BearerKey、OAuth token、登录 JWT）携带的主体信息只有 `username` / `isAdmin` / `userGroups` / `keyId`；路由与可见性过滤只识别 group 与 server；工具策略规则的选择器只有 `username`、`keyId`、`groupId`、`serverId`、`tool`。

### 1.2 最硬证据：源码全量检索中不存在 assistant / project / workspace 维度

对 v1.2.5 的 `src/` 全目录做大小写不敏感检索 `assistant|project|workspace`，命中项全部为误匹配（`projection` 工具名投影、`project root` 工程目录、`project name` 品牌自述、Home Assistant 等），**没有任何实体、类型、字段、路由、策略选择器使用 assistant / project / workspace 作为授权维度**。

误匹配样例（均非授权概念）：
- `src/services/mcpService.ts:4875` 注释：`// never let a member silently impersonate a hub built-in.`（impersonate，非凭据委托）
- `src/services/openApiGeneratorService.ts` 中 `projection`；`src/utils/openApiRequestBody.test.ts` 中 OpenAPI 字段 `tags`/`meta`；`src/cli/commands/discover.ts:16` 为 CLI 发现命令。

`[证据]` 检索对象：仓库 v1.2.5 全量 `src/`，raw 目录基准 `https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/`；检索词 `assistant|project|workspace`（大小写不敏感），授权相关实体零命中。

用户模型字段（v1.2.5）只有 username / password / isAdmin / email / ssoUserId / userGroups：

`[证据]` `src/db/entities/User.ts`
```ts
@Entity({ name: 'mcphub_user' })
export class User {
  @PrimaryColumn({ type: 'varchar', length: 255 })
  username!: string;
  @Column({ type: 'varchar', length: 255, nullable: true })
  password?: string;
  @Column({ type: 'boolean', default: false })
  isAdmin!: boolean;
  @Column({ type: 'varchar', length: 255, nullable: true })
  email?: string;
  @Column({ type: 'varchar', length: 255, nullable: true })
  ssoUserId?: string;
  @Column({ type: 'text', nullable: true })
  userGroups?: string;
}
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/db/entities/User.ts

文档原话也明确：用户模型上没有逐用户的 servers/groups 列表，服务器访问由 server 的 `owner`/`visibility`/`sharedWithUsers` 决定：

`[证据]` https://docs.mcphub.app/api-reference/users
> "The user model does not have per-user `servers` or `groups` lists. Server access is governed by each server's `owner`, `visibility`, and `sharedWithUsers` fields."

### 1.3 凭据上实际存在的作用域字段（全部枚举固定，无自由标签）

BearerKey 实体字段：`kind`（system/user）、`owner`（username）、`accessType`（`all | groups | servers | custom | exclude`）、`allowedGroups`、`allowedServers`、`excludedGroups`、`excludedServers`、`enabled`。**没有 assistant / project / workspace / 自定义标签字段。**

`[证据]` `src/db/entities/BearerKey.ts:34-53`
```ts
@Column({ type: 'boolean', default: true })
enabled: boolean;
@Column({ type: 'varchar', length: 20, default: 'system' })
kind: 'system' | 'user';
@Column({ type: 'varchar', length: 255, nullable: true })
owner?: string;
@Column({ type: 'varchar', length: 20, default: 'all' })
accessType: 'all' | 'groups' | 'servers' | 'custom' | 'exclude';
@Column({ type: 'simple-json', nullable: true })
allowedGroups?: string[];
@Column({ type: 'simple-json', nullable: true })
allowedServers?: string[];
@Column({ type: 'simple-json', nullable: true })
excludedGroups?: string[];
@Column({ type: 'simple-json', nullable: true })
excludedServers?: string[];
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/db/entities/BearerKey.ts

类型定义侧同样固定：

`[证据]` `src/types/index.ts:455-471`
```ts
export interface BearerKey {
  id: string;
  name: string;
  token?: string;            // Legacy plaintext (emptied after hash migration)
  tokenHash?: string;        // SHA-256 hash of the current token
  tokenPrefix?: string;       // Last 4 chars for display
  enabled: boolean;
  kind: 'system' | 'user';
  owner?: string;
  accessType: 'all' | 'groups' | 'servers' | 'custom' | 'exclude';
  allowedGroups: string[];
  allowedServers: string[];
  excludedGroups?: string[];
  excludedServers?: string[];
  createdAt: string;
}
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/types/index.ts

### 1.4 网关在服务端实际强制的过滤维度

**(a) 服务器可见性过滤（按解析出的用户主体）**：`private`（仅 owner + 管理员）/ `group`（owner + `sharedWithUsers` + `sharedWithUserGroups` 成员）/ `public`（所有认证用户）。

`[证据]` `src/services/dataService.ts:6-31`
```ts
filterData(user: IUser, servers: ServerConfig[], groups: GroupConfig[]): { servers: ServerConfig[]; groups: GroupConfig[] } {
  const isAdmin = user.isAdmin === true;
  const visibleServers = servers.filter((server) => {
    if (isAdmin) return true;
    if (server.owner === user.username) return true;
    if (server.visibility === 'public') return true;
    if (server.visibility === 'group') {
      const sharedUsers = server.sharedWithUsers || [];
      const sharedGroups = server.sharedWithUserGroups || [];
      const userGroups = parseUserGroups(user.userGroups);
      const directlyShared = sharedUsers.includes(user.username);
      const groupShared = sharedGroups.some((group) => userGroups.includes(group));
      return directlyShared || groupShared;
    }
    return false;
  });
  ...
}
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/services/dataService.ts

授权判定接口形状同样只有 owner / visibility / sharedWithUsers / sharedWithUserGroups：

`[证据]` `src/services/authorizationService.ts:18-23`
```ts
export interface AuthorizableServer {
  owner?: string;
  visibility?: ServerVisibility;
  sharedWithUsers?: string[];
  sharedWithUserGroups?: string[];
}
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/services/authorizationService.ts

**(b) Bearer key 的 group/server 白名单/排除名单**：在 MCP 传输层（`sseService.ts`）按路由上的 group 名/ID 或 server 名匹配；仪表盘 API 不强制 key scope。

`[证据]` `src/middlewares/auth.ts:56-64`
```ts
// Dashboard/API bearer authentication grants access to non-MCP management routes.
// Scoped keys are enforced on MCP routes in sseService.ts and must not bypass
// dashboard API authorization.
if (matchingKey.kind === 'user' || matchingKey.accessType !== 'all') {
  logger.warn(
    `Bearer auth denied for dashboard API: key id=${matchingKey.id}, name=${matchingKey.name} is not a system-level all-access key`,
  );
  return null;
}
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/middlewares/auth.ts

**(c) 工具策略规则（Tool Authorization Policies）**：选择器仅 `username`、`keyId`、`groupId`、`serverId`、`tool`，逐条 allow/deny；仍无 assistant/project。

`[证据]` `src/types/toolPolicy.ts:1-9`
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
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/types/toolPolicy.ts

`[证据]` https://docs.mcphub.app/configuration/mcp-settings （"Tool authorization policies" 节，本地副本 `docs/configuration/mcp-settings.mdx:980`）
> "Each rule has a unique `id`, an `effect` (`allow` or `deny`), and optional exact-match `username`, `keyId`, `groupId`, `serverId`, and `tool` selectors. Omitted selectors are unconstrained."

### 1.5 为什么不是 ②（任意自定义 scope 字符串）

- BearerKey 上没有自由 scope 字段；`accessType` 是五选一枚举，白名单元素只能是已存在的 group/server 名或 ID。
- 内置 OAuth2 server 的 `scope` 是空格分隔字符串，但取值必须落在运营方预声明的 `allowedScopes` 集合内（默认 `read`、`write`，描述另含 `admin`），属于粗粒度能力位，不是资源标识符；MCP 传输层解析令牌后只取 `username`，**不按 OAuth scope 过滤 server/group**。

`[证据]` `src/constants/oauthServerDefaults.ts:3-23`
```ts
export const DEFAULT_OAUTH_SERVER_CONFIG: OAuthServerConfig = {
  enabled: false,
  issuer: '',
  accessTokenLifetime: 3600,
  refreshTokenLifetime: 1209600,
  authorizationCodeLifetime: 300,
  approvalLifetime: 1209600,
  alwaysShowApprovalScreen: true,
  allowedScopes: ['read', 'write'],
  registrationEnabled: true,
  registrationTokenExpiry: 3600,
};
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/constants/oauthServerDefaults.ts

`[证据]` `src/controllers/oauthServerController.ts:801-807`
```ts
function getScopeDescription(scope: string): string {
  const descriptions: Record<string, string> = {
    read: 'Read access to your MCP servers and tools',
    write: 'Execute tools and modify MCP server configurations',
    admin: 'Administrative access to all resources',
  };
  return descriptions[scope] || 'Access to MCPHub resources';
}
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/controllers/oauthServerController.ts

OAuth 令牌解析回主体时只映射用户名，不携带资源范围：

`[证据]` `src/models/OAuth.ts:277` 附近（`resolveUserSession` / `getToken` → 用 `username` 还原本地用户）；`src/utils/oauthBearer.ts` 中 `findByAccessToken` → `oauthToken.username` → `findUserByUsername`。
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/models/OAuth.ts ；https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/utils/oauthBearer.ts

> 推测：即便运营方在 `allowedScopes` 里加自定义字符串，v1.2.5 源码中也未见任何按该 scope 绑定 server/group/project 的强制逻辑；其语义仅为 OAuth 授权页展示与 `verifyScope` 子集校验。

### 1.6 为什么不是 ③（原生分层复合作用域）

- 没有「assistant / project / workspace」实体（见 1.2），凭据上没有可组合的子身份 claim；JWT 载荷只有 `username`、`sessionVersion`、`isAdmin`。

`[证据]` `src/controllers/authController.ts:72-85`
```ts
const payload = {
  user: {
    username: user.username,
    sessionVersion: getUserSessionVersion(user),
    isAdmin: user.isAdmin || false,
  },
};
...
jwt.sign(payload, JWT_SECRET, { expiresIn: TOKEN_EXPIRY }, (err, token) => {
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/controllers/authController.ts

- 跨作用域取数所依赖的 `assistantId / projectId` 属于**工具入参**，网关层不可见也不解析；MCPHub 无法在服务端校验「调用方传入的 assistantId 是否属于本用户/本项目」。这一点与我方已知安全缺陷（携带他人 assistantId/projectId 即可跨作用域读取）相互印证：网关侧没有可拦截该缺陷的钩子。

---

## 2. 两个营销词的真实语义还原

### 2.1 "scoped credentials"（限定作用域的凭据）

**出处**：仅出现在 README / npm 简介，docs 目录全文检索 `scoped credential` **零命中**（无独立条目、无定义）。

`[证据]` https://www.npmjs.com/package/@samanhappy/mcphub （README 第 14 行）
> "Control access with authentication, scoped credentials, and per-user visibility."

`[证据]` https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/README.zh.md:14
> "MCPHub 是 AI 客户端与 MCP 服务器之间的统一控制点。一次连接本地和远程 MCP 服务器，通过稳定端点组织和路由其能力，借助身份认证、限定作用域的凭据和用户级可见性控制访问……"

**源码/文档还原后的真实语义**：指 **BearerKey 上的 `accessType` 作用域（groups / servers / custom / exclude）+ 对应的 allowed/excluded 名单**，即「一把静态 key 被限定到某几个分组或某几个服务器」。它是**资源级白名单**，不是身份分层，更不是 assistant/project 复合范围。

`[证据]` https://docs.mcphub.app/features/authentication （"Bearer keys" 节）
> "`accessType` | `all` (dashboard + MCP for system keys; MCP only for personal keys), or a scoped value enforced inside `sseService.ts` for MCP-only access. Scoped values are `groups`, `servers`, `custom`, and `exclude` (all resources except `excludedGroups` / `excludedServers`)."

个人（user 级）key 进一步收窄：只允许 `all` 或 `groups`，只能挂 `allowedGroups`：

`[证据]` `src/controllers/bearerKeyController.ts:64-106`（个人 key 作用域归一化）；文档：
> "Personal keys support `accessType: 'all'` (the default, retaining the owner's permissions) or `accessType: 'groups'` with a non-empty `allowedGroups` array."

### 2.2 "per-user visibility"（用户级可见性）

**出处**：同样仅见于 README / npm 简介；docs 目录检索 `per-user visibility` **零命中**。文档里对应的正式术语是 **per-server visibility**（服务器逐台可见性）。

**源码/文档还原后的真实语义**：指**同一台服务器对不同登录用户按身份过滤可见/可调列表**，过滤依据是 server 的 `owner`、`visibility`、`sharedWithUsers`、`sharedWithUserGroups`，再叠加 key 自身的 group/server 范围。它描述的是「用户主体看到的服务器目录不同」，**不是「凭据按用户做私有隔离存储」，也不是 assistant/project 级私有可见性**。

`[证据]` https://docs.mcphub.app/features/authentication （"Per-server visibility" 节）
> "Each server has a `visibility` setting (`private` / `group` / `public`) that controls which non-admin users can discover and call the server. Admins always have access. The same filter is applied to dashboard listings, direct tool and prompt calls, group routes, and `$smart` routing."

`[证据]` `src/services/dataService.ts:6-31`（过滤实现原文见 1.4(a)）。

### 2.3 易混第三词："Per-user Credentials"（个人凭据）

README 中另有一个 ⭐ 特性名 "Per-user Credentials"，与 "per-user visibility" 不是一回事，需单独还原：**在一台共享服务器定义上，每个认证用户各自绑定自己的上游密钥槽位（env/args/headers 占位符），加密存储、按 `(server, user)` 隔离 stdio 子进程**。这是**上游连接凭据的逐用户绑定**，与 MCPHub 自身签发的网关 key 是两套东西。

`[证据]` https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/README.md:39
> "**Per-user Credentials** ⭐ Bind personal keys to one shared server, with encrypted storage and isolated stdio runtimes"

`[证据]` https://docs.mcphub.app/features/per-user-credentials
> "Use one shared MCP server definition with a separate credential binding for each user. A shared server can declare required personal credential slots. Each authenticated user binds their own values in **Credentials** or from the server card."

> 注意：营销语 "per-user visibility" 容易被误读成这套逐用户上游凭据；两者在源码中分属 `dataService.filterData`（可见性）与 credential binding 体系（个人上游密钥）。

---

## 3. 附加事实：凭据签发与生命周期

### 3.1 本地账号 + 登录 JWT

- 本地账号：username 主键，password 经 bcrypt 哈希存储；权限二元（admin / 非 admin），无 manager/viewer 角色。
- 登录签发 JWT：`POST /api/auth/login`；**有效期固定 24 小时**，常量写在 `authController.ts`，未见环境变量可配；**无 refresh token**；载荷只有 `username` / `sessionVersion` / `isAdmin`。
- 强制下线：通过 `sessionVersion` 递增使旧 JWT 失效（用户改密/登出路径）。

`[证据]` `src/controllers/authController.ts:23`（`const TOKEN_EXPIRY = '24h';`）；`72-85`（载荷与签发，原文见 1.6）。
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/controllers/authController.ts

`[证据]` https://docs.mcphub.app/features/authentication
> "There are no `manager` or `viewer` roles; permissions are binary (admin or not)."
> "JWT tokens are fixed 24-hour session tokens (`TOKEN_EXPIRY` in `authController.ts`); they are not configurable through environment variables, and they have no refresh token."

### 3.2 Bearer Key（静态静态令牌）

**生成方式**：后端生成 `mcphub_` 前缀 + 32 字节随机数 hex（64 hex 字符）；明文仅在创建/重置响应中返回一次，后续列表/更新接口只给掩码。

`[证据]` `src/controllers/bearerKeyController.ts:199`、`:327`
```ts
const token = `mcphub_${randomBytes(32).toString('hex')}`;
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/controllers/bearerKeyController.ts

**存储：哈希，不明文落库**。落库前 SHA-256 存 `tokenHash`，另存末四位 `tokenPrefix`；旧版本遗留明文在迁移时批量哈希。

`[证据]` `src/utils/bearerKeyToken.ts:7-12`
```ts
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
const PREFIX_LENGTH = 4;
function tokenPrefix(token: string): string {
  return token.slice(-PREFIX_LENGTH);
}
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/utils/bearerKeyToken.ts

`[证据]` `src/dao/BearerKeyDao.ts:116-128`
```ts
async create(data: Omit<BearerKey, 'id'>): Promise<BearerKey> {
  const keys = await this.loadKeysWithMigration();
  const { token, ...rest } = data;
  const stored: BearerKey = {
    id: randomUUID(),
    ...rest,
    ...(token ? toStoredToken(token) : {}),
  };
  keys.push(stored);
  await this.saveKeys(keys);
  // The raw token is returned here only, so the caller can show it once.
  return { ...stored, token };
}
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/dao/BearerKeyDao.ts

**一个用户能否多把**：可以。`findByOwner` 返回数组，`create` 追加，owner 上无唯一约束；`deleteByOwner` 在删除用户时级联清理其全部 key。

`[证据]` `src/dao/BearerKeyDao.ts:111-114`、`:179-187`
```ts
async findByOwner(owner: string): Promise<BearerKey[]> {
  const keys = await this.loadKeysWithMigration();
  return keys.filter((key) => key.kind === 'user' && key.owner === owner);
}
...
async deleteByOwner(owner: string): Promise<number> { ... }
```

**能否按 key 单独撤销**：可以，两种粒度——整把删除（`DELETE /api/auth/keys/:id`）或单把禁用（`enabled=false`，禁用后匹配即忽略）；另有 `POST /api/auth/keys/:id/reset` 重置为新令牌，旧令牌立即失效，key 的 id/名称/作用域不变。

`[证据]` `src/controllers/bearerKeyController.ts:341-367`（delete）；`:310-339`（reset）；`src/routes/index.ts:422-426`
```ts
router.get('/keys', listKeys);
router.post('/keys', createKey);
router.put('/keys/:id', updateKey);
router.delete('/keys/:id', deleteKey);
router.post('/keys/:id/reset', resetKey);
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/routes/index.ts

**有效期 / TTL**：v1.2.5 的 BearerKey 实体与类型中**没有 expiresAt / TTL 字段**；文档定性为长期静态令牌。检索：v1.2.5 无 `src/utils/bearerKeyExpiry.ts`、无 expiry 迁移（0010 之后才出现，属后续版本）。

`[证据]` https://docs.mcphub.app/features/authentication
> "Bearer keys are long-lived static tokens managed at `/api/auth/keys`. Tokens are generated by the backend and returned in plaintext only once, in the create or reset response."

### 3.3 内置 OAuth 2.0 server（MCPHub 作为授权服务器）

- **启用与实现**：`systemConfig.oauthServer.enabled` 打开，基于 `@node-oauth/oauth2-server`；端点 `/oauth/authorize`、`/oauth/token`、`/oauth/register`（RFC 7591 动态注册）、审批列表/撤销 `/api/oauth/approvals`。
- **授权模式（grant）**：**Authorization Code + PKCE** 与 **Refresh Token**；元数据对外宣告的 `grant_types_supported` 仅这两种。**未见 client_credentials 模式**：`src/` 全量检索 `client_credentials|clientCredentials` 仅命中上游 OpenAPI 客户端构造（调用外部服务用），MCPHub 自身授权服务器模型未实现该模式。

`[证据]` `src/controllers/oauthServerController.ts:739`
```ts
grant_types_supported: ['authorization_code', 'refresh_token'],
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/controllers/oauthServerController.ts

`[证据]` `src/constants/oauthServerDefaults.ts:15`（`allowedScopes: ['read', 'write']`，原文见 1.5）。

- **有效期配置**（均可在 `systemConfig.oauthServer` 调整）：access token 默认 3600 秒；refresh token 默认 1209600 秒（14 天）；authorization code 300 秒；用户审批（approval）默认 1209600 秒（14 天）。**存在 refresh token**。

`[证据]` `src/constants/oauthServerDefaults.ts:5-12`（原文见 1.5）。
`[证据]` `src/types/index.ts:429-452`（`OAuthServerConfig.accessTokenLifetime=3600`、`refreshTokenLifetime=1209600`、`authorizationCodeLifetime=300`、`approvalLifetime=1209600`）。
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/types/index.ts

- **令牌存储：明文落库/落文件**（与 BearerKey 的 SHA-256 哈希不同）。accessToken 作为实体唯一主键存原文；文件模式写入 `mcp_settings.json` 的 `oauthTokens` 数组；比对为直接相等/`safeCompare`。

`[证据]` `src/db/entities/OAuthToken.ts:19-48`：`accessToken`、`refreshToken`、`accessTokenExpiresAt`、`refreshTokenExpiresAt`、`scope`、`clientId`、`approvalId`、`sessionVersion`、`username` 均为明文列。
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/db/entities/OAuthToken.ts

`[证据]` `src/dao/OAuthTokenDao.ts:106-113`
```ts
async findByAccessToken(accessToken: string): Promise<IOAuthToken | null> {
  const tokens = await this.getAll();
  return tokens.find((token) => token.accessToken === accessToken) || null;
}
async findByRefreshToken(refreshToken: string): Promise<IOAuthToken | null> {
  const tokens = await this.getAll();
  return tokens.find((token) => token.refreshToken === refreshToken) || null;
}
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/dao/OAuthTokenDao.ts

- **令牌响应**：`POST /oauth/token` 返回 `access_token`、`token_type=Bearer`、`expires_in`、`refresh_token`、`scope`。

`[证据]` `src/controllers/oauthServerController.ts:663-672`
```ts
const token = await handleTokenRequest(req, res);
res.json({
  access_token: token.accessToken,
  token_type: 'Bearer',
  expires_in: Math.floor(((token.accessTokenExpiresAt?.getTime() || 0) - Date.now()) / 1000),
  refresh_token: token.refreshToken,
  scope: Array.isArray(token.scope) ? token.scope.join(' ') : token.scope,
});
```

- **撤销**：审批维度撤销——`DELETE /api/oauth/approvals/:approvalId` 撤销该应用对当前用户的全部审批与既有令牌（含待决 code）；另有 `revokeToken` / `revokeUserTokens` / `revokeClientTokens` DAO 能力。OAuth access token 不能调用管理 API。

`[证据]` https://docs.mcphub.app/features/oauth
> "`DELETE /api/oauth/approvals/:approvalId` revokes all approvals and existing tokens for that entry's application and current user, including pending authorization codes. Another user's entry returns 404. MCP OAuth access tokens cannot authenticate these management APIs."

### 3.4 可供程序调用的签发 / 派生 / 吊销接口清单（v1.2.5）

| 能力 | 端点 / 函数 | 前置身份 | 说明 |
| --- | --- | --- | --- |
| 签发 BearerKey（静态） | `POST /api/auth/keys` | 已认证会话：管理员可建 system/user key；普通用户只能建自己名下 user key | 令牌后端生成，明文只返回一次 |
| 重置 BearerKey | `POST /api/auth/keys/:id/reset` | 管理员或 key owner | 旧 key 立即失效，作用域不变 |
| 禁用/删除 BearerKey | `PUT /api/auth/keys/:id`（`enabled=false`）、`DELETE /api/auth/keys/:id` | 管理员或 owner | 单把撤销 |
| CLI 管理 key | `mcphub keys create/list/delete` | 复用同一 API，需已有凭据（JWT 或 all-access system key） | `src/cli/commands/keys.ts:37-47` |
| OAuth 授权码换取令牌 | `POST /oauth/token` | 先经 `/oauth/authorize` 交互式用户同意 + PKCE code | 或用 refresh_token 换新 access token |
| 动态注册客户端 | `POST /oauth/register`（RFC 7591） | 受 `registrationEnabled` / 注册令牌约束 | 注册的是 client，**不是令牌** |
| 撤销 OAuth 授权 | `DELETE /api/oauth/approvals/:approvalId` | 对应已认证用户 | 级联撤销该 app 的 token |

`[证据]` `src/routes/index.ts:263-291`（OAuth 路由）、`:316-317`（approvals）、`:422-426`（keys）。
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/routes/index.ts

### 3.5 能否「每轮对话派生一个短期令牌、会话结束即失效」——结论：不能由 MCPHub 自身承接

- **无派生/委托令牌模型**：全量检索 `delegat|derived token|sub-token|exchange token|impersonat`，凭据体系内无命中（命中项均为 CORS delegate、可见性委托、错误的 impersonate 注释等无关代码）。不存在「主令牌换发子令牌」「子令牌 TTL 跟随父会话」「吊销父令牌级联子令牌」的父子链。
- **BearerKey 无 TTL 字段**（见 3.2），不能设置「对话结束即过期」；只能人工/API 手工禁用或删除。
- **OAuth access token 虽有 1h 有效期，但配套 refresh token 长达 14 天**；且发 token 走授权码交互流程或 refresh 轮换，没有面向服务主体的、可按会话短 TTL 签发的端点；token scope 不携带 assistant/project 范围。
- **JWT 固定 24h、无 refresh**，同样不能按对话生命周期裁剪。
- 现有吊销粒度：按单把 BearerKey 删/禁；按 OAuth 审批（应用×用户）整体撤销；按用户 `revokeUserTokens`。**没有「会话级令牌台账」概念。**

> 推测：后续 1.2.6+/1.3.x 版本可能加入 BearerKey 过期字段（工作区源码树中见 `src/utils/bearerKeyExpiry.ts` 与 `0010-bearer-key-expiry` 迁移，但 v1.2.5 tag 中不存在）；即便有过期字段，仍属静态 key 的到期时间，不是派生令牌与会话级级联吊销。

---

## 4. 对我方既有方案的对照结论

我方口径：MCPHub 以原生 mcp-manager 接入，服务器名固定 `brain`，工具名固定 `memory_search`/`memory_add`/`knowledge_search`/`knowledge_read`，挂全局不挂 preset，集群只允许 streamable-http；已规划「MCP 令牌台账与吊销、派生令牌 TTL 跟会话、吊销主令牌使派生令牌立即失效」。

1. **复合作用域（user + assistant + project）服务端强制：MCPHub 不能提供。** 它的强制点只到 username / userGroup / group / server / tool；assistantId、projectId 是工具入参，网关不解析、不校验。携带他人 assistantId/projectId 跨作用域读取的缺陷，MCPHub 这一层无法弥补，必须由我方引擎 Pod 内的取数层（或外层网关）强制。
2. **令牌台账与派生短期令牌：MCPHub 自身机制不能承接，只能由我方外层实现。**
   - MCPHub 侧现实可行的接法：为 `brain` 这台固定上游配置一把长期 system/user BearerKey（或走其 OAuth 客户端），作为我方外层到 MCPHub 的接入凭据；会话级派生令牌、TTL 跟随对话、主令牌吊销级联失效，都在我方台账系统内完成，MCPHub 不感知会话与派生关系。
   - 不要把「每轮对话派生短期令牌」的期望寄托在 MCPHub 内置 OAuth/bearer 上：无派生端点、无父子链、bearer key 无 TTL、OAuth refresh 长期有效。
3. **生产约束契合度（补充判断）**：内置 OAuth server 依赖 `@node-oauth/oauth2-server`；BearerKey/JWT 不新增外部状态（文件或复用内网 PG）。按「依赖越少、状态组件越少」的口径，我方外层令牌台账优先用文件/轻量存储即可，无需启用 MCPHub 的 OAuth server。

---

## 5. 取证文件清单（v1.2.5）

源码（raw 前缀 `https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/`）：

| 路径 | 用途 |
| --- | --- |
| `src/db/entities/BearerKey.ts` | 静态 key 实体：kind/owner/accessType/allowed/excluded 名单 |
| `src/db/entities/User.ts` | 用户实体：username/password/isAdmin/email/ssoUserId/userGroups |
| `src/db/entities/OAuthToken.ts` | 下游 OAuth 令牌实体：明文列、过期时间、scope、username |
| `src/db/entities/OAuthClient.ts` | OAuth 客户端：grants/scopes/owner/registration |
| `src/types/index.ts` | IUser、BearerKey、IOAuthClient、IOAuthToken、OAuthServerConfig、ServerVisibility、ServerConfig 类型 |
| `src/types/toolPolicy.ts` | 工具策略规则选择器：username/keyId/groupId/serverId/tool |
| `src/utils/bearerKeyToken.ts` | key 哈希（SHA-256）、前缀、匹配 |
| `src/utils/bearerAuth.ts` | 从请求头提取 bearer token |
| `src/utils/oauthBearer.ts` | OAuth access token → 本地用户解析 |
| `src/middlewares/auth.ts` | 仪表盘 API 鉴权；scoped key 拒绝进入管理 API |
| `src/services/dataService.ts` | 可见性过滤（private/group/public + 共享名单） |
| `src/services/authorizationService.ts` | 服务器 discover/invoke/config.read/manage 授权边界 |
| `src/services/sseService.ts` | MCP 路由上 key 的 group/server 作用域强制 |
| `src/controllers/bearerKeyController.ts` | key 生成/校验/创建/重置/删除；个人 key 作用域归一化 |
| `src/controllers/authController.ts` | 登录 JWT 签发（24h、载荷字段）、注册 |
| `src/controllers/oauthServerController.ts` | OAuth 元数据 grant_types、scope 描述、token 响应 |
| `src/services/oauthServerService.ts` | OAuth2Server model：saveToken/getUser/verifyScope 等 |
| `src/models/OAuth.ts` | OAuth token 存取、用户会话解析、撤销 |
| `src/constants/oauthServerDefaults.ts` | 下游 OAuth server 默认有效期与 allowedScopes |
| `src/dao/BearerKeyDao.ts` | key DAO：哈希落库、多把、按 owner 级联删除 |
| `src/dao/OAuthTokenDao.ts` | OAuth token 文件模式明文存取与撤销 |
| `src/cli/commands/keys.ts` | CLI key 子命令（包装同一 API） |
| `src/routes/index.ts` | 鉴权/key/OAuth/approvals 路由挂载 |

文档（在线站 `https://docs.mcphub.app/`，本地副本在 v1.2.5 zip `docs/`）：

| 页面 | 用途 |
| --- | --- |
| `/features/authentication` | 账号模型、可见性、Bearer keys、内置 OAuth server 总览 |
| `/features/per-user-credentials` | 逐用户上游凭据绑定（区别于网关 key） |
| `/features/oauth` | 上游 OAuth 客户端 + 下游授权服务器审批/撤销 |
| `/api-reference/auth` | Bearer key / 登录 / OAuth server 端点与字段 |
| `/api-reference/users` | 用户 CRUD；明示用户模型无逐用户 servers/groups |
| `/configuration/mcp-settings` | toolPolicies 规则选择器与交集语义 |

---

## 6. 检索过程中确认的死链 / 无内容页 / 访问限制

- `https://github.com/samanhappy/mcphub`（GitHub 仓库网页）：web.fetch 被 robots 协议拦截，无法直接读页面；改走 GitHub API 目录树 + codeload zip 下载 + raw 文件直读，链路可用。
- `https://raw.githubusercontent.com/samanhappy/mcphub/v1.2.5/src/db/entities/BearerKey.ts`：web.fetch 验证 HTTP 200，tag 级 raw 链接可用。
- `https://docs.mcphub.app/features/this-page-does-not-exist-xyz`：返回 `link dead`（确认不存在页面）。
- `https://docs.mcphub.app/features/authentication`、`/features/per-user-credentials`、`/features/oauth`、`/api-reference/users`：均可访问，内容与 v1.2.5 本地副本一致。
- `https://www.mcphub.app/zh`：官网首页可访问（产品介绍页，无额外授权细节）。
- npm `https://www.npmjs.com/package/@samanhappy/mcphub`：在线 README 当前版本为 1.3.0；营销句 "scoped credentials" / "per-user visibility" 与 v1.2.5 README 一致。

## 7. 未覆盖 / 存疑项

- v1.2.5 之后（1.3.x）是否新增 key TTL、会话级令牌或更细选择器：本次未逐版本比对；任务基线为 v1.2.5，结论仅对该版本负责。**该项已由第 8 节补核关闭（1.3.2 源码）。**
- Better Auth（GitHub/Google 一键登录）会话与下游 OAuth 的交互细节：属身份来源，不改变上述作用域结论，本次未展开。
- 文档站中英双语页面：英文页为主取证依据；中文页未逐页对照。

---

## 8. 版本差异补核（v1.2.5 → v1.3.2，2026-11-28 追加）

补核基线：tag `v1.3.2`（最新发布 tag；main 未单独比对）。源码经 codeload zip 下载后逐文件读取；raw 前缀 `https://raw.githubusercontent.com/samanhappy/mcphub/v1.3.2/`。对应 issue：[#1526 "[Feature] Bearer key expiry and last-used time"](https://github.com/samanhappy/mcphub/issues/1526)，API 元数据 `state=closed`，`created_at=2026-11-23`，`closed_at=2026-11-27`。

### 8.1 差异总表

| 核查项 | v1.2.5 | v1.3.2 | 判定 |
| --- | --- | --- | --- |
| BearerKey 过期字段 `expiresAt` | 无实体字段、无类型字段、无迁移 | 有：DB 列 `expires_at timestamptz`，可空；不填 / `null` = 永不过期 | **1.2.5 没有 / 1.3.2 有** |
| 最近使用时间 `lastUsedAt` | 无 | 有：sidecar 表 `bearer_key_usage`（DB）/ sidecar 文件（文件模式），按 keyId 记录；只读运行时元数据，创建/更新接口不可写 | **1.2.5 没有 / 1.3.2 有** |
| 创建/更新 key 设置过期时间 | 不支持 | 支持：请求体 `expiresInDays`（1–3650 整数）或 `expiresAt`（ISO-8601 UTC 串），二选一；`null` 清除过期 | **1.2.5 没有 / 1.3.2 有** |
| 过期 key 在鉴权时被拒绝 | 无此逻辑 | 有：登录/管理 API、MCP 传输、调用路径三处过滤过期 key | **1.2.5 没有 / 1.3.2 有** |
| 批量/一键吊销全部 key 的整体入口 | 无 | 仍无；吊销粒度仍是单 key 删/禁/重置 + 删用户级联 | **两版一致（均无）** |
| 下游 OAuth grant 类型 | `authorization_code` + `refresh_token`，无 `client_credentials` | 同左：元数据、默认配置、动态注册允许名单均仅这两种；`client_credentials` 只出现在上游 OpenAPI 客户端代码 | **两版一致** |
| OAuth access token 有效期 | 默认 3600s，`systemConfig.oauthServer.accessTokenLifetime` 可配 | 同左：默认 3600，同配置项；refresh 1209600s、code 300s、approval 1209600s | **两版一致** |
| 身份/资源作用域维度 | user / userGroup / group / server / tool；无 assistant / project / workspace | 同左：1.3.2 源码仍无 assistant / project / workspace 维度（唯一 `assistant` 命中为文件上传页 UI 提示文案） | **两版一致** |

### 8.2 字段一：`expiresAt`（过期时间）——1.2.5 无，1.3.2 有

实体列可空，注释明确不填即永不过期：

`[证据]` `src/db/entities/BearerKey.ts:55-56`（v1.3.2）
```ts
@Column({ name: 'expires_at', type: 'timestamptz', nullable: true })
expiresAt?: Date | null;
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.3.2/src/db/entities/BearerKey.ts

类型定义：

`[证据]` `src/types/index.ts:504`（v1.3.2）
```ts
expiresAt?: string | null; // Optional UTC ISO-8601 expiry timestamp (null/undefined means no expiry)
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.3.2/src/types/index.ts

过期判定：无 `expiresAt` 直接返回未过期；损坏时间串 fail-closed 视为过期：

`[证据]` `src/utils/bearerKeyExpiry.ts:33-46`（v1.3.2）
```ts
export const isBearerKeyExpired = (
  key: Pick<BearerKey, 'expiresAt'>,
  now: Date = new Date(),
): boolean => {
  if (!key.expiresAt) {
    return false;
  }
  const expiresAtMs = Date.parse(key.expiresAt);
  if (Number.isNaN(expiresAtMs)) {
    // Fail closed if a corrupted non-empty expiry string is ever stored.
    return true;
  }
  return now.getTime() >= expiresAtMs;
};
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.3.2/src/utils/bearerKeyExpiry.ts

### 8.3 字段二：`lastUsedAt`（最近使用时间）——1.2.5 无，1.3.2 有，sidecar 存储、不可由接口写入

独立 sidecar 实体/表，不挂在 `bearer_keys` 主表上：

`[证据]` `src/db/entities/BearerKeyUsage.ts:18-19`（v1.3.2）
```ts
@Column({ name: 'last_used_at', type: 'timestamptz' })
lastUsedAt: Date;
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.3.2/src/db/entities/BearerKeyUsage.ts

迁移 SQL（DB 模式 `DB_SYNCHRONIZE=false` 时手工执行）：

`[证据]` `docs/migrations/0010-bearer-key-expiry.sql:6-13`（v1.3.2）
```sql
ALTER TABLE "bearer_keys" ADD COLUMN IF NOT EXISTS "expires_at" timestamptz;

CREATE TABLE IF NOT EXISTS "bearer_key_usage" (
  "key_id" uuid NOT NULL,
  "last_used_at" timestamptz NOT NULL,
  CONSTRAINT "PK_bearer_key_usage" PRIMARY KEY ("key_id"),
  CONSTRAINT "FK_bearer_key_usage_key" FOREIGN KEY ("key_id") REFERENCES "bearer_keys"("id") ON DELETE CASCADE
);
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.3.2/docs/migrations/0010-bearer-key-expiry.sql

文件模式下 `lastUsedAt` 落在 sidecar 文件，避免使用记录重写主配置文件：

`[证据]` `src/dao/BearerKeyDao.ts:70-71`（v1.3.2）
```
// Operational `lastUsedAt` timestamps live in a sidecar file so usage writes never
// rewrite mcp_settings.json or race with concurrent key edits/resets/deletions.
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.3.2/src/dao/BearerKeyDao.ts

类型上 `lastUsedAt` 为可选只读时间戳：

`[证据]` `src/types/index.ts:505`（v1.3.2）
```ts
lastUsedAt?: string | null; // Optional UTC ISO-8601 timestamp of most recent authorized use
```

### 8.4 创建/更新/重置接口能否设置过期时间——1.2.5 不支持，1.3.2 支持

输入解析规则：`expiresInDays` 与 `expiresAt` 二选一；`expiresInDays` 取值整数 1–3650；`null` 清除过期；两字段都缺省 = 不指定（创建默认不过期，编辑/重置保留原值）。

`[证据]` `src/utils/bearerKeyExpiry.ts:3-4`、`:57-99`（v1.3.2）
```ts
export const MIN_BEARER_KEY_EXPIRES_IN_DAYS = 1;
export const MAX_BEARER_KEY_EXPIRES_IN_DAYS = 3650;
...
const hasDays = Object.prototype.hasOwnProperty.call(body, 'expiresInDays') && body.expiresInDays !== undefined;
const hasDate = Object.prototype.hasOwnProperty.call(body, 'expiresAt') && body.expiresAt !== undefined;
if (!hasDays && !hasDate) {
  return { ok: true, specified: false };
}
...
if (hasDays && hasDate) {
  return { ok: false, message: 'Specify either expiresInDays or expiresAt, not both' };
}
```

创建接口写入 `expiresAt`：

`[证据]` `src/controllers/bearerKeyController.ts:198-217`（v1.3.2）
```ts
const expiryResult = parseBearerKeyExpiryInput(req.body as Record<string, unknown>);
if (!expiryResult.ok) {
  res.status(400).json({ success: false, message: expiryResult.message });
  return;
}
const key = await getBearerKeyDao().create({
  name: name.trim(),
  token: `mcphub_${randomBytes(32).toString('hex')}`,
  ...
  ...(expiryResult.specified && expiryResult.expiresAt
    ? { expiresAt: expiryResult.expiresAt }
    : {}),
  ...personalScope,
});
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.3.2/src/controllers/bearerKeyController.ts

更新接口写入 `expiresAt`（缺省则不动原值）：

`[证据]` `src/controllers/bearerKeyController.ts:256-266`（v1.3.2）
```ts
const expiryResult = parseBearerKeyExpiryInput(req.body as Record<string, unknown>);
...
const updates: Partial<BearerKey> = {};
if (name !== undefined) updates.name = name;
if (enabled !== undefined) updates.enabled = enabled;
if (expiryResult.specified) {
  updates.expiresAt = expiryResult.expiresAt;
}
```

重置接口：未指定新过期时间时保留原 `expiresAt`：

`[证据]` `src/controllers/bearerKeyController.ts:346-355`（v1.3.2）
```ts
const expiryResult = parseBearerKeyExpiryInput(req.body as Record<string, unknown> | undefined);
...
const updated = await dao.update(id, {
  ...toStoredToken(token),
  token: undefined,
  ...(expiryResult.specified ? { expiresAt: expiryResult.expiresAt } : {}),
});
```

过期 key 在三个鉴权路径被过滤：

`[证据]` `src/middlewares/auth.ts:38`、`src/services/sseService.ts:488`、`src/services/mcpService.ts:4684`（v1.3.2）
```ts
const enabledKeys = (await bearerKeyDao.findEnabled()).filter((key) => !isBearerKeyExpired(key));
// sseService.ts:488 同上
// mcpService.ts:4684: (keyId && (!key?.enabled || isBearerKeyExpired(key)))
```

### 8.5 整体吊销入口——两版一致，均无批量吊销全部 key

1.3.2 路由表中 bearer key 仍只有单 key 粒度的五个端点，无 `revoke-all` / `bulk` / `invalidate` 类整体入口：

`[证据]` `src/routes/index.ts:475-479`（v1.3.2）
```ts
authenticatedRouter.get('/auth/keys', getBearerKeys);
authenticatedRouter.post('/auth/keys', createBearerKey);
authenticatedRouter.put('/auth/keys/:id', updateBearerKey);
authenticatedRouter.post('/auth/keys/:id/reset', resetBearerKey);
authenticatedRouter.delete('/auth/keys/:id', deleteBearerKey);
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.3.2/src/routes/index.ts

现有的级联撤销只有「删除用户」这一条整体路径：删本地用户时级联删除其全部 bearer key，并撤销其全部 OAuth token：

`[证据]` `src/services/userService.ts:126-127`（v1.3.2）
```ts
await getBearerKeyDao().deleteByOwner(username);
await revokeUserTokens(username);
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.3.2/src/services/userService.ts

OAuth 侧整体撤销仍是审批（应用×用户）粒度：`DELETE /api/oauth/approvals/:approvalId`，两版一致。

### 8.6 下游 OAuth grant 类型与 access token 有效期——两版一致

元数据对外宣告的 grant 类型未变：

`[证据]` `src/controllers/oauthServerController.ts:1074`（v1.3.2）
```ts
grant_types_supported: ['authorization_code', 'refresh_token'],
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.3.2/src/controllers/oauthServerController.ts

默认配置与动态注册允许名单同样只有这两种；`client_credentials` 在 1.3.2 源码中仅出现于上游 OpenAPI 客户端（`src/clients/openapi.ts:373` 等），不属于 MCPHub 自身授权服务器：

`[证据]` `src/constants/oauthServerDefaults.ts:7-15`（v1.3.2）
```ts
accessTokenLifetime: 3600,
refreshTokenLifetime: 1209600,
authorizationCodeLifetime: 300,
...
allowedGrantTypes: ['authorization_code', 'refresh_token'],
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.3.2/src/constants/oauthServerDefaults.ts

access token 有效期配置项名仍为 `systemConfig.oauthServer.accessTokenLifetime`，默认 3600 秒，代码兜底值同为 3600：

`[证据]` `src/types/index.ts:465`（v1.3.2）
```ts
accessTokenLifetime?: number; // Access token lifetime in seconds (default: 3600)
```
`[证据]` `src/services/oauthServerService.ts:389`（v1.3.2）
```ts
accessTokenLifetime: oauthConfig.accessTokenLifetime || 3600,
```
raw：https://raw.githubusercontent.com/samanhappy/mcphub/v1.3.2/src/services/oauthServerService.ts

### 8.7 对主报告结论的影响（不改变原判定）

- 1.3.2 新增的 `expiresAt` 是**静态 key 的到期时间**（最长 3650 天 ≈ 10 年），仍不是「每轮对话派生的短期令牌」：无派生/委托端点、无父子令牌链、无会话级 TTL；`lastUsedAt` 只是审计观测字段。主报告第 3.5 节「会话级短期令牌、主令牌吊销级联派生令牌失效须由我方外层实现」的结论**在 1.3.2 上仍成立**。
- 作用域维度两版一致：仍无 assistant / project / workspace；user + assistant + project 复合强制仍须我方外层承担。
- 文档滞后提示：在线 https://docs.mcphub.app/features/authentication 当前 Bearer keys 章节仍写 "long-lived static tokens"，字段表未列出 `expiresAt` / `lastUsedAt`；以 v1.3.2 源码为准。

### 8.8 本节新增文件清单（v1.3.2）

| 路径 | 用途 |
| --- | --- |
| `src/db/entities/BearerKey.ts` | 新增 `expiresAt` 列 |
| `src/db/entities/BearerKeyUsage.ts` | sidecar 实体 `bearer_key_usage`，`lastUsedAt` |
| `src/utils/bearerKeyExpiry.ts` | 过期判定、`expiresInDays`/`expiresAt` 解析与上下限 |
| `src/utils/bearerKeyUsage.ts` | 成功使用后回写 `lastUsedAt` |
| `src/controllers/bearerKeyController.ts` | 创建/更新/重置接口接收过期输入 |
| `src/dao/BearerKeyDao.ts` / `BearerKeyDaoDbImpl.ts` / `db/repositories/BearerKeyRepository.ts` | sidecar 读写与 `recordLastUsed` |
| `docs/migrations/0010-bearer-key-expiry.sql` | DB 模式建表/加列脚本 |
| `src/constants/oauthServerDefaults.ts`、`src/services/oauthServerService.ts`、`src/controllers/oauthServerController.ts` | OAuth grant 名单与有效期配置复核 |
