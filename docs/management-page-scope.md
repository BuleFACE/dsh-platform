# DSH 平台管理页 · 接口范围与缺口清单（方案 A：门户内二开）

> 状态：范围冻结（本轮实现依据）
> 日期：2026-11-24
> 方案：管理页不新建独立管理台、不引入新账号体系；在门户（LibreChat 二开，MIT）同一前端内新增 `/dsh-admin` 路由组，复用门户登录与 ADMIN 守卫；前端只调本门户 `/api/dsh-admin/*`，由门户服务端代理到 platform-core。
> 取证方式：对着本机现网真跑（非读码猜测）。原始输出见 `_probe/management-page/probe-round1.txt`、`probe-round1b.txt`。

## 0. 现网基线（已真跑核对）

| 组件 | 地址 | 实测结果（证据） |
|---|---|---|
| 门户 | `http://127.0.0.1:3080` | ADMIN `admin@local.dev` 登录 200，`role=ADMIN`；USER `smoke@local.dev` 登录 200，`role=USER`（probe-round1.txt） |
| platform-core | `http://127.0.0.1:3100` | `GET /healthz` 200 `{"ok":true,"service":"dsh-platform","env":"local","adapter":"dsh-bridge"}`；空闲态 `engine.ok=false, detail="未配置 engine.baseUrl"` 为**正常语义**，不当 bug 改 |
| facade | `GET /v1/models` | 无 Bearer 401；`Authorization: Bearer dsh-local-placeholder` 200，返回 `dsh-default / dsh-code` |
| 审计管理端 | `GET /admin/audit/events` | 无 token 401、错 token 401（fail-closed；当前 `audit.adminToken` 为空，本地须经未跟踪 env 注入后才放行） |
| 调度器仿真 | `127.0.0.1:8201` | `/healthz` 200 `{ready:8,max:8}`；`/v1/status` 无 token 401，带 `X-Scheduler-Token` 200 |
| 四库仿真 | `127.0.0.1:4310` | 无 token 401；带 Bearer 200，契约见 `docs/fourlib-endpoint-contract.md` |
| MCPHub 仿真 | `127.0.0.1:4320` | `/v1/tools` 无 token 401，带 Bearer 200 |
| 测试 VM 调度器 | `http://192.168.66.10:30820` | `/v1/status` 无 token 401；带 `X-Scheduler-Token` 200，`ready=2/active=0`（probe-round1.txt） |

### 0.1 调度器 `/v1/status` 响应形状（仿真与 VM 同构，已实测）

```json
{
  "pool": {
    "min": 2, "max": 8, "ready": 2, "active": 0, "busy": 0, "queued": 0,
    "globalMax": 8, "desiredReplicas": 2,
    "autoscaler": { "enabled": true, "action": "hold", "reason": "水位中性，保持当前副本数", "upStreak": 0, "downStreak": 0 }
  },
  "sessions": [],
  "instances": [{ "pod": "warmpool-...", "archiveStatus": "idle" }],
  "queue": [],
  "audit": [{ "ts": "ISO8601", "type": "allocate|release|busy|autoscaler-scale-up|...", "message": "...", "sessionId": "...", "pod": "...", "detail": {} }]
}
```

## 1. 架构与鉴权总览

```
浏览器(门户前端 /dsh-admin/*)
  └─ 只调本门户  /api/dsh-admin/*            （带门户 JWT，getTokenHeader）
       └─ 门户服务端路由（requireJwtAuth + requireCapability(ACCESS_ADMIN)）
            └─ 代理到 platform-core /admin/* （服务端持有 baseUrl + X-Admin-Token）
                 └─ platform-core 新/既有受控只读接口
```

- **服务端强制**：门户每个 `/api/dsh-admin/*` 路由都挂 `requireJwtAuth` + `requireCapability(ACCESS_ADMIN)`；USER 直接访问同一 URL 必须拿到 401/403，前端隐藏入口不算数。
- **上游鉴权**：platform-core 新 `/admin/*` 接口统一用 `X-Admin-Token`，与既有审计管理端同一套常量时间比较；`config.audit.adminToken` 为空时 fail-closed 一律 401。
- **凭据不落前端**：baseUrl 与 admin token 只在门户服务端从环境变量读取；前端代码、HTML、日志不出现上游 token。
- **禁止直连**：前端不得直连 Mongo、不得直连调度器/MCPHub/四库；所有数据经 platform-core 受控接口。

