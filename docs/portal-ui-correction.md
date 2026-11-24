# 门户 UI 纠偏 · 差异与结论

> 本文汇总本轮「门户 UI 纠偏」（Agent 预设 / 插件页 / 内置项下线 / 运行形态三态 / 工作区下载 / 配色与品牌）的需求差异、实现结论、证据指针与遗留缺口，供 Owner 复核与验收。
> 接口基线：`docs/portal-ui-correction-contract.md`；对外契约增量：`docs/engine-api-contract.md` 第 8 章。
> 口径：本文只写已落地与已实测结论；未跑通、未验证的项一律如实标注为缺口，不写成已支持。文中地址、令牌、密钥一律以 `${VAR}` 占位，不含真实值。

## 0. 结论摘要

本轮纠偏在门户会话层补齐了 Agent 预设、插件（全局页 + 会话面板）、内置提示词/记忆下线、本地/云主机/对话三态切换、工作区产物下载与品牌统一；平台侧配套交付预设与插件注册表接口并贯通 `session.open`。当前两棵 worktree 改动均已提交到各自特性分支、**均未 push**；修正构建已在 3100 平台实例恢复运行，门户 3080 仍跑旧构建，最终视觉与端到端链路由 Owner 登录后亲看复核。

## 1. 需求差异表

| # | Owner 要求 | 实际交付 | 差异 / 降级与理由 |
|---|---|---|---|
| 1 | 关闭内置「提示词」「记忆」，ADMIN/USER 均不再出现 | yaml 界面开关关闭；Mongo `roles` 权限位幂等置 false；服务端接口对两角色 403 | 机制为 DB 权限位而非 env/config（见 §2）；`bookmarks`/`multiConvo` 一并最小化裁剪，排查未发现连带断掉 DSH 必需路径，无回退项。证据：`_probe/ui-correction/evidence-config-*.json`、`evidence-role-ADMIN/USER.json`、`evidence-legacy-*.json` |
| 2 | Agent 预设走平台侧清单，不启用自带 agents builder | 平台 `/v1/presets`、`/v1/models` 别名、facade→`session.open` 贯通；门户模型选择器预设分区 | 预设清单一期来自 config，不落库；管理侧增改为进程内覆盖层，**重启回落 yaml**（见 §3、§9）。证据：`platform-side.md` §3.1–3.2、§4；`engine-api-contract.md` §8.3、§8.6 |
| 3 | 插件页两者都要：全局独立页 + 会话内面板，可启停落 bind | `/dsh/plugins` 全局页（USER 可见）+ 会话右侧面板；启停走平台 bind 链并写审计 | 全局启停仅 ADMIN；会话内启停受注册表 `sessionToggle`/`authorization` 约束。证据：`portal-side.md` §1.4–1.5；`platform-side.md` §3.6–3.7 |
| 4 | 既有 `/dsh-admin` 四页保留不动 | Runtime/Audit/四库/MCP 四页及其代理未删、未合并、未改动 | 无差异。证据：`portal-side.md` §1.8 |
| 5 | 运行形态三态（本地 / 云主机 / 对话），共用一套代码 | 门户三 custom endpoint + 用户级持久化三态控件 + 三态探活；差异全走环境变量 | 对话模式完整 SSE 往返未在探针端到端回放；审计 `runtime.mode.switch` live 命中受上游 ingestToken 未注入所限（见 §5、§9）。证据：`portal-runtime-mode.md` §3–5 |
| 6 | 工作区产物可下载（单文件 / 整包） | 门户代理 + 会话归属校验 + 流式 ZIP；三方 sha256 一致、越权 403 | 真实引擎自动归档链路未通（桥接钩子仍为 NOOP）；MinIO 后端未 live 验证（见 §6）。证据：`portal-workspace-download.md` §4–5 |
| 7 | 品牌配色统一（浅/深两套）、Logo 与产品名 DSH Agent | 9 个品牌资产落地并接入各品牌位；主题模式用户级服务端持久化落地 | **品牌 hex 色板首轮未写入运行产物**（`data-provider` dist 只读、worktree 禁止安装/`build:packages`），后由单独「色板落地」commit 补齐，**该 commit hash 待回填**（见 §7、§10）；主题偏好往返未复测。证据：`portal-theme.md` §2、§5；`portal-logo.md` §1、§5 |
| 8 | 所有地址、令牌、开关来自配置或环境变量，代码零硬编码 | 地址/密钥全部 `${ENV}` 占位；令牌只在服务端环境变量，不下发浏览器；浏览器可见响应 grep 地址/key 命中 0 | 无差异。证据：`portal-runtime-mode.md` §4 grep 记录；`portal-workspace-download.md` §4 |
| 9 | 构建与测试门禁：client build 通过、平台 tsc 0、相关单测通过、不新增未忽略凭据文件 | client 生产 build exit 0；平台 `tsconfig.build.json` tsc exit 0；新增/相关单测全绿；`_probe/`、`.tmp/` 已 gitignore | client 定向单测受 worktree Junction 下 jest 解析既有环境限制未跑通；平台全量存在基线既有失败 7 例、legacy 测试桩 tsc 报错 34 行，均与本次改动无关（见 §8、§9） |

## 2. 内置项下线（提示词 / 记忆）

### 2.1 机制结论（LibreChat 1.3.19 实证）

**结论：提示词 / 记忆 / 书签 / 多会话的可见性由 Mongo `roles` 集合文档里的 `permissions.<TYPE>.<PERM>` 决定，不是 env/config 开关。**

| 层 | 机制 | 证据指针 |
|---|---|---|
| 客户端 | `useHasAccess` 读 AuthContext 中的 roles（经 `GET /api/roles/:roleName` 拉取）；侧栏条目按权限位渲染：`PROMPTS.USE` → Prompts 手风琴；`MEMORIES.USE/READ` → MemoryPanel；`BOOKMARKS.USE` → BookmarkPanel | `portal-side.md` §2 |
| 服务端 | `/api/prompts/*` 整路由 `checkPromptAccess`；`/api/memories/*` 同一套角色权限二次守卫，拒绝时 `403 {"message":"Forbidden: Insufficient permissions"}` | 同上；证据 `evidence-legacy-admin.json`、`evidence-legacy-smoke.json` |
| 配置层 | `librechat.yaml` 的 `interface.*` 只决定 `startupConfig` 界面开关，不直接删除侧栏入口；侧栏条目只看权限位。因此采用双保险：yaml 关界面开关 + roles 权限位置 false | `portal-side.md` §2；`evidence-config-admin/smoke.json` |

### 2.2 落地脚本

| 项 | 内容 |
|---|---|
| 脚本 | `config/lockdown-builtin-permissions.js`（门户 worktree，新增） |
| 动作 | 对 Mongo `roles` 集合中 `ADMIN`/`USER` 两角色幂等 `$set`：`PROMPTS[USE,CREATE,SHARE,SHARE_PUBLIC]`、`MEMORIES[USE,CREATE,UPDATE,READ,OPT_OUT]`、`BOOKMARKS[USE]`、`MULTI_CONVO[USE]` 置 `false`；其余权限块原样保留；支持 `--dry-run`，`MONGO_URI` 环境变量覆盖 |
| 复现命令 | `node config/lockdown-builtin-permissions.js --dry-run`（预览）→ `node config/lockdown-builtin-permissions.js`（落库） |

### 2.3 对 ADMIN / USER 的实际效果

