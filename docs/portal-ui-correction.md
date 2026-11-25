# 门户 UI 纠偏 · 差异与结论

> 本文汇总本轮「门户 UI 纠偏」（Agent 预设 / 插件页 / 内置项下线 / 运行形态三态 / 工作区下载 / 配色与品牌）的需求差异、实现结论、证据指针与遗留缺口，供 Owner 复核与验收。
> 接口基线：`docs/portal-ui-correction-contract.md`；对外契约增量：`docs/engine-api-contract.md` 第 8 章。
> 口径：本文只写已落地与已实测结论；未跑通、未验证的项一律如实标注为缺口，不写成已支持。文中地址、令牌、密钥一律以 `${VAR}` 占位，不含真实值。

## 0. 结论摘要

本轮纠偏在门户会话层补齐了 Agent 预设、插件（全局页 + 会话面板）、内置提示词/记忆下线、本地/云主机/对话三态切换、工作区产物下载与品牌统一；平台侧配套交付预设与插件注册表接口并贯通 `session.open`。终态：两棵 worktree 改动均已提交到各自特性分支、**均未 push**；平台 3100 跑修正构建，门户预览实例 3081 可供 Owner 登录验收（账号 `admin@local.dev` / `smoke@local.dev`），既有门户 3080 仍是旧构建；端到端残留与环境受限项见 §9，最终视觉由 Owner 登录后亲看复核。

## 1. 需求差异表

| # | Owner 要求 | 实际交付 | 差异 / 降级与理由 |
|---|---|---|---|
| 1 | 关闭内置「提示词」「记忆」，ADMIN/USER 均不再出现 | yaml 界面开关关闭；Mongo `roles` 权限位幂等置 false；服务端接口对两角色 403 | 机制为 DB 权限位而非 env/config（见 §2）；`bookmarks`/`multiConvo` 一并最小化裁剪，排查未发现连带断掉 DSH 必需路径，无回退项。证据：`_probe/ui-correction/evidence-config-*.json`、`evidence-role-ADMIN/USER.json`、`evidence-legacy-*.json` |
| 2 | Agent 预设走平台侧清单，不启用自带 agents builder | 平台 `/v1/presets`、`/v1/models` 别名、facade→`session.open` 贯通；门户模型选择器预设分区 | 预设清单一期来自 config，不落库；管理侧增改为进程内覆盖层，**重启回落 yaml**（见 §3、§9）。证据：`platform-side.md` §3.1–3.2、§4；`engine-api-contract.md` §8.3、§8.6 |
| 3 | 插件页两者都要：全局独立页 + 会话内面板，可启停落 bind | `/dsh/plugins` 全局页（USER 可见）+ 会话右侧面板；启停走平台 bind 链并写审计 | 全局启停仅 ADMIN；会话内启停受注册表 `sessionToggle`/`authorization` 约束。证据：`portal-side.md` §1.4–1.5；`platform-side.md` §3.6–3.7 |
| 4 | 既有 `/dsh-admin` 四页保留不动 | Runtime/Audit/四库/MCP 四页及其代理未删、未合并、未改动 | 无差异。证据：`portal-side.md` §1.8 |
| 5 | 运行形态三态（本地 / 云主机 / 对话），共用一套代码 | 门户三 custom endpoint + 用户级持久化三态控件 + 三态探活；差异全走环境变量；`runtime.mode.switch` 审计已 live 命中 2 条 | 残留：cloud 在预览环境为演示死端口；对话态完整长连 SSE 未接真实上游复核（见 §5、§9）。证据：`acceptance.md` §2.5.1；`round5-e-mode-*.json`、`round5-e-status.json`、`round5-e-audit-mode-switch.json` |
| 6 | 工作区产物可下载（单文件 / 整包） | 门户代理 + 会话归属校验 + 流式 ZIP；三方 sha256 一致、越权 403、未映射 404；主链路对 3100 正常 | 真实引擎自动归档链路未通（桥接 `afterTurn` 仍为 NOOP）；MinIO 后端未 live 验证；当前清单产物为本地测试 fixture（见 §6）。证据：`portal-workspace-download.md` §4–5；`acceptance.md` §2.5.2 |
| 7 | 品牌配色统一（浅/深两套）、Logo 与产品名 DSH Agent | 9 个品牌资产落地并接入各品牌位；主题模式用户级服务端持久化落地；两套五角色 token 进入运行产物并实测命中锁定表；偏好 PUT→GET→重登 GET 往返一致 | 色板**首轮未写入运行产物**（`data-provider`/`api` dist 只读、worktree 禁止安装），后由 `2a88794e9` 在 worktree 内重建包产物后真正生效；`273d6da64` 修补 1 处文字误用主绿的对比度问题。证据：`portal-theme.md` §2、§5；`acceptance.md` §2.7；`evidence-palette-boot.json`、`evidence-preferences-roundtrip.json` |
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