## 2. 四个页面 · 逐列字段与数据来源

### 2.1 页面一：会话与暖池实时

路由：`/dsh-admin/runtime`

#### 2.1.1 容量概览卡片

| 展示项 | 来源接口 | 上游字段 | 备注 |
|---|---|---|---|
| 就绪 ready | `GET /admin/runtime/status`（新） | `scheduler.pool.ready` | 空闲可分配实例数 |
| 占用 active | 同上 | `scheduler.pool.active` | 已被会话占用实例数 |
| 忙锁 busy | 同上 | `scheduler.pool.busy` | 持忙锁会话数 |
| 排队 queued | 同上 | `scheduler.pool.queued` | 等待分配队列长度 |
| 池上下限 | 同上 | `scheduler.pool.min` / `pool.max` / `pool.globalMax` | 展示 `min–max（全局上限 globalMax）` |
| 期望副本 | 同上 | `scheduler.pool.desiredReplicas` | 调度器期望副本数 |
| 扩缩容动作/原因 | 同上 | `scheduler.pool.autoscaler.action` / `reason` | 含 `enabled/upStreak/downStreak` 折叠展示 |
| 调度器可达性 | 同上 | `scheduler.configured` / `scheduler.reachable` / `scheduler.degradedReason` | static 解析或未配置 schedulerUrl 时降级明示，不报错伪造 |

#### 2.1.2 在线会话表

| 列 | 来源接口 | 字段 | 备注 |
|---|---|---|---|
| 会话 ID | `GET /admin/runtime/status` | `scheduler.sessions[].sessionId`；本地兜底 `localHandles[].sessionId` | 调度器会话优先，本地登记句柄兜底 |
| 占用实例/Pod | 同上 | `scheduler.sessions[].pod`；兜底 `localHandles[].engineRef` | engineRef 为不透明引用，原样展示 |
| 用户 | 同上 | `localHandles[].userId`；调度器会话 detail.userId 兜底 | |
| 项目 | 同上 | `localHandles[].projectId` | 可空 |
| 状态 | 同上 | `localHandles[].status`（opening/ready/busy/closing/closed/failed）；调度器 busy 标记 | |
| 建立时间 | 同上 | `localHandles[].createdAt`（ISO8601） | |
| 操作 | `POST /admin/runtime/sessions/:sessionId/release`（新，受控） | 回执 `{sessionId, released, reason, schedulerStatus}` | 强制回收；二次确认后调用 |

#### 2.1.3 实例（暖池 Pod）表

| 列 | 来源接口 | 字段 |
|---|---|---|
| Pod 名 | `GET /admin/runtime/status` | `scheduler.instances[].pod` |
| 归档状态 | 同上 | `scheduler.instances[].archiveStatus` |

#### 2.1.4 调度器审计尾表（最近 N 条，默认 50）

| 列 | 来源接口 | 字段 |
|---|---|---|
| 时间 | `GET /admin/runtime/status` | `scheduler.audit[].ts` |
| 类型 | 同上 | `scheduler.audit[].type`（allocate/release/busy/autoscaler-*） |
| 消息 | 同上 | `scheduler.audit[].message` |
| 会话 ID | 同上 | `scheduler.audit[].sessionId` |
| Pod | 同上 | `scheduler.audit[].pod` |
| 明细 | 同上 | `scheduler.audit[].detail`（JSON 折叠） |

### 2.2 页面二：审计检索

路由：`/dsh-admin/audit`

#### 2.2.1 过滤条件（前端表单 → query 参数）

| 过滤项 | 接口参数 | 既有接口 |
|---|---|---|
| 会话 ID | `sessionId` | `GET /admin/audit/events`（既有，复用） |
| 动作 | `action` | 同上（如 `session.open / session.turn / session.close / scheduler.allocate / scheduler.release / scheduler.busy / gateway.context / admin.runtime.force-release`） |
| 操作人 | `actor` | 同上 |
| 资源类型 | `resourceType` | 同上 |
| 时间范围 | `from` / `to`（ISO8601） | 同上 |
| 分页 | `page` / `pageSize` | 同上 |

#### 2.2.2 结果表