| 角色 | 权限位实测 | 侧栏 / 接口 |
|---|---|---|
| USER | `PROMPTS` 四位全 `false`；`MEMORIES` 五位全 `false`；`BOOKMARKS.USE=false`；`MULTI_CONVO.USE=false`（`evidence-role-USER.json`） | 无提示词、无记忆、无书签入口；`GET /api/prompts`、`GET /api/memories` 均 403（`evidence-legacy-smoke.json`） |
| ADMIN | 同上四块全 `false`（`evidence-role-ADMIN.json`） | 同样无提示词/记忆入口；两接口 403（`evidence-legacy-admin.json`）；ADMIN 另可见「DSH 管理」 |

> 说明：角色权限走进程内缓存（无 Redis 时每进程独立）；落库后需重启门户实例使缓存生效。代码回滚不会自动还原 DB，恢复方式见 `portal-side.md` §6。

## 3. Agent 预设

### 3.1 数据模型与配置项

配置基底来自 `config/base.yaml` 的 `presets` 段；环境变量注入沿用既有 loader（`DSH__PRESETS__...`；数组/对象按 loader 既有能力，不为此改解析语义）。一期不新增数据库表。

| 字段 | 取值 / 约束 | 说明 |
|---|---|---|
| `presets.enabled` | 布尔，总开关 | false 时 `/v1/presets` 返回空清单，`/v1/models` 只返回基础模型 |
| `presetId` | `[a-z0-9-]{2,32}`，全局唯一 | 预设标识 |
| `name` / `description` | 字符串 | 选择器展示名与说明 |
| `model` | 必须命中 `facade.models` 模型 id | 解析后替换到 open 的 `model` |
| `systemPrompt` | 可空 | 非空时作为会话系统提示最前置段 |
| `tools` | `["*"]` / `[]` / 显式插件工具清单 | 工具白名单，参与收敛（见 §3.5） |
| `fourlibScope` | `platform/assistant/user/project` 子集 | 允许取值的四库作用域组合 |
| `enabled` | 布尔 | 仅 `true` 且总开关开启的预设下发用户侧 |

启动期校验：`presetId` 正则、`model` 命中 facade 模型、`fourlibScope` 子集、`kind`/`authorization` 枚举、数组项非空、id 去重；非法配置启动期拒绝。证据：`platform-side.md` §1.1；`engine-api-contract.md` §8.1。

### 3.2 接口清单

**平台侧（platform-core）**

| 侧 | 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|---|
| 用户侧 | GET | `/v1/presets` | `Authorization: Bearer <facade.apiKey>` | 只读，返回 `enabled:true` 的预设，附 `modelId=dsh-preset-<presetId>` |
| 用户侧 | GET | `/v1/plugins` | 同上 | 插件注册表（含运行时 `globallyEnabled`） |
| 用户侧 | GET | `/v1/models` | 同上 | 基础模型清单后追加预设别名条目 |
| 内部 | GET | `/v1/sessions/mine` | `X-Internal-Token` + `X-DSH-Principal` | 当前主体名下活动会话及绑定摘要 |
| 内部 | GET | `/v1/conversations/:conversationId/session` | `X-Internal-Token` | 会话映射；未知返回 `sessionId:null` |
| 内部 | GET | `/v1/sessions/:sid/plugins` | `X-Internal-Token` | 绑定快照 |
| 内部 | POST | `/v1/sessions/:sid/plugins` | `X-Internal-Token` | 会话内启停，走 bind 链（见 §4） |
| 管理侧 | GET/POST | `/admin/presets` | `X-Admin-Token`，fail-closed | 全量 / 新增（冲突 409） |
| 管理侧 | PUT/DELETE | `/admin/presets/:presetId` | 同上 | 局部更新 / 删除；不存在 404 |
| 管理侧 | POST | `/admin/plugins/:pluginId/state` | 同上 | body `{globallyEnabled}`；状态变化写审计 |

**门户侧代理（`/api/dsh/*`，JWT 守卫；内部令牌只在服务端）**：`GET /api/dsh/presets`、`GET /api/dsh/plugins`、`POST /api/dsh/plugins/:pluginId/state`（JWT+ADMIN）、`GET /api/dsh/sessions/mine`、`GET /api/dsh/conversations/:cid/session`、`GET/POST /api/dsh/sessions/:sid/plugins`。主体身份由服务端按 JWT 注入，前端不传 principal。证据：`portal-side.md` §1.7；`engine-api-contract.md` §8.2–8.5。

### 3.3 解析优先级与别名规则

1. 请求体优先取 `preset_id`（OpenAI 兼容体里的 snake_case 自定义字段）；
2. 未命中再解析 `model`：命中别名 `dsh-preset-<presetId>` → 该预设；
3. 显式指向未知 / 未启用预设：400 `INVALID_PRESET`（`preset_id` 或模型别名同）；解析在响应头刷出之前完成。

别名仅作选择器标识，不下传给引擎；别名场景 SSE 首帧 `model` 字段按 OpenAI 兼容体回显请求别名，引擎 open 入参已解析为预设 `model`（见审计 `payload.model`）。证据：`platform-side.md` §4.1–4.2；`engine-api-contract.md` §8.6.1–8.6.2。

### 3.4 落到 `session.open` 的三个字段

| open 字段 | 取值 | 拼接 / 写入顺序 |
|---|---|---|
| `model` | 替换为预设 `model` | 别名不下传引擎 |
| `systemPrompt` | 预设 `systemPrompt` | 进入 `SessionOpenRequest.systemPrompt`，作为系统提示最前置段 |
| `metadata` | `presetId`、`fourlibScope`、`presetTools`；门户上送的 `conversation_id` 写入 `metadata.conversation_id` | 供会话映射与上下文装配 |

证据：`platform-side.md` §4.1；`engine-api-contract.md` §8.6.3。

### 3.5 工具白名单与四库作用域收敛

| 预设 `tools` | 收敛规则（`withBindPatch` 合成当轮 patch 时） |
|---|---|
| `["*"]` | 不收敛，沿用绑定记录 |
| `[]` | 收敛为空，本轮不带合成 patch |
| 显式清单 | 绑定工具 ∩ 预设白名单；交集为空的插件摘除；越权工具 403 `FORBIDDEN_TOOL` |

四库：`fourlibScope` 透传到四库上下文装配，`withContext` 按作用域过滤视图，只在这些作用域内取值。证据：`platform-side.md` §1.1（`session.service.ts`）；`engine-api-contract.md` §8.6.4–8.6.5。

### 3.6 不带预设的回归基线

不带预设（无 `preset_id`、模型为基础模型）时，行为与基线逐字节一致：不写 `preset.apply` 审计，open 入参、上下文装配、patch 合成均沿用原路径。实测对照：`model=dsh-default` 无预设 → 201，首帧 `dsh-default`，无 `preset.apply`；`preset_id=general` → 审计 `source=body`；`model=dsh-preset-general` → 审计 `source=model`；未知预设 → 400 `INVALID_PRESET`。证据：`platform-side.md` §4.2 对照表。

### 3.7 审计 `preset.apply`

命中预设时落一条 `preset.apply`，payload 含 `presetId` / `model` / `source=body|model` / `fourlibScope` / `tools`，并带 `sessionId`；facade 日志同留一行 `preset.apply presetId=<id> sessionId=<sid> source=<body|model>`。审计样例与错误码见 `engine-api-contract.md` §8.6.7、§8.7。

## 4. 插件页

### 4.1 职责划分