不带预设（无 `preset_id`、模型为基础模型）时，行为与基线逐字节一致：不写 `preset.apply` 审计，open 入参、上下文装配、patch 合成均沿用原路径。mock 对照：`model=dsh-default` 无预设 → 无 `preset.apply`；未知预设 → 400 `INVALID_PRESET`。终态真链路（3100 + 3081）：门户两轮预设对话 `preset.apply` 命中（mem-98 / mem-114，`source=model`），对照轮（`dsh-default`）无新增 `preset.apply`。证据：`platform-side.md` §4.2；`acceptance.md` §2.3；`round5-c2-audit-preset.apply.json`。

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

终态实测（3100 + 3081，smoke 主体）：`sessions/mine` 返回当前用户句柄；启用前快照 404 空绑定基线；启用 POST 200，`plugins=[agent-memory]`、`patchGeneration` 0→1，派生 token `dt-905445cd29d376c4`；停用后 gen 1→2、`plugins=[]`，记录保留。前轮 `EPERM`（nonce 落盘目录不可写）已由平台侧注入可写 `archive.stateRoot` 修复，本轮 3100 err 日志无 `EPERM`。证据：`acceptance.md` §2.4；`round5-d-mine.json`、`round5-d-step1/2/3-*.json`、`round5-d-audit.json`；`engine-api-contract.md` §8.4.4。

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

终态实测：三态 PUT→GET 逐次回读正确（local→cloud→local，`changed:true`）；两账号各自一条文档、互不串扰；非法 `{mode:"nope"}` → 400 `INVALID_MODE`。证据：`acceptance.md` §2.5.1；`round5-e-mode-cloud.json`、`round5-e-mode-local.json`、`round5-e-mode-readback.json`。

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

终态实测：local `up:true, latencyMs:2`（3100）；cloud `up:false, reason:'上游不可达'`（演示死端口）；direct `up:true, latencyMs:2`（3199 回环桩）。选中形态不可达时红色 alert 条给中文原因与建议。证据：`acceptance.md` §2.5.1；`round5-e-status.json`。

### 5.7 审计口径

形态变化时非阻塞 POST `<platform>/internal/audit/events`（`x-audit-token`，token 取 `DSH_PLATFORM_AUDIT_TOKEN` → 内部令牌 → 管理令牌），事件 `action=runtime.mode.switch`、`scope=user`、`resourceType=runtime-mode`、`payload={from,to}`，actor 取 JWT 邮箱 / 用户名 / id；失败仅 `console.error`，不阻断切换。

终态实测：3100 注入审计 ingestToken 后，`runtime.mode.switch` 已 live 命中 2 条（mem-148 `local→cloud`、mem-149 `cloud→local`，actor=smoke@local.dev）。残留：审计为内存环形缓冲，重启即失；生产 / 非 local 环境须启用 audit.pg 持久化（见 §9）。证据：`acceptance.md` §2.5.1；`round5-e-audit-mode-switch.json`。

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