| 列 | 来源接口 | 字段 |
|---|---|---|
| 时间 | `GET /admin/audit/events` | `items[].ts` |
| 操作人 | 同上 | `items[].actor` |
| 作用域 | 同上 | `items[].scope` |
| 动作 | 同上 | `items[].action` |
| 资源类型 | 同上 | `items[].resourceType` |
| 资源 ID | 同上 | `items[].resourceId` |
| 会话 ID | 同上 | `items[].sessionId` |
| 请求 ID | 同上 | `items[].requestId`（可空） |
| 结果 | 同上 | `items[].status`（success/failure） |
| 耗时 ms | 同上 | `items[].latencyMs`（可空） |
| 载荷 | 同上 | `items[].payload`（JSON 折叠，不展开大对象） |

响应包络（既有）：`{ items, total, page, pageSize }`。

> 本地 `audit.pg.enabled=false` 时审计库未启用，接口返回空页；页面空态明示“审计库未启用（本地离线模式）”，**不得造假数据**。切到测试/生产 overlay 且 PG 连通后，`scheduler.allocate / scheduler.release` 等记录可按 sessionId 检索回查。

### 2.3 页面三：四库作用域与归属

路由：`/dsh-admin/fourlib`

#### 2.3.1 资源台账表

| 列 | 来源接口 | 字段 | 备注 |
|---|---|---|---|
| 资源类型 | `GET /admin/fourlib/overview`（新，只读） | `resources[].resourceType`（memory/knowledge/rule/param） | 前端可按类型过滤 |
| 作用域 | 同上 | `resources[].scope`（platform/assistant/user/project） | 前端可按作用域过滤 |
| 作用域 ID | 同上 | `resources[].scopeId`；platform 为 `null` | |
| 键 | 同上 | `resources[].key` | |
| 标签 | 同上 | `resources[].label`（可空） | |
| 值 | 同上 | `resources[].value`（前端截断展示，悬浮/展开看全量） | |
| 更新时间 | 同上 | `resources[].updatedAt` | |

#### 2.3.2 归属关系表

| 分组 | 来源接口 | 字段 |
|---|---|---|
| 助手归属 | `GET /admin/fourlib/overview` | `ownership.assistants[]`：`{ assistantId, userId }` |
| 项目归属 | 同上 | `ownership.projects[]`：`{ projectId, userId, assistantId }` |

> 数据来自平台侧四库 provider 与归属注册表（PG 或内存，按 `config.fourlib.pg.enabled` 装配）；本页只读，不做资源增删改。

### 2.4 页面四：插件/MCP 绑定与 Token 生命周期

路由：`/dsh-admin/mcp`

> 必须复用既有 self-built bind 链：`src/mcp/bind.controller.ts`、`tokens.ts`、`bind-service.ts`、`bind.ts`；不另起一套绑定/令牌体系。

#### 2.4.1 会话绑定台账表

| 列 | 来源接口 | 字段 |
|---|---|---|
| 会话 ID | `GET /admin/mcp/binds`（新，只读） | `binds[].sessionId` |
| 主体 | 同上 | `binds[].principal.user_id` |
| 片段代次 | 同上 | `binds[].patchGeneration` |
| 绑定时间 | 同上 | `binds[].boundAt` |
| 插件数 | 同上 | `binds[].plugins.length` |
| 插件明细（展开行） | 同上 | `binds[].plugins[]`：`{ pluginId, server, tokenRef, tokenId, allowedTools, lazy, timeout, boundAt }` |

#### 2.4.2 主令牌台账表

| 列 | 来源接口 | 字段 | 操作 |
|---|---|---|---|
| 令牌 ID | `GET /admin/mcp/tokens/main`（新，只读） | `tokens[].tokenId` | |
| 用户 | 同上 | `tokens[].userId` | |
| 签发时间 | 同上 | `tokens[].createdAt` | |
| 最近使用 | 同上 | `tokens[].lastUsedAt`（可空） | |
| 吊销时间 | 同上 | `tokens[].revokedAt`（可空，未吊销为 null） | |
| 操作 | `POST /admin/mcp/tokens/main/:tokenId/revoke`（新，受控） | 回执 `{ tokenId, revoked: true, revokedAt }` | 吊销；不展示、不回显令牌明文 |

#### 2.4.3 派生令牌台账表