| 页面 | 路由 / 位置 | 职责 | 数据来源 |
|---|---|---|---|
| 全局插件页 | `/dsh/plugins`，独立于 `/dsh-admin`，JWT 守卫，普通用户可进 | 表格展示名称 / 版本 / 能力 / 来源（`dsh-plugin`/`mcp`）/ 全局状态 / 我的会话绑定概览 / 操作；三态：加载中 / 加载失败 / 空态 | 清单 `GET /api/dsh/plugins`；绑定概览 `GET /api/dsh/sessions/mine` |
| 会话内面板 | 右侧面板，仅 `/c/` 路由渲染 | 按当前 `conversationId` 取平台会话；取不到（新会话/未映射）退化为「我的会话」下拉选择作用对象；整包回写启停 | `GET /api/dsh/conversations/:cid/session`、`GET /api/dsh/sessions/mine`、`GET /api/dsh/sessions/:sid/plugins`、`POST /api/dsh/sessions/:sid/plugins` |

证据：`portal-side.md` §1.4–1.5；`evidence-route-_dsh_plugins.json`（路由 200）。

### 4.2 权限口径

| 操作 | 可见 / 可操作角色 | 口径与理由 |
|---|---|---|
| 查看全局插件页 | 任意登录角色（USER / ADMIN） | 插件目录属用户可见信息；页面数据来自接口 |
| 全局启停（`globallyEnabled`） | 仅 ADMIN | 注册表 `authorization=admin`；门户管理路由前置 `requireCapability(ACCESS_ADMIN)`，USER 侧按钮不渲染、显示「仅管理员可操作」；上游未知插件 404 `PLUGIN_NOT_FOUND` |
| 会话内启停 | 注册表 `sessionToggle=true` 的插件；受 `authorization` 与绑定策略约束 | 平台侧 bind 链二次校验：不允许会话内启停 / 已被全局停用 → 403 `FORBIDDEN_POLICY`；工具越权 → 403 `FORBIDDEN_TOOL` |
| 作用对象归属 | 仅自己的会话 | 主体由服务端从 JWT 注入；跨主体访问上游 403 时门户 403 |

实测守卫：未登录 `GET /api/dsh/plugins` → 401；USER `POST /api/dsh/plugins/agent-memory/state` → 403 `FORBIDDEN`（管理路由前置守卫拦截，未到上游）。证据：`portal-side.md` §3.2 `evidence-guards.json`；`engine-api-contract.md` §8.4.4、§8.7。

### 4.3 启停如何落 bind 链与 patchGeneration

1. 面板整包回写 `POST /api/dsh/sessions/:sid/plugins` → 平台 `POST /v1/sessions/:sid/plugins`；
2. 内部一律走 `BindService`：存在性 / 忙锁 / 片段验签 / 派生令牌 / 三级交集 / 审计；平台侧按既有 `mcp/tokens` 铸造主令牌 + 派生令牌，按 `mcp/fragment` 现有实现生成 HMAC 签名片段；明文派生令牌不落绑定记录、不进 patch、不进审计；
3. 语义：`enabled:false` → 从绑定记录移除；`enabled:true` 且未绑定 → 新增 / 续绑；未在请求中的既有绑定保留；`tools` 缺省 = 注册表白名单全集；
4. 每次成功启停 `patchGeneration` 递增，绑定记录下一轮随 `withBindPatch` 合成 patch 生效；成功后绑定记录下推引擎桥（适配器不支持 `bindSession` 时降级空操作，失败不阻断响应）。

实测：启用后 `patchGeneration=1`、plugins 含 `agent-memory`；停用后 `patchGeneration=2`、`plugins=[]`，记录保留。证据：`platform-side.md` §3.6–3.7；`engine-api-contract.md` §8.4.4。

### 4.4 审计

| 事件 | 触发 | payload |
|---|---|---|
| `session.plugin-toggle` | 会话内启停 | `changes`、`patchGeneration`、`plugins` |
| `admin.plugin.state` | 管理侧全局翻转 | 插件状态；payload 标记 `overlay: "memory-restart-revert"` |

证据：`platform-side.md` §3.7、§3.8；`engine-api-contract.md` §8.5.2。

## 5. 运行形态（Owner 重点）

### 5.1 为什么放门户不放桌面壳

三态是门户会话层的后端形态切换：本地电脑 / 云主机 / 局域网远程共用一套门户代码，差异全部走配置（base + local/test/prod overlay，代码零改动）。本轮不做桌面壳、不起独立调度器；桌面壳不在本期范围（见 §12）。证据：`portal-runtime-mode.md` §定位、§2.1。

### 5.2 三态定义

| 形态 | 标签 | 门户 custom endpoint | 上游 | 语义 |
|---|---|---|---|---|
| `local` | 本地 | `DSH 本地` | 本地 platform-core facade（`DSH_LOCAL_BASEURL` / `DSH_LOCAL_APIKEY`） | 走本地 DSH：起会话、分配资源、经引擎适配器；可用预设 / 插件 / 管理能力 |
| `cloud` | 云主机 | `DSH 云主机` | 云主机 platform-core facade（`DSH_CLOUD_BASEURL` / `DSH_CLOUD_APIKEY`） | 走远端 DSH 暖池；能力同 local，仅上游地址不同 |
| `chat` | 对话 | `直连模型` | 直连大模型 API（`DIRECT_BASEURL` / `DIRECT_APIKEY`，key 回退 `DOUBAO_API_KEY`） | 完全绕过 DSH：不起会话、不分配 Pod、不走引擎适配器；不展示预设 / 插件 / DSH 管理入口 |

形态只决定新会话走哪个端点，不改写历史会话落库的 endpoint。证据：`portal-runtime-mode.md` §1。

### 5.3 控件位置

分段控件固定在**输入框正上方**（`<TextareaHeader/>` 之后，单一位置），三项「本地 / 云主机 / 对话」各带状态点（绿可达 / 红不可达 / 灰未配置）；「对话」hover 提示「直连模型，不经 DSH」。证据：`portal-runtime-mode.md` §2.3 `RuntimeModeBar.tsx`。

### 5.4 切换语义

1. **作用范围**：切换只写用户级默认形态，仅对新会话生效；历史会话 endpoint 落库，不在此改写。
2. **新会话落点**：空白会话切换后，会话端点与默认模型一并切到对应形态；`agent_id/assistant_id` 清空。
3. **当前会话不偷改走向**：已有会话点切换只 PUT 默认值，并提示「已设为新会话默认，本会话仍走 XX」（提示 4s 自动消失）；面板标题写清当前作用来源。
4. **持久化与隔离**：形态存原生 Mongo 集合 `dsh_runtime_mode`（`_id=userId`，`mode/updatedAt`），未新增 schema/model；换浏览器 / 重登仍取回上次选择；不同用户各自一条文档，互不串扰。
5. **非法取值**：`PUT /api/dsh/runtime/mode` 校验 ∈ `local/cloud/chat`，非法 400 `INVALID_MODE`。

实测：admin 初始 `{mode:'local', updatedAt:null}`；PUT `chat` → `{mode:'chat', previous:'local', changed:true, updatedAt:<ISO>}`；smoke 用户仍为 `local`，与 admin 隔离。证据：`portal-runtime-mode.md` §4、§4.1。

### 5.5 对话模式的边界

| 项 | 边界 |
|---|---|
| 链路 | chat 直连模型，不起 DSH 会话、不分配 Pod、不走引擎适配器 |
| 隐藏 / 置灰 | 预设分区置灰说明「对话模式直连模型，不启用 DSH 能力（不含 Agent 预设）」；会话插件面板 early-return 置灰；全局插件入口、DSH 管理入口 chat 态 `disabled` + 原因提示，`onClick` 拦截；工作区文件面板置灰；会话内文件侧栏入口不渲染 |
| key 边界 | 出站 baseURL/apiKey 由服务端在 `initializeCustom` 经 `extractEnvVariable` 解析注入；前端只拿模型清单，不接触上游地址与密钥 |
| 未配置兜底 | env 未注入时 yaml 占位仍是未解析 `${...}` 字面量；探活判 `configured:false`；请求时 `initializeCustom` 抛 Missing Base URL / Missing API Key（不影响后端启动） |