> 预览环境终态指向（3081 + 3100 + 3199 桩）：local → 3100 平台 facade；cloud → 演示死端口（探活 `up:false`，非真实云主机）；direct → 3199 回环桩，不调用真实大模型。正式部署按上表注入真实 `DSH_CLOUD_*` 与 `DIRECT_*`；预览账号 `admin@local.dev` / `smoke@local.dev`，凭据只在进程环境，不随文档下发。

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
| 重启后旧句柄归属拦截 | 3100 重启后内存句柄回收，旧 sid 回查 `mine` 为空 → 403 `FORBIDDEN`，归属校验行为正确 | `round5-e-workspace-old-session.json` |

> 清单 / 单文件 / ZIP 的 sha256 一致性证据沿用 round3 本地 fixture（`round3-e-workspace-*`）；3100 重启后暂无新落盘产物供 live 复跑清单与下载，待真实引擎归档链路打通后复验。

### 6.4 仍存缺口

| 缺口 | 说明 |
|---|---|
| 真实引擎自动归档链路未通（归档侧待接线） | 下载主链路（代理 / 归属校验 / 流式打包 / 校验）已通；`engine-bridge/src/main.ts` 当前以 `NOOP_ARCHIVE_HOOK` 占位，`afterTurn` 不把产物上传平台归档，模型写出的 `out/` 文件列不出。待段 2 接平台内部端点 / MinIO 真实钩子后，门户代理与面板可直接消费，无需再改门户代码 |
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
- 落地状态：**首轮（b4）hex 色板未写入运行产物**——`default.ts`/`dark.ts` 源码改动不编译进只读 dist，worktree 禁止安装 / `build:packages`，当时界面仍是基线灰 / 青色板；后由 `2a88794e9`（品牌色板落地 + 包产物在 worktree 内重建）把 `data-provider`/`api` 产物在 worktree 内重建后，两套五角色 token 才真正进入运行产物并实测命中锁定表（light/dark `matchesLocked:true`）。`273d6da64` 随后修补 1 处 McpPage 会话 ID 按钮文字误用主绿的对比度问题。主题模式（light/dark/system/两套高对比）服务端持久化已落地：`GET/PUT /api/dsh/preferences`，原生 Mongo 集合 `dsh_user_preferences`；偏好 PUT→GET→重登 GET 往返一致，非法模式 400；服务端是跨浏览器 / 换设备的持久化来源，localStorage 仍作离线缓存。证据：`portal-theme.md` §2、§5；`acceptance.md` §2.7；`evidence-palette-boot.json`、`evidence-theme-probe.json`、`evidence-preferences-roundtrip.json`、`evidence-f-contrast.json`。
- 包产物重建隔离口径：只摘接 worktree 内 Junction 与复制基线 dist，未写主树；根 `node_modules` 与自链接构建期间切指 worktree 包目录，验完还原主树目标（指纹前后一致）。证据：`acceptance.md` §3.1。
- **主题偏好同步幂等，禁止依赖 mutation 对象**：`client/src/Providers/DeploymentTheme.tsx` 的 `PreferencesThemeSync` 以 `lastSentRef` 记住上次已提交的 `themeMode`、`mutateRef` 持有稳定 `mutate` 引用，`useEffect` 依赖只留 `[theme, enabled]`（`useMutation()` 每次渲染返回新对象，整个对象入依赖会让 effect 每渲染必跑，`mutate → 状态更新 → 重渲染 → 再 mutate` 成环，同值被反复 PUT）。首帧 seed 值不回写；PUT 失败只 `console.warn` 一次、保持本地主题、不自动重试。回归口径：空闲 10s `PUT /api/dsh/preferences` = 0，设置内切一次主题恰好 1 次 PUT，刷新后主题保持。同类写法排查见 `_probe/ui-correction/portal-side.md` §10.3。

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
- 运行时终态：3081 登录态 `/api/config` 原文 `appTitle="DSH Agent"`、`interface.prompts=false`（`round5-f-config.json`）。残留：`APP_TITLE` 未配置时服务端回落字面量仍 `LibreChat`（见 §9、§12）。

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

