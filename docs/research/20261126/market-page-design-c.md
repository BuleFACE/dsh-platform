# Portal 插件市场页 · 方案 C（自绘 UI + DSH 原生能力）

> 2026-11-26 · 决策：**方案 C**。不搬 DSH 前端运行时，市场页用 LibreChat 的 React 组件自绘；能力全部走 DSH 的 Remote 方法。
> 新增要求：市场页必须能区分**功能型插件 / 界面型插件 / Agent 预设**三类，并按类走不同安装链路。
> 前置事实：`dsh-native-market-facts.md`（市场机制、安装器、索引格式 1、错误码）

---

## 一、为什么 C 是唯一能"调 LibreChat 功能"的路

| 路 | 界面归属 | 能否调 LibreChat 的 context / toast / 路由 / 权限 / 主题 |
|---|---|---|
| A iframe | DSH Web | ❌ 跨文档，只能 postMessage 桥接 |
| B 搬运行时 | DSH cordis 客户端树 | ⚠️ 两棵平行 React 树，每个能力都要自建桥 |
| **C 自绘** | **LibreChat 自己的 React 树** | ✅ 零成本 |

C 的"浏览 + 一键安装"体验不掉，因为能力来自 Host：

- 浏览：`pluginMarket.listIndexes()` + `search(url, query)`
- 详情：`pluginMarket.entry(url, name)`
- 一键安装：`pluginManager.installBundle(spec, {registry, enabled, requestId})`
- 进度：`install-state` / `install-log` 事件

---

## 二、三类的本质区别：装 ≠ 用

这是整个分流设计的核心。三类东西的"装"和"用"是分离的，不能用一个按钮打天下。

| | 功能型 | 界面型 | Agent 预设 |
|---|---|---|---|
| 载体 | npm bundle（`dsh.bundle.patch` 声明行） | Portal 插件包（按 `portal-ui-plugin-spec.md` 规范） | bundle 补丁插入 `@deepseek-ai/dsh-agent-preset` 行，或直接写 profile patch 行 |
| 装到哪 | profile 的 `node_modules` + `dsh.profile.bundles` | Portal 插件清单（**不进 profile**） | profile（让预设定义可用） |
| 怎么用 | 引擎启动/重组时自动加载 | 前端按清单加载，可勾选、可排序 | **每会话只能选一个**：设默认（`selectedDefault`）或会话级选择 |
| 互斥性 | 可多个并存 | 可多个并存 | **互斥** |
| 按钮文案 | 安装 / 启用 / 停用 / 卸载 | 添加到我的界面 / 调顺序 / 移除 | 安装 / 设为默认 / 在本会话使用 |
| 生效时机 | 有 HMR 立即；无 HMR 下次会话 | 刷新页面 | 新会话（现有会话保留已用组合） |

预设的两个关键事实（源码依据 `dsh-agent-preset-registry/README.zh.md:44-48`）：

1. 预设不是普通 npm 包，是**一层声明**：`- id: preset-<x>` + `name: '@deepseek-ai/dsh-agent-preset'` + `config: { id, plugins: [...子插件行], name, description, order }`。
2. **新建或覆盖预设都是 bundle 补丁**，装完再用 `plugin_manager` 装进 profile；注册表**不提供任何写回 YAML 的接口**，只能读（`read` Remote 返回子插件列表供展示）。

所以市场对预设只能做两件事：**装包**（让定义可用）+ **设默认**（改 `agent-preset-registry` 行的 `selectedDefault`，volatile 字段，存 profile settings，和索引源同一机制）。

---

## 三、索引侧怎么表达"三类"

格式 1 不认自定义顶层字段（未定义成员会被 `parseMarketIndex` 丢弃），所以分类只能落在 `metadata` 里，两条可用通道：