### 5.6 可达性探测与中文失败提示

`GET /api/dsh/runtime/status` 用 `Promise.all` 探活三态：local/cloud 探 `<root>/healthz`（剥离 `/v1`），direct 探 `<baseURL>/models`；各返 `{up, configured, latencyMs, reason}`。失败归类与中文原因：

| 归类 | `reason` |
|---|---|
| 未解析 `${...}` 字面量或空地址 | 未配置地址 |
| direct 无 key | 上游 key 未配置 |
| 401/403 | 上游 key 无效 |
| 连接失败 | 上游不可达 |
| 超时 | 上游超时 |
| 其余非 2xx | `HTTP <status>` |

实测：local `up:true, latencyMs:10`；cloud（回环死端口）`up:false, reason:'上游不可达'`；direct `up:true, latencyMs:6`。选中形态不可达时红色 alert 条给中文原因与建议。证据：`portal-runtime-mode.md` §2.2、§4。

### 5.7 审计口径

形态变化时非阻塞 POST `<platform>/internal/audit/events`（`x-audit-token`，token 取 `DSH_PLATFORM_AUDIT_TOKEN` → 内部令牌 → 管理令牌），事件 `action=runtime.mode.switch`、`scope=user`、`resourceType=runtime-mode`、`payload={from,to}`，actor 取 JWT 邮箱 / 用户名 / id；失败仅 `console.error`，不阻断切换。

> 受阻项：当前运行的 3100 实例其 `audit.ingestToken` 为进程内未知值，候选令牌对 `POST /internal/audit/events` 均 401；admin 侧 `runtime.mode.switch` 原始 JSON 未能 live 命中。待探针环境注入正确 `DSH_PLATFORM_AUDIT_TOKEN`（或与平台 ingestToken 对齐）后，可在 `/admin/audit/events?action=runtime.mode.switch` 查到。**未伪造命中记录。** 证据：`portal-runtime-mode.md` §5。

### 5.8 内网部署时三套地址怎么填

> 命令级示例，只用变量名与占位；实际值由部署环境注入，代码与仓库跟踪文件不写死内网 / 外网地址。

```powershell
# 本地 DSH facade
$env:DSH_LOCAL_BASEURL  = '<本地 platform-core 地址>/v1'   # 对应 ${DSH_LOCAL_BASEURL}
$env:DSH_LOCAL_APIKEY   = '<本地门面密钥>'                  # 对应 ${DSH_LOCAL_APIKEY}
# 云主机 DSH facade
$env:DSH_CLOUD_BASEURL  = '<云主机 platform-core 地址>/v1' # 对应 ${DSH_CLOUD_BASEURL}
$env:DSH_CLOUD_APIKEY   = '<云主机门面密钥>'                # 对应 ${DSH_CLOUD_APIKEY}
# 直连大模型（OpenAI 兼容）
$env:DIRECT_BASEURL     = '<模型 API 地址>/v1'             # 对应 ${DIRECT_BASEURL}
$env:DIRECT_APIKEY      = '<模型 API 密钥>'                # 对应 ${DIRECT_APIKEY}；未配置时回退 DOUBAO_API_KEY
```

浏览器可见响应（`/api/config`、`/api/endpoints`）不含 `baseURL/apiKey/secret/上游主机/key 值`；实测对 `/api/config`、`/api/endpoints` grep 地址与 key 命中数为 0。证据：`portal-runtime-mode.md` §4 grep 记录。

## 6. 工作区下载

### 6.1 现状与缺口

| 侧 | 现状 |
|---|---|
| 平台侧 | `internal/workspace` 五路由已在线：`POST archive`、`POST restore`、`POST artifacts`、`GET artifacts/:sessionId`、`GET artifacts/:sessionId/:checksum`，走 internal token；`minio-archive-store.ts` / `local-archive-store.ts` 均实现 `readArtifact` / `listArtifacts` |
| 门户侧（改造前） | DshAdmin RuntimePage 只把 `archiveStatus` 当文字展示，普通用户拿不到云主机 / 本地引擎产出的文件；无下载入口 |

### 6.2 实现

**服务端代理**（`/api/dsh/workspace/*`，JWT 守卫）

| 路由 | 行为 |
|---|---|
| `GET /workspace/artifacts?conversationId=<cid>`（或 `sessionId=<sid>`） | 解析并校验归属后，代理平台 `GET /internal/workspace/artifacts/:sid`，返回 `{artifacts:[{relPath,checksum,size,createdAt?}]}` |
| `GET /workspace/artifacts/:checksum?conversationId=<cid>`（或 `sessionId=<sid>`） | 归属校验 → 清单还原原始文件名 → 流式回传平台字节；`content-disposition` 用 RFC5987 中文文件名 |
| `GET /workspace/zip?conversationId=<cid>`（或 `sessionId=<sid>`） | 归属校验 → 清单逐条拉取、服务端流式打包 ZIP 回传；文件名 `<会话ID>-产物.zip` |

**归属校验**（禁止只凭 sid 拿别人文件）：

1. 优先按 `conversationId` 推导 sid：调平台 `GET /v1/conversations/:cid/session`（internal token + `x-dsh-principal` = JWT 主体）；平台会话映射不按主体过滤，拿到 sid 后必须再查 `GET /v1/sessions/mine` 回查归属；
2. 只传 sid：校验 `SESSION_ID_RE` 后，同样必须出现在我的会话清单里，否则 403；
3. cid 与 sid 同时给出且不一致 → 403；
4. 映射为空 → 404 `NO_SESSION_MAPPED`，中文「当前会话尚未关联 DSH 会话，暂无产物」；
5. 错误映射：上游 401/403 → 门户 403 `FORBIDDEN`；404 → `NOT_FOUND`「产物不存在或已被清理」；503 → `ARCHIVE_UNAVAILABLE`「归档未开启或暂不可用」；其余 → 502 `UPSTREAM_ERROR`。

**流式 ZIP**（`api/server/workspace/zip-store.js`）：未装新依赖，用 Node 内置能力手写 ZIP32 **STORE**（method=0，不压缩）写入器；条目顺序处理，任一时刻只驻留当前条目 Buffer，中央目录只收元数据；路径规范化拒绝绝对路径、`..`、`.`、反斜杠、NUL；跳过隐藏文件 / 目录。

**令牌与直链边界**：internal token 只在服务端环境变量（`DSH_PLATFORM_INTERNAL_TOKEN` → 回退 `DSH_PLATFORM_ADMIN_TOKEN`），绝不下发浏览器；清单下发前剥离存储直链 `ref`（`file://` / `s3://` 等），前端只持有 `relPath/checksum/size`，一律走门户代理，不拼 MinIO / 对象存储直链。证据：`portal-workspace-download.md` §2。

### 6.3 证据