> 口径以 `acceptance.md` round5 终态为准（3100 pid 37344 直连 + 3081 门户代理两条链路原始请求 / 响应）。**通过** = 代码 / 产物 / 接口实证满足验收点；**部分通过** = 主链路已实证闭环，受探针 SSE 早断、引擎 mock 非确定性或平台启动 / 环境限制留有明确残留（原因见各行与 §9）。本机 GUI 自动化不可用，页面视觉呈现由 Owner 在 3081 登录后亲看。

| # | 验收项（Owner 口径） | 终态结论 | 证据位置 / 关键片段 | 残留与后续动作 |
|---|---|---|---|---|
| ① | 内置项关闭：提示词 / 记忆 / 书签 / 多会话 / agents / parameters / presets 对 ADMIN、USER 均不出现 | **通过** | roles 权限位全 false（`evidence-role-ADMIN/USER.json`）；两角色 `GET /api/prompts`、`GET /api/memories` 403（`evidence-legacy-*.json`）；登录态 `startupConfig` 原文 `prompts/bookmarks/multiConvo/presets/agents/parameters=false`、`modelSelect=true`（`round5-f-config.json`） | 侧栏最终视觉由 Owner 亲看 |
| ② | A 全局插件：USER 可见清单、条目来自接口；admin 可全局启停；USER 启停 403；启停有审计 | **通过** | smoke `GET /api/dsh/plugins` 200，含 `agent-memory`（0.1.2）+ `mcp-hub`（`round5-a-plugins-smoke.json`）；admin `globallyEnabled` false→true 翻转（`round5-a-state-false/true.json`）；smoke 启停 403 `FORBIDDEN`（`round5-a-smoke-state-403.json`）；审计 `admin.plugin.state` mem-142(False)/mem-144(True)（`round5-a-audit-admin-state.json`） | 全局开关落内存注册表，进程重启回退默认；持久化落库属平台后续事项（见 §9） |
| ③ | B 预设清单与模型别名：新建会话可选预设；`dsh-preset-general` 在模型清单可见 | **通过** | 门户 `GET /api/dsh/presets` 200，general / model `dsh-default` / modelId `dsh-preset-general`（`round5-b-presets.json`）；门户 `/api/models`「DSH 本地」分组与 3100 `/v1/models` 均含 `dsh-preset-general`（`round5-b-models.json`） | — |
| ④ | C 预设贯通：文本进 → `preset.apply` 审计 → turn 落库 → 对照轮无新增 | **部分通过** | 门户两轮 `preset.apply` 命中 mem-98 / mem-114（actor=user:smoke，`source=model`，`presetId=general`）；对照轮 `dsh-default` 无新增；用户消息非空落库、平台无 `MISSING_INPUT`（`round5-c2-*.json`、`round5-assistant-persistence.json`） | ① 探针 HTTP 收到 SSE 起始信封后即断开，预设轮 turn 被记 `CLIENT_ABORTED`，预设轮助手消息未落库；② 引擎 mock 回复非确定性，部分轮次回 `empty response`（对照轮同样出现，非预设特有）。完整「预设轮助手回复落库」需真实浏览器长连 SSE 或接入真实上游后复核 |
| ⑤ | D 会话内面板启停落 bind：主体对齐 → 映射 → 快照 → 启用 mint → patchGeneration → 审计 | **通过** | `sessions/mine` 返回 smoke 句柄；快照 404 空绑定；启用 POST 200，`plugins=[agent-memory]`、`patchGeneration` 0→1、派生 token `dt-905445cd29d376c4`；审计 `session.plugin-toggle` mem-81 命中，sessionId 一致（`round5-d-*.json`）；前轮 EPERM 已随 `archive.stateRoot` 可写修复消除 | 解绑路径沿用前轮 gen2 清空证据，本轮未重复解绑 |
| ⑥ | E 运行形态三态：切换 / 回读 / 探活 / 切换审计 / 对话态无分配 / UI 收口 / 工作区下载 | **部分通过** | 三态 PUT→GET 逐次回读正确、两账号隔离；探活 local up（3100）、cloud down（演示端口）、direct up（3199 桩）；`runtime.mode.switch` 审计 mem-148 / mem-149 命中；对话态打 3199 桩、一轮用户 + 助手落库，对话轮前后 `session.open` 无对话端点新增；chat 态预设 / 插件 / 管理入口置灰或隐藏（源码断言）（`round5-e-*.json`、`round4-s1-direct-messages.json`） | ① cloud 3198 为探针演示死端口，真实云主机地址走环境变量；② 对话态完整长连 SSE 未在真实上游复核（桩仅证明链路）；③ 置灰 / 隐藏视觉由 Owner 亲看；④ 重启后内存句柄回收，工作区 live 复验需新落盘产物 |
| ⑦ | 工作区下载：产物可见、单文件 / ZIP sha256 与源一致、越权 403、internal token 不下发、归档关闭有中文说明 | **部分通过** | 代理 + 归属校验 + 单文件 / ZIP 三方 sha256 一致（round3 fixture `round3-e-workspace-*`）；越权 403、未映射 404 中文；重启后旧句柄 403 归属拦截（`round5-e-workspace-old-session.json`）；503 `ARCHIVE_UNAVAILABLE` 中文映射（`1bcc27f02`） | 真实引擎自动归档 `afterTurn` 仍 NOOP、MinIO 未 live；当前清单产物为本地测试 fixture；产物时间列暂显「—」、隐藏文件清单可见、ZIP 为 STORE 不压缩（见 §6.4、§9） |
| ⑧ | 配色：浅 / 深两套五角色 token 进产物；偏好往返；文字类对比度复核 | **通过** | 两套五角色进运行产物，light/dark `matchesLocked:true`（`evidence-palette-boot.json`、`evidence-theme-probe.json`）；偏好 PUT→GET→重登 GET 一致，非法模式 400（`evidence-preferences-roundtrip.json`）；1 处文字误用主绿已改 ink token（`273d6da64`，`evidence-f-contrast.json`） | 残留：success 绿 xs 文字白底 2.62:1 未达 4.5:1（语义状态色，建议迁 strong 变体）；上游 Auth 链接沿用基线 `text-accent-primary`；编译 CSS 保留基线 primitive / 旧 teal 兜底（运行时被 inline boot 变量覆盖）；高对比两套保留基线 |
| ⑨ | Logo / DSH Agent：9 资产 SHA256 一致；品牌位 / 标题 / favicon / PWA 接入；LICENSE 与上游署名保留 | **通过** | 9 资产 `match:true`（`evidence-b5-brand.json`）；7 个品牌位 + 窗口标题 + favicon + PWA manifest 接入；`appTitle="DSH Agent"`；LICENSE / 仓库地址 / homepage / 帮助链接 / 诊断上行标识原样保留（`portal-logo.md` §6） | 无字标组合排版、无 favicon.svg/WebP；深 / 浅变体浏览器显隐待 Owner 亲看；`APP_TITLE` 未配置时服务端回落字面量仍 `LibreChat` |
| ⑩ | 工程门禁：client build 通过、平台 tsc 0、相关单测通过、不新增未忽略凭据文件、全程 worktree 分支不 push | **部分通过** | client 生产 build exit 0；平台 `tsc -p tsconfig.build.json` exit 0；新增 / 相关单测全绿；`_probe/`、`.tmp/` 已 gitignore；两分支无 upstream、未 push | client 定向 jest 套件在 worktree Junction 下基线即无法解析（jest-resolve 不跟随 Junction），硬门禁以 vite build 通过为准；基线单测仍断言旧标题 `LibreChat`，正式合入前需同步；平台全量既有失败与 legacy 桩 tsc 报错为基线既有问题，与本次改动无关 |