| 列 | 来源接口 | 字段 | 操作 |
|---|---|---|---|
| 派生令牌 ID | `GET /admin/mcp/tokens/derived`（新，只读） | `tokens[].tokenId` | |
| 主令牌 ID | 同上 | `tokens[].mainTokenId` | |
| 用户 | 同上 | `tokens[].userId` | |
| 插件 | 同上 | `tokens[].pluginId`（可空） | |
| 会话 | 同上 | `tokens[].sessionId`（可空） | |
| 服务端 | 同上 | `tokens[].server`（可空） | |
| 允许工具 | 同上 | `tokens[].allowedTools[]` | |
| 签发时间 | 同上 | `tokens[].createdAt` | |
| 过期时间 | 同上 | `tokens[].expiresAt` | |
| 吊销时间 | 同上 | `tokens[].revokedAt`（可空） | |
| 轮换来源 | 同上 | `tokens[].rotatedFrom`（可空） | |
| 操作 | `POST /admin/mcp/tokens/derived/:tokenId/revoke`（新，受控） | 回执 `{ tokenId, revoked: true, revokedAt }` | 吊销 |

## 3. API 缺口清单（本轮在 platform-core 补齐）

鉴权统一：`X-Admin-Token` 比对 `config.audit.adminToken`；空配置 fail-closed 401；常量时间比较（复用既有 `safeTokenEqual` 模式）。除标注“受控”外全部**只读**，不产生写副作用。

| # | 缺口 | 新增接口 | 落地模块 / 文件 | 鉴权头 | 只读/受控 | 新表/迁移 |
|---|---|---|---|---|---|---|
| G-1 | 缺运行时（会话+暖池）只读总览；既有 `/internal/sessions*` 是生命周期写接口，无台账视图 | `GET /admin/runtime/status` | 新 `admin` 模块；复用 `SessionService`（补 `listHandles()` 快照）；调度器状态按 `config.engine.schedulerUrl + schedulerToken` 直连 `GET /v1/status`，static/未配置时降级 `scheduler.configured=false` | `X-Admin-Token` | 只读 | 无 |
| G-2 | 缺对单会话/单槽位的强制回收受控动作 | `POST /admin/runtime/sessions/:sessionId/release`，body `{reason?}` | 同 G-1 模块；经调度器 `POST /v1/release`（幂等，404 视为已回收）；同步摘除本地句柄；落审计 `admin.runtime.force-release` | `X-Admin-Token` | 受控（写） | 无 |
| G-3 | 四库 provider/注册表无“全量列举”管理视图；既有 list 必须带 scopeId 选择器 | `GET /admin/fourlib/overview`：provider 补可选 `listAll()`；注册表补 `listAssistants()/listProjects()` 全量列举；`FourLibService` 暴露只读汇总方法 | `fourlib/provider.ts`、`fourlib/memory-provider.ts`、`fourlib/pg-provider.ts`、`fourlib/ownership.ts`、`fourlib/pg-ownership.ts`、`fourlib/fourlib.service.ts`；新 admin 控制器装配 `FOURLIB_SERVICE` | `X-Admin-Token` | 只读 | 无新表（复用 `fourlib_resources` 与归属表既有结构） |
| G-4 | MCP 绑定只有按会话 `GET /v1/sessions/:sid/bind`（internal），无全量台账 | `GET /admin/mcp/binds` | 复用 `MCP_BIND_STORE` / `BindService`（补只读快照方法，不新增绑定链路） | `X-Admin-Token` | 只读 | 无 |
| G-5 | 主/派生令牌无管理端台账；既有服务仅签发/校验/反查 | `GET /admin/mcp/tokens/main`、`GET /admin/mcp/tokens/derived` | 复用 `MCP_TOKEN_SERVICES.main/derived`：`MainTokenService.list()`、`DerivedTokenService.auditExport()`（既有导出能力，不输出明文） | `X-Admin-Token` | 只读 | 无 |
| G-6 | 缺令牌吊销管理动作 | `POST /admin/mcp/tokens/main/:tokenId/revoke`、`POST /admin/mcp/tokens/derived/:tokenId/revoke` | 复用 `MainTokenService.revoke()` / `DerivedTokenService.revoke()` | `X-Admin-Token` | 受控（写） | 无 |

### 3.1 既有接口直接复用（不新造）