| 验收项 | 结果 | 证据 |
|---|---|---|
| 产物在面板接口可见 | 列出 `out/report.md`(71B)、`out/note.txt`(28B)；响应无 `ref` / 直链 | `evidence-b3-artifacts-after.json` |
| 单文件 sha256 三方一致 | 源文件 = 门户单文件下载 = 平台直取，均 `752400a8…04158b`，71B | `evidence-b3-sha256.json` |
| 整包 ZIP 解出文件 sha256 一致 | ZIP 内 `out/report.md` `752400a8…`、`out/note.txt` `78afb44e…28d0b`，大小一致 | `evidence-b3-sha256.json`；`.tmp/zip-extract/` |
| 换用户同 URL → 403 | smoke 访问该会话清单：403 `FORBIDDEN`「无权访问该会话产物（会话不属于当前用户）」 | `evidence-b3-forbidden-smoke.json` |
| 越权 sid → 403 | admin 直传 `?sessionId=`（未在其 mine 清单时）→ 403；归属建立后放行 | 实测 |
| 未映射会话 → 404 中文 | `?conversationId=nonexistent-cid` → 404 `NO_SESSION_MAPPED` | 实测 |
| 打包跳过隐藏文件 | ZIP 仅含两个普通产物；`out/.secret.md` 未入包 | 实测解压清单 |
| 门户响应无 internal token / 直链 | 清单与 403 响应 grep 内部令牌 / `file://` / `x-internal-token` / `internalToken` 命中数全 0 | 实测 grep |

### 6.4 仍存缺口

| 缺口 | 说明 |
|---|---|
| 真实引擎自动归档链路未通 | `engine-bridge/src/main.ts` 当前以 `NOOP_ARCHIVE_HOOK` 占位，`afterTurn` 不把产物上传平台归档；模型写出的 `out/` 文件列不出。待段 2 接平台内部端点 / MinIO 真实钩子后，门户代理与面板可直接消费，无需再改门户代码 |
| MinIO live 未验 | 两套 store 实现相同接口，门户 HTTP 层对后端类型透明；本机为 local file://，MinIO 路径未在本机 live 验证（无 MinIO 实例） |
| 产物时间列暂显「—」 | 平台清单未回显 `createdAt`；面板类型已预留 `createdAt?`，上游补字段后接通 |
| 清单层不过滤隐藏文件 | 仅打包 ZIP 时跳过隐藏文件；清单层未过滤 |
| ZIP 为 STORE 不压缩 | 覆盖 `out/` 小产物场景；未实现 deflate / 加密 / 数据描述符 |

证据：`portal-workspace-download.md` §5、§7。

## 7. 配色与品牌

### 7.1 两套主题取值表

**浅色（底 `#FFFFFF`）**

| 角色 | 目标色 | RGB 三元组 | 主要覆盖 token |
|---|---|---|---|
| 页面底 | `#FFFFFF` | `255 255 255` | `surface-primary`、`surface-chat`、`surface-dialog`、`surface-menu`、`surface-popover`、`field-fill`、`header-primary`、`surface-fixed`、`surface-tooltip`、`surface-code-body` |
| 次级面板 | `#F3FAF6` | `243 250 246` | `surface-secondary`、`surface-primary-alt`、`surface-card`、`surface-canvas`、`surface-search`、`surface-sidebar`、`surface-code`、`chart-widget-surface`、`header-hover`、`header-button-hover`、`drawer-edge` |
| 正文强调绿 | `#0B6B49` | `11 107 73` | `text-primary`、`dialog-title`、`field-text`、`text-tooltip`、`badge-label`、`shimmer-base` |
| 主色 / 图标绿 | `#12B76A` | `18 183 106` | `accent-primary`、`link`、`link-prose`、`status-success`、`surface-submit`、`surface-submit-hover`（深一档绿） |
| 边框 | `#DCEAE3` | `220 234 227` | `border-light`、`border-control`、`border-menu`、`border-disabled`、`border-medium` |

**深色（底 `#1E1F22`）**

| 角色 | 目标色 | RGB 三元组 | 主要覆盖 token |
|---|---|---|---|
| 页面底 | `#1E1F22` | `30 31 34` | `surface-primary`、`field-fill`、`surface-tooltip` |
| 面板 | `#24262B` | `36 38 43` | `surface-secondary`、`surface-card`、`surface-menu`、`surface-popover`、`surface-search`、`surface-code`、`surface-dialog` |
| 正文蓝 | `#9CC2FF` | `156 194 255` | `text-primary`、`dialog-title`、`field-text`、`text-tooltip`、`badge-label` |
| 主色 / 图标蓝 | `#4C8DFF` | `76 141 255` | `accent-primary`、`link`、`status-info`、`surface-submit` |
| 边框 | `#33363D` | `51 54 61` | `border-light`、`border-control`、`border-menu`、`border-disabled`、`border-medium` |

> 未列入上表的状态色（destructive/warning/info 语义）、灰阶 hover 与禁用态保留基线取值；浅底深绿正文、深底蓝正文的实际对比度需落地后取色器核对 ≥4.5:1，本轮未做量化测量。证据：`portal-theme.md` §3；品牌规范 `_probe/brand/brand-spec.md` §2。

### 7.2 token 映射与覆盖面清单

- 映射落点：`rgb-*` token 在 `packages/data-provider/src/themes/default.ts`（light）/ `dark.ts`（dark）按同名键覆盖；约 200 个 `rgb-*` 键，值为 `"R G B"` 三元组。
- 覆盖面（落地后需逐区域核对「全局统一，不允许聊天区变了管理页还是旧色」）：聊天区 / 消息气泡、侧栏、`/dsh-admin` 四页、`/dsh/plugins`、登录 / 注册 / 2FA / OAuth、空态 / 加载态、代码块 / 行内代码、表格、按钮 / hover。完整区域 → token 角色 → 组件矩阵见 `portal-theme.md` §4。
- 落地状态：**首轮（b4）hex 色板未写入运行产物**（`default.ts`/`dark.ts` 源码改动不编译进只读 dist，worktree 禁止安装 / `build:packages`，当时界面仍是基线灰 / 青色板）；后由单独「色板落地」commit 补齐，**commit hash 待回填**（见 §10）。主题模式（light/dark/system/两套高对比）服务端持久化已落地：`GET/PUT /api/dsh/preferences`，原生 Mongo 集合 `dsh_user_preferences`；服务端是跨浏览器 / 换设备的持久化来源，localStorage 仍作离线缓存。证据：`portal-theme.md` §2、§5。

### 7.3 Logo 资产清单（9 个文件）

资产复制到 `client/public/brand/`，生产构建由 `copyPublicAssets()` 拷入 `dist/brand/`；9 个文件与源目录逐文件 SHA256 一致。

| 文件 | 尺寸 / 格式 | 用途 |
|---|---|---|
| `logo.svg` | 矢量，1024 viewBox，currentColor 单通道 | 后续内嵌 / `var(--brand)` 驱动；未挂 `<img>` |
| `logo-light.svg` | 矢量，1024 viewBox | 浅色主题绿主导（`#12B76A` + `#0B6B49`） |
| `logo-dark.svg` | 矢量，1024 viewBox | 深色主题蓝主导（`#4C8DFF` + `#33363D`） |
| `logo-mono.svg` | 矢量，1024 viewBox，单色深 `#1E1F22` | 印刷 / 水印 / 公文 |
| `logo-mono-white.svg` | 矢量，1024 viewBox，单色反白 | 深底 / 压图 |
| `logo-512.png` | 512×512 透明底 | PWA 512 图标 / 应用商店 / 关于页 |
| `favicon-32.png` | 32×32 透明底 | 浏览器标签 / 书签 |
| `favicon-16.png` | 16×16 透明底 | 地址栏 |
| `apple-touch-180.png` | 180×180 深灰底不透明 `#1E1F22` | iOS / 触屏主屏 |

哈希与体积明细：`evidence-b5-brand.json`（9 条 `sha256` / `size` / `match:true`）。