**终态统计：通过 6 条（①②③⑤⑧⑨）；部分通过 4 条（④⑥⑦⑩）；未通过 0 条。** 另有两项上游 / 环境口径「未通过」单列于 §9：真实引擎自动归档链路、MinIO live 验证。

## 9. 遗留缺口与风险（按影响排序）

| # | 缺口 / 风险 | 影响 | 处置 / 后续 | 是否需 Owner 决策 |
|---|---|---|---|---|
| 1 | **预设轮助手落库未闭环**（C 残留）：探针 SSE 早断 + 引擎 mock 非确定性 | 文本进、预设解析、`preset.apply` 审计命中已实证；但预设轮助手回复未落库（`CLIENT_ABORTED`），部分轮次 mock 回 `empty response`（对照轮同样出现，非预设特有） | 真实浏览器长连 SSE 或接入真实上游后，复核「预设轮助手消息落库」闭环 | 否 |
| 2 | **真实引擎自动归档链路未通 + MinIO 未 live**（归档侧待接线） | 工作区下载主链路（代理 / 归属校验 / 流式 ZIP / 校验）已通；但桥接 `afterTurn` 仍是 NOOP 钩子，模型写出的 `out/` 产物不会自动归档列出；当前清单产物为本地测试 fixture；MinIO 仅代码接口对齐，本机无实例 | 段 2 把真实归档钩子（平台内部端点 / MinIO）注入 `engine-bridge/src/main.ts`；有 MinIO 环境后补一组归档 / 下载用例；门户代理与面板无需再改 | 否（既定段 2 路线），排期需 Owner 确认 |
| 3 | **审计与插件全局开关为内存态，重启即失** | 3100 审计为内存环形缓冲（audit.pg 未启用），重启后事件回收；全局插件开关落内存注册表，重启回退默认；管理侧预设增改同为进程内覆盖层，重启回落 yaml | 生产 / 非 local 环境启用 audit.pg 持久化；预设 / 插件持久化方案另立（口径约束：不新建数据库表、不改 loader 解析语义） | **需 Owner 决策**持久化形态（落库 / 配置回写 / 其他） |
| 4 | **cloud 形态预览为演示死端口** | 探活 `up:false, reason:'上游不可达'`，非真实云主机链路；真实云主机地址未在本机联通验证 | 内网 / 部署环境按 env 注入真实 `DSH_CLOUD_BASEURL` / `DSH_CLOUD_APIKEY` 后探活复核 | 否 |
| 5 | **出站空 content 已定性为探针 bug，产品侧组装无缺陷**（保留结论，避免后续误判） | 旧探针只发 `messages:[{role,content}]`、漏传顶层 `text`；模型字段早期只发顶层 `model`、未走 `model_parameters.model`，导致别名未带到门面。服务端读取契约与门户组装路径正确，**非产品缺陷，门户源码无需改动** | 后续联调报文按标准 compact-convo 形状携带顶层 `text` 与 `model_parameters.model`；勿再回溯为门户组装问题 | 否 |
| 6 | 测试门禁不完整：client 定向 jest 受 Junction 解析限制未跑通；基线单测仍断言旧标题 `LibreChat`；平台全量既有失败与 legacy 桩 tsc 报错为基线既有问题 | 本轮硬门禁为 client build + 平台 build tsc + 新增单测；既有失败与本次改动无关 | 正式合入前在常规安装态跑全量 client 套件；同步更新旧标题断言；平台基线失败另行立项 | 否 |
| 7 | 品牌 / 配色残留：无字标组合排版、无 favicon.svg/WebP；`APP_TITLE` 未配置时服务端回落字面量仍 `LibreChat`；公开页主题切换只进 localStorage；success 绿 xs 文字对比度 2.62:1 未达 4.5:1；上游 Auth 链接沿用基线主色 | 可见品牌位以 `appTitle` / 组件文案为准；高对比两套保留基线；编译 CSS 保留基线 primitive / 旧 teal 兜底（运行时被 inline boot 变量覆盖） | 按需改回落字面量；公开页接入 Context 留后续；状态色迁 strong 变体；落地后取色复核对比度 | 否 |
| 8 | 环境限制：本机 GUI 自动化不可用 | 所有「页面呈现」类验收以接口原始响应、集合文档、产物哈希 / grep、代码断言为准；深 / 浅品牌变体显隐、置灰 / 隐藏视觉未截图自证 | Owner 在 3081 登录后亲看复核 | 否 |
| 9 | 本轮未部署、未打镜像、未访问生产内网；生产为物理隔离 ARM64 麒麟 v10 + k3s | 本文档不构成生产发布步骤；内网只改配置 | 发布动作另行按内网流程执行 | 否 |

