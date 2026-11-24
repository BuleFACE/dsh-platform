# 门户 UI 纠偏 · 接口契约冻结稿（Agent 预设 / 插件页 / 关闭内置项）

> 本文件是本次纠偏的**唯一接口基线**。门户侧（LibreChat fork）与平台侧（platform-core）各自实现，
> 任何字段变更必须先改本文件再改代码。归属：`docs/portal-ui-correction.md`（差异与结论）在收口时汇总引用本文。

## 0. 背景与已定口径

- 关闭 LibreChat 内置「提示词（Prompts）」与「记忆（Memories）」，两者对 ADMIN / USER 都不再出现。
- Agent 预设走**平台侧预设清单**（platform-core 提供），**不启用** LibreChat 自带 `agents:true` builder。
- 插件页**两者都要**：全局独立页 `/dsh/plugins`（普通用户可见）+ 会话内右侧面板（可启停，落 bind）。
- 既有 `/dsh-admin` 四页（运行时 / 审计 / 四库 / MCP 绑定）**保留不动**。
- 所有地址、令牌、开关全部来自配置或环境变量，代码零硬编码。

## 1. 配置模型（platform-core，`config/base.yaml` 增量）

```yaml
presets:
  # 总开关：关闭时 /v1/presets 返回空清单，/v1/models 只返回基础模型
  enabled: true
  list:
    - presetId: general            # [a-z0-9-]{2,32}，全局唯一
      name: 通用助手
      description: 通用问答与写作
      model: dsh-default           # 必须命中 facade.models 里的模型 id
      systemPrompt: ""             # 可空；非空时作为会话系统提示最前置段
      tools: ["*"]                 # 插件 id 白名单；"*"=不限；[]=不带任何插件工具
      fourlibScope: [platform, assistant, user, project]  # 允许四库作用域组合
      enabled: true

plugins:
  registry:
    - pluginId: agent-memory
      name: 记忆与反思
      version: "0.1.2"
      kind: dsh-plugin             # dsh-plugin | mcp
      description: 会话记忆写入、检索与反思
      capabilities: [memory.write, memory.recall, reflection]
      tools: [memory.write, memory.recall, reflection]
      globallyEnabled: true
      authorization: admin         # admin=仅管理员可全局启停；user=用户可对自己的会话启停
      sessionToggle: true          # 是否允许会话内启停
    - pluginId: mcp-hub
      name: MCP 工具枢纽
      version: "0.2.0"
      kind: mcp
      description: 经 MCPHub 暴露的外部工具集
      capabilities: [tool.call]
      tools: []
      globallyEnabled: true
      authorization: admin
      sessionToggle: true
```

环境变量注入规则沿用既有 loader：`DSH__PRESETS__...` / `DSH__PLUGINS__...`（数组/对象按现有 loader 的既有能力，
不支持则只在 yaml 层生效，不得为此改 loader 解析语义）。一期**不新增数据库表**。

## 2. 平台侧接口（platform-core，均不改既有路由语义）

### 2.1 用户侧（门户服务端代理调用）

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/v1/presets` | `Authorization: Bearer <facade.apiKey>` | 只读，返回 `enabled:true` 的预设 |
| GET | `/v1/plugins` | 同上 | 只读，返回插件注册表（含运行时 `globallyEnabled`） |
| GET | `/v1/sessions/mine` | `X-Internal-Token` + `X-DSH-Principal: <userId>` | 当前主体名下活动会话及绑定摘要 |
| GET | `/v1/conversations/:conversationId/session` | `X-Internal-Token` | 会话映射（`{sessionId\|null, plugins}`）；未知返回 `sessionId:null` |
| GET | `/v1/sessions/:sid/plugins` | `X-Internal-Token` | 绑定快照（`{sessionId, principal, patchGeneration, plugins}`） |
| POST | `/v1/sessions/:sid/plugins` | `X-Internal-Token` | 会话内启停；**内部走 BindService.bind**，由平台侧自行铸造派生令牌+签名片段 |
| GET | `/v1/models` | `Authorization: Bearer <facade.apiKey>` | **必须补**：承载预设别名 |

`GET /v1/presets` 响应：

```json
{ "presets": [ { "presetId": "general", "name": "通用助手", "description": "通用问答与写作",
  "model": "dsh-default", "modelId": "dsh-preset-general", "tools": ["*"],
  "fourlibScope": ["platform","assistant","user","project"], "enabled": true } ] }
```

`modelId` 规则：`dsh-preset-<presetId>`（作为 LibreChat 模型选择器的条目 id；不含 `:` 等需转义字符）。

`POST /v1/sessions/:sid/plugins` 请求：

```json
{ "principal": "u-123", "plugins": [ { "pluginId": "agent-memory", "enabled": false },
                                     { "pluginId": "mcp-hub", "enabled": true, "tools": ["search"] } ] }
```

响应 = 绑定记录 + `patchGeneration`。语义：
- `enabled:false` → 从绑定记录移除该插件；
- `enabled:true` 且未绑定 → 新增绑定（平台侧按令牌服务铸造派生令牌，签名片段按 `mcp/fragment` 现有实现生成）；
- `tools` 缺省 = 该插件白名单全集；
- 无在途 turn 与有在途 turn 都允许，`patchGeneration` 递增即证明"下一轮生效"；
- 错误码沿用 bind 链既有 `INVALID_* / FORBIDDEN_* / SESSION_NOT_FOUND / SESSION_BUSY`。
- **必须**写审计（`bind` 变更事件），以便"审计可查"。

### 2.2 管理侧（沿用 `X-Admin-Token` + `assertAdminToken`，fail-closed）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/admin/presets` | 全量预设（含 disabled） |
| POST | `/admin/presets` | 新增；`presetId` 冲突 409 |
| PUT | `/admin/presets/:presetId` | 局部更新；不存在 404 |
| DELETE | `/admin/presets/:presetId` | 删除；不存在 404 |
| POST | `/admin/plugins/:pluginId/state` | body `{ "globallyEnabled": true|false }`；状态变化写审计 |