### 7.4 替换位置与产品名

- 品牌组件 `BrandMark`（memo）：同位置渲染 light / dark 两个变体 `<img>`，后者 `alt=""` + `aria-hidden`；根节点 `.light` 显绿标、`.dark` 显蓝标；默认 alt `DSH Agent`。
- 已接位置：登录 / 注册 / 2FA 页头、OAuth 弹窗页头、渠道回链页、侧栏顶部品牌格、`/dsh-admin` 页头、`/dsh/plugins` 页头、About 对话框品牌行、浏览器标签 / 窗口标题、favicon / 触屏图标、PWA manifest。
- 产品主文案：**DSH Agent**；副标：**DSH 智能体工作台**。manifest `name`/`short_name` = `DSH Agent`，`theme_color` `#12B76A`；`APP_TITLE=DSH Agent` 写入 `.env.example`。
- 证据：`portal-logo.md` §1–§5；`evidence-b5-brand.json` `slots` / `manifest`。
- 运行时注意：探针实例加载的是既有只读 dist，`appTitle` 实测仍回显 `LibreChat`（`evidence-config-smoke.json`）；服务端缺省字面量改动随正式打包流水线生效（见 §7.5、§9）。

### 7.5 法务保留清单（LICENSE / 版权 / 上游链接未改）

LibreChat 为 MIT，可改名换标，但以下上游归属与许可原样保留，未删、未改、未指向假地址：

| 类别 | 原位置 | 处置 |
|---|---|---|
| LICENSE / 版权声明 | 仓库根 `LICENSE`（MIT License / Copyright (c) 2026 LibreChat） | 原样保留 |
| 包元数据 · 仓库地址 | `client/package.json`、根 `package.json`：`repository.url`、issues 链接 | 保留未改 |
| 包元数据 · 上游主页 | `client/package.json` / 根 `package.json` `homepage = https://librechat.ai` | 保留未改 |
| 环境变量 · 上游帮助链接 | `.env.example` `HELP_AND_FAQ_URL=https://librechat.ai` | 保留未改 |
| About 诊断上行标识 | `About.tsx` 诊断 blob 首行 `LibreChat version: <version>` | 保留（上游版本排查用） |
| 服务端缺省产品名字面量 | `AuthService.js`、`UserController.js`、`TwoFactorController.js`、`routes/config.js` 中 `APP_TITLE || 'LibreChat'` | 代码缺省字面量保留；实际展示名由 `APP_TITLE` 环境变量覆盖 |
| MCP 桥接客户端标识 | `useAppBridge.ts` `{ name: 'LibreChat', version: '1.0.0' }` | 保留（MCP 握手客户端名，非可见品牌） |
| i18n 文案中的上游名 | `client/src/locales/*/translation.json` 多处表述 | 保留未改；可见品牌位以 `appTitle` / 组件文案为准 |
| 旧 `public/assets/` 上游图标 | 旧 logo / favicon / apple-touch / icon-192 / maskable 等 | 文件保留未删；仅页面引用切到 `/brand/` |

证据：`portal-logo.md` §6。

## 8. 验收矩阵

> **待补齐（`acceptance.md` 生成后回填）**：验收汇总表 `D:\DoubaoRepo\wt-portal-ui\_probe\ui-correction\acceptance.md` 本轮尚未生成。下表为依据两侧回执与证据文件整理的**初稿**，状态与证据指针待汇总表生成后逐条复核回填；最终视觉结论以 Owner 登录亲看为准（本机 GUI 自动化不可用，未以截图自证）。

| # | Owner 验收点 | 初稿状态 | 证据位置 / 接口原始响应片段 | 未通过 / 受限原因与后续动作 |
|---|---|---|---|---|
| ① | admin@local.dev 登录：侧栏无提示词、无记忆，有 DSH 管理、有插件入口；smoke@local.dev 登录：有插件入口，看不到 DSH 管理 / 提示词 / 记忆 | 部分通过 | `evidence-role-ADMIN/USER.json`（四块权限位全 false）；`evidence-legacy-admin/smoke.json`（两接口 403）；`useUnifiedSidebarLinks.ts`（入口可见性代码） | 侧栏最终呈现未经浏览器截图自证；需 Owner 亲看。admin/smoke 守卫回归见 `evidence-guards.json` |
| ② | 全局插件页对 USER 可见、数据来自接口、启停有状态或审计证据 | 部分通过 | 页面 `PluginsPage.tsx`；代理 `/api/dsh/plugins`；路由 200 `evidence-route-_dsh_plugins.json`；平台侧启停审计 `session.plugin-toggle`（`platform-side.md` §3.7） | 探针 3081 取证时上游平台接口尚未实现（当时 404）；平台接口后于 `f4a90d6` 落地并有 mock 证据，门户代理透传就绪。端到端联调需在修正构建上重跑 |
| ③ | 新建会话可选预设、请求带预设标识、不带时行为不变 | 部分通过 | 门户 `PresetSection.tsx`、`EndpointModelItem.tsx`；平台侧对照 `platform-side.md` §4.2（body / model / 无预设 / 未知 400）；审计 `preset.apply` | 端到端（门户选择器 → facade → open）未在探针回放；无预设回归基线由平台侧 mock 用例覆盖 |
| ④ | 会话内面板启停落 bind 且审计可查 | 部分通过 | 面板 `SessionPluginsPanel.tsx`；代理 `POST /api/dsh/sessions/:sid/plugins`；平台 bind 链 `patchGeneration` 1→2 与审计 `session.plugin-toggle`（`platform-side.md` §3.7） | 同 ②，联调待修正构建重跑；审计 live 命中受 ingestToken 未注入所限（见 §5.7） |
| ⑤ | `startupConfig` 里 `interface.prompts===false`、memories 对 USER 为 false / 缺省 | 通过 | `evidence-config-smoke/admin.json`（`interface.prompts/bookmarks/multiConvo/presets/parameters/agents=false`，`modelSelect=true`）；`evidence-role-USER.json`（`MEMORIES` 五位全 false） | — |
| ⑥ | 输入框上下方有三态分段控件；切「对话」后新会话出模型回复且 DSH 无 allocate/release，插件 / 预设被隐藏或置灰；切「本地 / 云主机」分别打到对应 facade；直连模式浏览器拿不到 key；切换后换浏览器 / 重登仍是上次选择；当前会话点切换不偷改走向且有中文提示；三套地址只在环境变量、grep 内网 / 外网地址命中 0 | 部分通过 | 控件 `RuntimeModeBar.tsx`；模式持久化 `evidence-b2-mode-admin/smoke.json`；探活 `evidence-b2-status-admin/smoke.json`；端点清单 `evidence-b2-endpoints.json`；grep 命中 0（`portal-runtime-mode.md` §4） | chat 完整 ask SSE 往返未在探针端到端回放；`runtime.mode.switch` 审计 live 命中受阻；视觉呈现待 Owner 亲看；「DSH 无 allocate/release」需在真实引擎链路复核 |
| ⑦ | 工作区下载：产物可见、单文件与 zip 的 sha256 与源一致、越权 403、internal token 不在浏览器、归档关闭有中文说明 | 部分通过 | `evidence-b3-artifacts-after.json`、`evidence-b3-sha256.json`、`evidence-b3-forbidden-smoke.json`；错误映射 `upstreamWorkspaceError()` | 真实引擎自动归档链路未通（NOOP 钩子）；MinIO 未 live 验证；归档关闭中文说明已覆盖 503 映射，未在真实关闭态回放 |
| ⑧ | client build 通过、平台 tsc 0、相关单测通过、不新增未 gitignore 的凭据文件、全程 worktree 分支不 push | 部分通过 | client build exit 0（`build-client*.log`）；平台 `tsc -p tsconfig.build.json` exit 0；新增 / 相关单测 7 文件 100 用例全绿（`platform-side.md` §5.1）；`_probe/`、`.tmp/` 已 gitignore；两分支无 upstream、未 push | client 定向单测受 worktree Junction 下 jest 解析既有环境限制未跑通；平台全量既有失败 7 例、legacy 测试桩 tsc 报错 34 行均为基线既有问题，与本次改动无关 |