## 10. 交付物与回滚

### 10.1 两棵 worktree 与分支

| 侧 | 路径 | 分支 | 基线 |
|---|---|---|---|
| 平台侧 | `D:\DoubaoRepo\wt-ui` | `feat/dsh-ui-correction` | `802932dac7c78ac0242c3351ef709a89ac01f002` |
| 门户侧 | `D:\DoubaoRepo\wt-portal-ui` | `feat/dsh-presets-plugins` | `072f905d7` |

### 10.2 Commit 列表

**平台侧（`feat/dsh-ui-correction`，新→旧，未 push）**

| 短 hash | 完整 hash | 标题 / 要点 |
|---|---|---|
| `753de12` | `753de1217f9dafb1a73e8609f1708c7649131828` | `fix(principal)`：门面主体优先请求体 user，会话与映射按主体归属校验 |
| `c6d537f` | `c6d537fff5045aff687292accfb33e6c941d6bd1` | `docs(ui-correction)`：门户纠偏差异与结论（本文档首版） |
| `f4a90d6` | `f4a90d643439e75df0e293efec94ff9eb2f37d86` | `feat(presets)`：Agent 预设与插件注册表平台侧接口及 session.open/turn 贯通 |

> 本文档终态回填提交为当前 HEAD（hash 以 `git log` 为准，未 push）。