| 通道 | 用途 | 约定 |
|---|---|---|
| `metadata.categories` | 业务分类：工具 / 终端 / MCP / 技能 / 会话 / 界面 / 皮肤 / **预设** | 每类必须在索引顶层声明 `{ id: { title: LocalizedText } }` |
| `metadata.labels` | 投放渠道：`channel:functional` / `channel:ui` / `channel:preset` | 同样要先声明；`search` 的 `labels` 参数是"全部具备"语义，正好做 tab 过滤 |

索引生成器给每个插件打 channel 标签：
- 功能型：`channel:functional`（默认，也可省略，前端把无标签的归功能型）
- 界面型：`channel:ui`
- 预设：`channel:preset`，`category` 填 `预设`

**必须处理的一类混血**：有些包同时带 host 半和 client 半（例：`dsh-client-ui-plugin-market` 的 host 半是空函数，全部逻辑在 `client.js`）。这类原生 client 插件在我们的 Portal 里**没有界面效果**——装了也只是个空 host 行。所以界面型 tab 下要再分两种，并且默认不展示第二种：

| 子类 | 判定 | 处理 |
|---|---|---|
| `portal` | 按 `portal-ui-plugin-spec.md` 改造过、manifest 校验通过 | 正常展示、可勾选 |
| `native` | `package.json` 的 `dsh.client.platform === "web"` 且没有 Portal manifest | 标注"原生界面插件，Portal 不适用"，默认隐藏 |

判定来源可靠：`dsh.client.platform` 是包清单字段，市场生成索引时可以读。

---

## 四、接口契约（platform-core 薄代理）

```
GET  /api/market/indexes                                  → pluginMarket.listIndexes()
GET  /api/market/search?url=&q=&category=&labels=&sort=&offset=&limit=
                                                          → pluginMarket.search()，透传 fetchedAt
GET  /api/market/entry?url=&name=                         → pluginMarket.entry()
POST /api/market/install {name, version, channel}         → installBundle(marketInstallTarget(name, version))
GET  /api/market/install/{requestId}          (SSE)      → 转发 install-state + install-log + changed
POST /api/market/preset/default {presetId}                → 写 agent-preset-registry 的 selectedDefault
GET  /api/market/presets                                  → 列已装预设（含是否默认、依赖是否齐）
GET  /api/market/ui-list / POST 同路径                    → Portal 界面插件清单（勾选+排序）
POST /api/market/uninstall {name}                         → 卸载（预设走同一条）
```

四个必须遵守的约束：

1. **索引源只读**：不暴露 `setIndexes`，不给 UI 入口。
2. **`fetchedAt` 透传**：分页翻页带上它，保证同一份索引结果一致（DSH 只在文档仍缓存时固定分页）。
3. **`requestId` 由前端生成**：`install-log` 按它分流，避免多任务日志串台。
4. **白名单前置**：`install` 入口先校验 `plugin_allowlist`，不通过直接拒，不调 `installBundle`。

---

## 五、前端信息架构

```
插件市场
├── Tab 1 功能插件（channel:functional）
│   ├── 搜索 / 分类筛选 / 排序（index | relevance | published | key）
│   ├── 卡片：图标、名称、一句描述、作者、安装状态徽标、默认版本
│   └── 详情：版本列表（含 engines 兼容提示）、安装/卸载、配置表单
├── Tab 2 界面插件（channel:ui，仅 portal 子类）
│   ├── 卡片带预览图
│   └── 操作：添加到我的界面（勾选）/ 调顺序 / 移除
├── Tab 3 Agent 预设（channel:preset）
│   ├── 卡片：预设名称、描述、包含多少工具/技能、依赖是否齐
│   └── 操作：安装 → 设为默认 → 在本会话使用
└── 我的插件（三类混合列表，按类型分组）
    ├── 功能：版本、启用态、更新可用、卸载
    ├── 界面：已选清单、排序、启用开关
    └── 预设：当前默认、最近使用、依赖缺失提示
```