**初稿统计：通过 1 条（⑤）；部分通过 7 条（①②③④⑥⑦⑧）；未通过 0 条。** 统计口径随 `acceptance.md` 回填后复核。

## 9. 遗留缺口与风险（按影响排序）

| # | 缺口 / 风险 | 影响 | 处置 / 后续 | 是否需 Owner 决策 |
|---|---|---|---|---|
| 1 | 真实引擎自动归档链路未通：桥接钩子仍为 NOOP，引擎 / 调度器本地探针不可达 | 模型在会话 `out/` 写出的产物当前无法经平台归档列出，工作区下载只能消费探针造入的产物 | 段 2 把真实归档钩子（平台内部端点 / MinIO）注入 `engine-bridge/src/main.ts`；门户代理与面板无需再改 | 否（既定段 2 路线），排期需 Owner 确认 |
| 2 | 平台接口落地后，门户 ↔ 平台全链路未在修正构建上重跑 | 预设清单 / 插件启停 / 工作区下载的端到端行为停留在「代理透传就绪 + 平台 mock 证据」状态 | 在 3100 修正构建 + 3080 重打构建后，按 §8 矩阵逐条联调复核 | 否 |
| 3 | 品牌 hex 色板运行产物落地待回填 commit；偏好持久化 live 往返未复测；对比度未量化 | 当前界面取色与跨浏览器主题往返需下一轮探针 + 浏览器复核 | 色板 commit hash 回填 §10；补一次 `GET/PUT /api/dsh/preferences` 真实往返；落地后取色核对 ≥4.5:1 | 色板落地路径（运行时 `interface.theme` 注入 vs 改 `default.ts`/`dark.ts` 后 `build:packages`）**需 Owner 决策** |
| 4 | 审计 ingest live 命中受阻：探针环境未注入正确 ingestToken，`runtime.mode.switch` 等事件未能在 `/admin/audit/events` 查到 | 审计链路代码路径就绪，但本轮无 live 命中记录（未伪造） | 注入对齐的 `DSH_PLATFORM_AUDIT_TOKEN` 后复核 `runtime.mode.switch`、`session.plugin-toggle`、`preset.apply` | 否 |
| 5 | MinIO 后端未 live 验证 | 对象存储路径仅有代码接口对齐，无本机实例验证 | 有 MinIO 环境后补一组归档 / 下载用例 | 否 |
| 6 | 测试门禁不完整：client 定向单测受 Junction 解析限制未跑通；平台全量既有失败 7 例、legacy 桩 tsc 报错 34 行 | 本轮硬门禁为 client build + 平台 build tsc + 新增单测；既有失败与本次改动无关但需知悉 | 正式合入前在常规安装态跑全量 client 套件；平台基线失败另行立项 | 否 |
| 7 | 管理侧预设 / 插件为进程内覆盖层，重启回落 yaml | 管理界面增改不持久化，重启后回到配置基线 | 持久化方案需另立；口径约束：不新建数据库表、不改 loader 解析语义 | **需 Owner 决策**持久化形态（落库 / 配置回写 / 其他） |
| 8 | 服务端缺省产品名字面量仍 `LibreChat`；基线单测断言旧标题；公开页主题切换不回写服务端 | `APP_TITLE` 未配置时回落旧名；旧断言待更新；公开页主题只进 localStorage | 正式打包前更新 5 个基线测试断言；按需改回落字面量；公开页接入 Context 留后续 | 否 |
| 9 | chat 直连完整 SSE 往返未在探针端到端回放 | 仅探活证明服务端能带 Bearer key 到达上游 `/models` 并 200；出站 body / 流式回复沿用既有 custom endpoint 机制 | 下一轮以回环桩回放完整 ask SSE | 否 |
| 10 | 本轮未部署、未打镜像、未访问生产内网；生产为物理隔离 ARM64 麒麟 v10 + k3s | 本文档不构成生产发布步骤；内网只改配置 | 发布动作另行按内网流程执行 | 否 |

## 10. 交付物与回滚

### 10.1 两棵 worktree 与分支

| 侧 | 路径 | 分支 | 基线 |
|---|---|---|---|
| 平台侧 | `D:\DoubaoRepo\wt-ui` | `feat/dsh-ui-correction` | `802932dac7c78ac0242c3351ef709a89ac01f002` |
| 门户侧 | `D:\DoubaoRepo\wt-portal-ui` | `feat/dsh-presets-plugins` | `072f905d7` |

### 10.2 Commit 列表

**平台侧（1 个，未 push）**

| 短 hash | 完整 hash | 标题 |
|---|---|---|
| `f4a90d6` | `f4a90d643439e75df0e293efec94ff9eb2f37d86` | `feat(presets): Agent 预设与插件注册表平台侧接口及 session.open/turn 贯通` |

**门户侧（5 个已提交 + 1 个待回填，未 push）**

| 序 | 短 hash | 批次 | 标题 / 要点 |
|---|---|---|---|
| 1 | `1fd48e6ab` | b1 | DSH 插件全局页 / 会话面板与预设入口，下线内置提示词 / 记忆 / 书签 / 多会话 |
| 2 | `4f9417683` | b2 | 运行形态三态（本地 / 云主机 / 对话）门户切换 |
| 3 | `e0bb95da6` | b3 | 会话工作区产物下载（代理 + 归属校验 + 流式 ZIP） |
| 4 | `ffad37c72` | b5 | 品牌统一为 DSH Agent（资产落地 + 登录 / 侧栏 / 管理 / 插件 / About 页头与 favicon / PWA 图标） |
| 5 | `2fdd925d1` | b4 | 主题模式用户级服务端持久化（偏好路由 + 部署层播种 / 回写） |
| 6 | **待回填** | 色板落地 | 两套品牌 hex 色板写入运行产物；commit hash 由并行线生成后回填本节 |

> 门户侧完整 hash：`1fd48e6ab1ad1b439623798fa0cf95f71a5bc560`；其余批次以短 hash 为准，可用 `git log` 复核。`dist/`、`.tmp/`、`_probe/` 均被 gitignore，不入提交；未改 lockfile，未执行 install。

### 10.3 回滚方式

**平台侧**（在 `D:\DoubaoRepo\wt-ui` worktree 内执行，不影响主工作区）：

```powershell
# 软回退到基线，保留工作区改动便于复核
git -C D:\DoubaoRepo\wt-ui reset 802932dac7c78ac0242c3351ef709a89ac01f002

# 彻底丢弃本次改动（含未跟踪新文件目录，先确认无保留价值）
git -C D:\DoubaoRepo\wt-ui reset --hard 802932dac7c78ac0242c3351ef709a89ac01f002
git -C D:\DoubaoRepo\wt-ui clean -fd packages/platform-core/src/presets `
  packages/platform-core/src/facade/facade.preset.test.ts `
  packages/platform-core/src/session/session.preset-profile.test.ts
```

**门户侧**（在 worktree 内执行）：