**门户侧（`feat/dsh-presets-plugins`，新→旧，未 push）**

| 序 | 短 hash | 完整 hash | 批次 / 要点 |
|---|---|---|---|
| 1 | `674fd67f1` | `674fd67f1eac9363d2574780fb72359c587b40ba` | acceptance round5 终态回填：空 content 定性探针 bug、D 启用 mint 复验通过，按真实残留改写 |
| 2 | `f6daa03a9` | `f6daa03a9453c33c62855e34bdefd2111ef14a2b` | acceptance 终态轮：3100 直连 + 3081 预览证据并入 |
| 3 | `1bcc27f02` | `1bcc27f02ea11ebcd716ebb02a4f4855c6f0f296` | fix(dsh)：工作区上游错误映射 503 归档暂不可用 + 平台中文 message 透传 |
| 4 | `6ff962624` | `6ff9626248cf6bd48dc814d195b32e50eac8d65a` | acceptance：真联调终验 A~F 证据并入，更正预设 / 插件 / 会话面板过时结论 |
| 5 | `273d6da64` | `273d6da64ff76cf27c782be3b22b478245632c02` | fix(portal)：McpPage 会话 ID 按钮交互文字改用正文 ink token（对比度修补） |
| 6 | `2a88794e9` | `2a88794e9f43e794c63fd27fa8f8061133947217` | feat(portal)：品牌色板落地 + 包产物在 worktree 内重建 |
| 7 | `2fdd925d1` | `2fdd925d1e6363dff16e5a7b99f594a44c41c747` | feat(portal)：主题模式用户级服务端持久化（偏好路由 + 部署层播种 / 回写） |
| 8 | `ffad37c72` | `ffad37c72ab4ecc7bb081728ff60b5e764da1cdd` | feat(portal)：品牌统一为 DSH Agent（资产落地 + 各品牌位与 favicon / PWA 图标） |
| 9 | `e0bb95da6` | `e0bb95da65143d0c72571ac8d75674b045796823` | feat(dsh)：会话工作区产物下载（代理 + 归属校验 + 流式 ZIP） |
| 10 | `4f9417683` | `4f9417683bcf520ef054a803b8aed3ccb3ff4caa` | feat(dsh)：运行形态三态（本地 / 云主机 / 对话）门户切换 |
| 11 | `1fd48e6ab` | `1fd48e6ab1ad1b439623798fa0cf95f71a5bc560` | feat(portal)：插件全局页 / 会话面板与预设入口，下线内置提示词 / 记忆 / 书签 / 多会话 |