安装状态徽标复用 DSH 的四态：`not-installed` / `installed` / `update-available` / `different-version`，另加 `provided`（随安装附带，不可卸载）。

---

## 六、安装状态机

```
idle
 → checking        白名单 + engines.dsh 兼容性（前端先判，后端再判）
 → resolving       installBundle 的 inspect 阶段（pnpm view / 读本地包）
 → installing      install-state: installing（每问一个 registry 一次）
 → applying        install-state: applying
 → done            需要重启时附 restart-required 提示
 → failed          带错误码 + 修复提示 + 重试
```

`update` 是两步编排（DSH 不支持原地升级，`already-installed` 会直接拒）：先 `remove` 再 `install`，UI 合成一个"更新"动作，中间态不暴露给用户，失败自动回滚到旧版本。

---

## 七、错误码 → 用户可读提示（必须逐条映射，不能只显示 code）

| 错误码 | 提示 |
|---|---|
| `not-found` | 内网仓库没有这个版本，联系管理员同步 |
| `already-installed` | 已安装同版本；换版本请用"更新" |
| `not-a-bundle` | 这个包没有声明组合包，装了不会被加载 |
| `network` | 仓库不可达，检查内网源与网络 |
| `incompatible-version` | 与当前引擎版本不兼容（附 `requirements`），可申请版本豁免 |
| `plugin-market/invalid-index` | 市场索引格式错误（附 JSON 路径），联系管理员修索引 |
| `plugin-market/fetch-failed` | 索引拉取失败（超时/不可达） |
| `plugin-market/unknown-index` | 索引源未配置（正常不应出现，说明预置丢了） |
| `restart-required` + `no-hmr` | 已装好，下次会话生效 |
| `pendingBuilds` | 该插件需要执行安装脚本，需管理员授权后重试 |
| `timedOut` | 安装超时（默认 10 分钟无输出），重试或看日志 |

---

## 八、预设的特殊处理

1. **互斥**：切换默认预设不影响进行中的会话（"现有 Agent 保留已经使用的组合"），只影响新会话。UI 上要写清"对新会话生效"。
2. **依赖检查**：预设的 `plugins` 是子插件行列表，可能引用未安装的包。装预设后要跑一次依赖核对，缺包时给"一键补齐"。
3. **不可编辑**：注册表没有写回接口，预设内容只能在打包时定。市场页只展示"包含哪些工具/技能"，不给编辑入口。
4. **选中状态来源**：`agent-preset-registry` 的 `selectedDefault`（用户默认）+ 会话日志里的 preset ID（每个会话实际用了哪个）。前者用于列表徽标，后者用于会话内展示。
5. **删除预设**：卸载包后，若它是当前默认，要提示"默认预设将回退到部署默认值"。

---

## 九、界面型插件的两个来源必须分开

| 来源 | 能否在 Portal 用 | 处理 |
|---|---|---|
| 按我们规范改造的包 | ✅ | 进 Tab 2，可勾选 |
| DSH 原生 `client.platform=web` 包 | ❌ 无界面效果 | 只在详情页标注"原生界面插件，当前门户不支持"，不进 Tab 2 |

这一条是防止用户装了原生 client 插件却什么也看不到。

---

## 十、待验证

- [ ] `pluginMarket.search` 的 `labels` 参数是否支持多值"全部具备"语义（README 写的是"必须全部具备"，需实测传 `["channel:ui"]` 的返回）
- [ ] `installBundle` 的 `requestId` 是否接受前端任意字符串（还是必须服务端生成）
- [ ] 预设 bundle 装进 profile 后，`selectedDefault` 的写入路径（`settings.update` 的 entryId 是否固定为 `agent-preset-registry`）
- [ ] 无 HMR 时 `install-state` 是否能跨进程传回（headless 每次一进程，事件可能随进程结束丢失）
- [ ] `pluginManager` 在 headless 下是否可 Remote 调用（若不暴露，安装改走 `dsh plugin` CLI）