```powershell
# 回到基线（未跟踪的探针产物保留在 _probe/、.tmp/，已被 gitignore）
git -C D:\DoubaoRepo\wt-portal-ui reset --hard 072f905d7

# 或仅回滚单个文件
git -C D:\DoubaoRepo\wt-portal-ui checkout 072f905d7 -- <path>
```

**权限库回滚（代码回滚不会自动还原 DB）**：`lockdown-builtin-permissions.js` 已对共享 Mongo `roles` 集合落库；恢复默认需将 `PROMPTS.USE/CREATE/SHARE/SHARE_PUBLIC`、`MEMORIES.USE/CREATE/UPDATE/READ/OPT_OUT`、`BOOKMARKS.USE`、`MULTI_CONVO.USE`（ADMIN/USER 两角色）改回 `true`（默认值见 `packages/data-provider/src/roles.ts`），随后重启门户实例使进程内角色缓存失效。

### 10.4 把改动切到运行实例（现状）

| 实例 | 端口 | pid | 启动方式 / 参数 | 构建状态 |
|---|---|---|---|---|
| 门户 LibreChat | 3080 | 8188 | `node api/server/index.js` | **仍跑旧构建，未重启**；本次门户改动未在该实例生效 |
| platform-core | 3100 | 37548 | `node packages/platform-core/dist/main.js`，`DSH_ENV=test`、`adapter=dsh-bridge` | 已用修正构建恢复运行 |
| mongod | 27017 | 28284 | 既有实例 | 未重启 |
| 四库仿真 | 4310 | 8436 | 既有仿真 | 未重启 |
| MCPHub 仿真 | 4320 | 29036 | 既有仿真 | 未重启 |
| 调度器仿真 | 8201 | 24816 | 既有仿真 | 未重启 |

探针实例 3081（门户）与 3199（直连桩）验完均已停止。切换门户改动到运行实例需：正式打包（`build:packages` / client build）后重启 3080；平台侧 3100 已加载修正构建。

### 10.5 未 push 事实

两棵 worktree 分支均无 upstream，**本轮未 push**；remote `origin` 为上游镜像（未触碰），`gitee` 未推送。证据：`git status` / `git log`（两 worktree 均干净）。

## 11. 内网部署指南（简版）

> 本节仅为配置与自检口径；本轮不涉及生产发布步骤。环境差异全走配置（base + local/test/prod overlay，代码零改动）；内网只改配置，连四库 / MCPHub 的联通性在内网完成。

### 11.1 配置项与注入方式

| 配置项 | 环境变量 | 用途 | 缺省 / 失败行为 |
|---|---|---|---|
| 门面密钥 | `DSH_FACADE_APIKEY` | 门户代理调用平台只读 / 对话接口的 Bearer 凭据 | 空配置 fail-closed，上游 401 |
| 内部令牌 | `DSH_PLATFORM_INTERNAL_TOKEN`（回退 `DSH_PLATFORM_ADMIN_TOKEN`） | 会话绑定 / 工作区等内部端点鉴权 | 仍空则门户 503 fail-closed |
| 管理令牌 | `DSH_PLATFORM_ADMIN_TOKEN` | 管理侧预设 / 插件状态翻转 | 空配置 401 |
| 审计令牌 | `DSH_PLATFORM_AUDIT_TOKEN`（回退内部令牌 → 管理令牌） | 审计事件上报 `/internal/audit/events` | 上报失败仅日志，不阻断切换 |
| HMAC 片段密钥 | `DSH__MCP__FRAGMENT__HMACSECRET` | 绑定签名片段 | 平台侧既有口径 |
| 平台基址 | `DSH_PLATFORM_BASEURL` | 门户代理上游根地址 | 未配置 → 503 |
| 本地 DSH | `DSH_LOCAL_BASEURL` / `DSH_LOCAL_APIKEY` | local 态 facade | 未配置探活 `configured:false` |
| 云主机 DSH | `DSH_CLOUD_BASEURL` / `DSH_CLOUD_APIKEY` | cloud 态 facade | 同上 |
| 直连模型 | `DIRECT_BASEURL` / `DIRECT_APIKEY`（回退 `DOUBAO_API_KEY`） | chat 态直连上游 | 无 key → `上游 key 未配置` |
| 超时 | `DSH_PLATFORM_TIMEOUT_MS` | 门户代理上游超时，默认 10000ms | — |

平台侧对应凭据：`facade.apiKey`、`archive.internalToken`、`audit.adminToken`、审计 ingestToken；三套凭据分离，不复用。证据：`engine-api-contract.md` §8.2；`portal-side.md` §1.7；`portal-runtime-mode.md` §2.2、§4.2。

### 11.2 必填守卫

- 门面 / 内部 / 管理 / 审计四组令牌任一缺失，对应接口 fail-closed（401 / 503），不允许匿名放行；
- 三套 baseURL 未注入时 yaml 为未解析 `${...}` 字面量，探活判 `configured:false`，请求时抛 Missing Base URL / Missing API Key，不影响后端启动；
- 仓库跟踪文件只保留回环默认值占位，不写死内网 / 外网地址；部署前 grep 确认无真实地址 / 令牌入库。

### 11.3 发布前自检命令

```powershell
# 服务端语法
node --check api/server/routes/dsh.js
node --check api/server/workspace/zip-store.js

# 前端生产构建（cwd=client；TMP/TEMP 指向 .tmp）
node <vite>/bin/vite.js build

# 平台类型检查（排除测试桩）
tsc -p tsconfig.build.json

# 定向单测（常规安装态；worktree Junction 下 jest 解析受限）
# 平台：vitest 跑 src/presets/**、facade.preset、session.preset-profile

# 凭据 / 地址泄露自检（命中数应为 0）
# grep 仓库跟踪文件：baseURL / apiKey / secret / 内网网段 / 上游主机名
```

## 12. 本次未做 / 明确不做

| 项 | 说明 |
|---|---|
| LibreChat agents builder | 未启用；`interface.agents=false`，Agent 能力走平台侧预设，不接入自带 agents 构建器 |
| 预设 / 插件落库 | 一期清单来自 config（yaml + `DSH__*` 注入）；管理侧增改为进程内覆盖层，不新建数据库表、不改 loader 语义 |
| MinIO / 对象存储直链下发 | 前端只持 `relPath/checksum/size`，一律走门户代理；清单剥离 `ref` 直链，不拼对象存储直链 |
| MCPHub 目录动态拉取 | 本期注册表来自配置；目录动态拉取属内网联调项，未做 |
| 桌面壳 | 三态切换放在门户会话层；桌面壳不在本期范围 |
| 真机桥 / PG 审计持久化链路 | 本地 smoke 为 mock 适配器 + 内存审计；真机证据沿用既有章节结论，本轮未覆盖 |
| 生产部署 / 打镜像 / 访问生产内网 | 本轮未部署、未打镜像、未访问生产内网主机（地址见部署清单占位 `${INTRANET_PROD_HOST}`）；生产物理隔离 ARM64 环境的发布另行按内网流程执行 |
| 上游 LICENSE / 署名 / 链接 | 按法务保守口径全部保留，未删未改（见 §7.5） |
| 字标组合排版 / favicon.svg / WebP | 品牌线未出横纵向图文组合；无字标、无 favicon.svg / WebP；导航与页头按「文字 + 徽标并排」处理 |
| ZIP 压缩 / 加密 | 手写 ZIP32 STORE（不压缩）；未实现 deflate、加密、数据描述符 |
| 公开页主题回写 | 登录 / 注册 / 分享等公开路由无 JWT，其主题切换只进 localStorage；登录后由偏好同步接管 |