> 接替说明：首版文档平台侧仅列 `f4a90d6`，后叠加主体修复 `753de12`；门户侧原「色板落地 commit 待回填」一项，终态由 `2a88794e9` 落地（包产物在 worktree 内重建）。`dist/`、`.tmp/`、`_probe/` 均被 gitignore，不入提交；未改 lockfile，未执行 install。
>
> **未纳入提交的并行产物**：`D:\DoubaoRepo\wt-ui` 工作区另有 `archive/engine` 相关未提交改动与 `nprobe.tmp`，属并行线产物，**未被本次纠偏任何提交包含**，复核提交范围时勿计入。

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

### 10.4 把改动切到运行实例（终态现状）

| 实例 | 端口 | pid | 启动方式 / 参数 | 构建状态 |
|---|---|---|---|---|
| **预览门户（留 Owner 登录）** | **3081** | node **30568**（包装器 pwsh **38484**） | `node api/server/index.js`，`NODE_ENV=production`，cwd 门户 worktree，上游指向 3100 | 跑修正构建；登录态 `appTitle="DSH Agent"`、`interface.prompts=false`；验收账号 `admin@local.dev` / `smoke@local.dev`（凭据只在进程环境） |
| 对话态回环桩 | 3199 | node **16188** | 最小 OpenAI 兼容桩 `stub-direct-3199.mjs` | 仅证明对话态直连链路，**不是真上游**；正式部署注入真实 `DIRECT_BASEURL` / `DIRECT_APIKEY` |
| platform-core | 3100 | node **37344** | `node packages\platform-core\dist\main.js`，cwd 平台 worktree，`DSH_ENV=test`、`adapter=dsh-bridge`，审计内存环形缓冲 | 已用修正构建运行；env 键：`DSH__FACADE__APIKEY`、`DSH__AUDIT__ADMINTOKEN`、`DSH__ENGINE__SCHEDULERTOKEN`、`DSH__AUDIT__INGESTTOKEN`、`DSH__AUDIT__MEMORY__ENABLED`、`DSH__ARCHIVE__STATEROOT`、`DSH__ARCHIVE__WORKSPACEROOT`（值为本地探针注入，不入文档）；`/v1/models`=`dsh-default,dsh-code,dsh-preset-general`；`/v1/plugins`=`agent-memory`+`mcp-hub`；`/v1/presets`=`general` |
| 既有门户（受保护，未动） | 3080 | **8188** | `node api/server/index.js` | **仍是旧构建，未重启、未结束**；要看纠偏效果请用 3081 |
| mongod | 27017 | 28284 | 既有实例（3081 与 3080 同一 mongod） | 未重启 |
| 四库仿真 | 4310 | 8436 | 既有仿真 | 未重启 |
| MCPHub 仿真 | 4320 | 29036 | 既有仿真 | 未重启 |
| 调度器仿真 | 8201 | 24816 | 既有仿真 | 未重启 |
| 旧本机复核实例 3101 | — | 已停止 | 端口已释放，不留孤儿进程 | 终态证据全部改打 3100 |

**永久切换口径（3080 → 修正构建）**：把 3080 的启动 cwd / 产物指向门户 worktree（或将本分支合回主树后重建 `client` 与 `packages/api` / `packages/data-provider`），再重启 3080。脱敏示例（路径以部署环境实际为准，不写死常量）：

```powershell
# 方式一：3080 启动目录切到门户 worktree，产物用该 worktree 构建结果
#   $env:NODE_ENV = 'production'; node api/server/index.js   # cwd 指向门户 worktree

# 方式二：分支合回主树后，在主树重建前端与包产物，再按原方式启动 3080
#   build:packages; client build
```

### 10.5 未 push 事实

两棵 worktree 分支均无 upstream，**本轮未 push**；remote `origin` 为上游镜像（未触碰），`gitee` 未推送。平台 worktree 内未提交的 `archive/engine` 改动与 `nprobe.tmp` 为并行线产物，未纳入提交、未推送。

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

> 总括：本轮所有改动只落在两棵 worktree 特性分支上，**未 push、未部署、未打镜像**；未访问生产内网，未改 lockfile，未执行 install。