一期限制（必须写进 `docs/portal-ui-correction.md`）：管理侧增改是**进程内覆盖层**，重启回落到 yaml；持久化需另立方案（不新表、不改 loader 语义）。

## 3. 预设贯通（facade → session）

1. 请求体优先取 `preset_id`（OpenAI 兼容体里允许出现的 snake_case 自定义字段）；
2. 否则解析 `model`：命中 `dsh-preset-<presetId>` → 该预设；
3. 解析结果：
   - `model` 替换为预设 `model`；
   - `systemPrompt` 进入 `SessionOpenRequest.systemPrompt`（与既有系统提示拼接顺序：预设段在前）；
   - `tools` 白名单在会话绑定合成时参与收敛（`*` 不收敛，`[]` 收敛为空）；
   - `fourlibScope` 透传到四库上下文装配（只在这些作用域内取值）；
4. **不带预设时行为与现在逐字节一致**（回归基线）。
5. 证据要求：facade 日志与审计各留一条 `preset.apply`（含 `presetId`、`sessionId`、`source=body|model`），并给出同一条对话"带/不带预设"的 SSE 首帧或消息体差异。

## 4. 门户侧（LibreChat fork）

### 4.1 内置项关闭

- `librechat.yaml`：`interface.prompts: false`；`bookmarks: false`；`multiConvo: false`；`presets: false`；`parameters: false`；`agents: false`；保留 `endpointsMenu: true`、`modelSelect: true`。
  （`bookmarks`/`multiConvo` 属最小暴露裁剪；若排查发现关掉会连带影响 DSH 必需路径，允许回退为 `true` 并在回执写明理由。）
- 记忆：按 LibreChat 1.3.19 的**真实机制**落地（DB `roles` 集合里的 permissions，或 env/config），要求 ADMIN 与 USER 均看不到侧栏「记忆」，且服务端对应接口对 USER 返回 403/空。机制结论写进回执与 `docs/portal-ui-correction.md`。

### 4.2 侧栏与路由

- 普通用户（USER）：可见「对话历史」「插件」；不可见「DSH 管理」「提示词」「记忆」。
- 管理员（ADMIN）：在上述基础上多「DSH 管理」，同样不可见提示词/记忆。
- 新增路由 `/dsh/plugins`（**独立于** `/dsh-admin`，普通用户可进，JWT 守卫）。

### 4.3 门户服务端代理（沿用 `/api/dsh-admin/*` 既有模式）

| 方法 | 路径 | 鉴权 | 上游 |
|---|---|---|---|
| GET | `/api/dsh/presets` | JWT（任意角色） | 平台 `GET /v1/presets`（facade key） |
| GET | `/api/dsh/plugins` | JWT（任意角色） | 平台 `GET /v1/plugins` |
| POST | `/api/dsh/plugins/:pluginId/state` | JWT + ADMIN | 平台 `POST /admin/plugins/:pluginId/state` |
| GET | `/api/dsh/sessions/mine` | JWT，仅自己的主体 | 平台 `GET /v1/sessions/mine`（`X-DSH-Principal` 由服务端按 JWT 注入，禁止前端传） |
| GET | `/api/dsh/conversations/:conversationId/session` | JWT，仅自己的会话 | 平台 `GET /v1/conversations/:conversationId/session` |
| POST | `/api/dsh/sessions/:sid/plugins` | JWT，仅自己的会话 | 平台 `POST /v1/sessions/:sid/plugins`（内部令牌由服务端持有） |

令牌一律**只**出现在服务端环境变量里，不下发到浏览器；前端永不接触 `X-Internal-Token` / `X-Admin-Token`。

### 4.4 预设入口

- 预设经平台 `/v1/models` 以 `dsh-preset-<id>` 出现在模型选择器（显示名为预设名，前缀「预设 ·」），选它即选定预设；
- 新建会话区提供「预设」下拉（数据来自 `/api/dsh/presets`），选择后把模型 id 置为对应 `modelId`；
- 门户服务端在向自定义端点上送请求体时补 `conversation_id`（供平台做会话映射），不改变其他字段。

## 5. 验收口径（对齐 Owner 清单）

| # | 判据 | 证据形态 |
|---|---|---|
| ① | 两个账号侧栏项差异 | `startupConfig` 原始返回 + 角色权限原始返回 |
| ② | 全局插件页对 USER 可见、条目来自接口 | `/api/dsh/plugins` 原始响应 + 页面路由 200 + 启停前后状态差异/审计行 |
| ③ | 新建会话可选预设，请求带预设标识 | LibreChat/facade 日志中的请求体 `model`（或 `preset_id`）+ 审计 `preset.apply`；不带预设的对照日志 |
| ④ | 会话内面板启停落 bind | `GET /v1/sessions/:sid/plugins` 前后 `patchGeneration` 与 plugins 差异 + 审计 bind 行 |
| ⑤ | `interface.prompts === false`、memories 对 USER 为 false/缺省 | `startupConfig` 原文 + DB roles 文档原文 |
| ⑥ | 构建与单测 | `client` build 通过、platform-core `tsc` 0、vitest（`TMP`/`TEMP` 指 `.tmp`） |
| ⑦ | 全部在 worktree 分支，不 push | commit hash + 回滚方式 |