| 用途 | 既有接口 | 鉴权 |
|---|---|---|
| 审计检索（页面二） | `GET /admin/audit/events`（分页 + sessionId/action/actor/resourceType/from/to 过滤） | `X-Admin-Token` |
| 会话绑定单查（内部链路，保留不动） | `GET /v1/sessions/:sid/bind` | `X-Internal-Token`（既有） |
| 会话生命周期（内部链路，保留不动） | `POST /internal/sessions`、`DELETE /internal/sessions/:id`、`POST /internal/sessions/:id/turns` | 既有 internal 鉴权 |
| 健康/门面（不进管理页台账） | `GET /healthz`、`GET /v1/models`、`POST /v1/chat/completions` | 既有 |

## 4. 门户侧落点

### 4.1 服务端代理（portal fork `api/server`）

- 新增路由文件：`api/server/routes/dshAdmin.js`，在 `routes/index.js` 装配到 `/api/dsh-admin`。
- 每个路由前置：`middleware.requireJwtAuth` + `requireCapability(ACCESS_ADMIN)`（既有能力守卫，缺权 403）。
- 上游地址与令牌来自环境变量，不硬编码：
  - `DSH_PLATFORM_BASEURL`（缺省 `http://127.0.0.1:3100`）
  - `DSH_PLATFORM_ADMIN_TOKEN`（与 platform-core `audit.adminToken` 同值；经未跟踪 `.env` / `*.local.env` 注入）
- 代理方法：GET / POST 透传 query 与 JSON body；上游 `X-Admin-Token` 由服务端附加；状态码与 JSON 原样回传；不把上游响应头里的凭据回写浏览器。
- 不新增 npm 依赖；出站请求用 Node 24 全局 `fetch`。

### 4.2 前端（portal fork `client/src`）

- 路由组：`/dsh-admin`（布局 + 四个子页 `runtime / audit / fourlib / mcp`），懒加载。
- 入口：侧栏/导航在 `user.role === 'ADMIN'` 时展示“DSH 管理”；前端隐藏仅辅助，权限以服务端 401/403 为准。
- 数据请求：只调 `/api/dsh-admin/*`；复用既有 react-query、Recoil、Tailwind 与门户组件风格；中文界面；表格可翻页；有空态、错误态、加载态；无外网 CDN/在线字体/SaaS 依赖。
- 三形态（本机 / 云主机 / 局域网）共用一套代码；差异只走配置 overlay + `DSH__*` / 门户 env 注入，不写环境分支、不硬编码 IP/路径。

## 5. 本轮不做（边界）

1. **四库资源只读**：不在管理页新增/编辑/删除 memory/knowledge/rule/param 资源；写入仍走既有会话/网关链路。
2. **令牌不签发**：主令牌签发仍走既有 self-built bind 链流程；本页只做台账查看与吊销。
3. **不做对话内容/历史检索**：会话消息历史属门户会话库范畴，不在本批接口。
4. **不调调度器参数**：池大小、空闲 TTL、扩缩容阈值、忙锁 TTL 不在本页调整。
5. **不直连 MCPHub 远端目录**：插件清单以平台侧绑定台账为准；MCPHub 工具目录不在本页聚合展示。
6. **不修已知缺陷**：`internal DELETE` 关闭会话不自动 release，本轮不修，仅在回执记录；页面“强制回收”为独立受控动作，不依赖该关闭链路。
7. **不上生产内网**：本轮不触碰 `192.168.11.x`（Harbor、发布机等），不部署 k3s。
8. **不做账号/RBAC 管理**：用户、角色、权限配置复用门户既有体系，不在本页新增。
9. **不新增依赖/外网资源**：不引入新 npm 包；前端 build 不依赖外网 CDN、在线字体、SaaS。
10. **不伪造离线数据**：上游未配置/PG 未启用/服务不可达时，页面显式空态或错误态，前端不造假数据、不直连数据库。

## 6. 配置与凭据口径

- platform-core 新增管理端复用 `config.audit.adminToken`（env：`DSH__AUDIT__ADMINTOKEN`）；本地联调值只落在未跟踪文件（`config/*.local.env` / 启动器注入环境），不进 tracked yaml。
- 门户代理新增 `DSH_PLATFORM_BASEURL` / `DSH_PLATFORM_ADMIN_TOKEN`；值经 fork 内被 gitignore 的 `.env` 或 `*.local.env` 注入；tracked 的 `packages/portal/env.phase1.example` 只补注释模板，不含真实值。
- 三形态差异：base + local/test/prod overlay + `DSH__*` 环境变量；代码零环境分支。
