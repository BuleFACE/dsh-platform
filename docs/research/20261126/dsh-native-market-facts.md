# DSH 原生插件市场机制 · 事实与影响

> 2026-11-26 · 源码副本 `_probe\plugin\dsh-facts\src\@deepseek-ai\dsh\node_modules\@deepseek-ai\`（0.2.1-rc.3）
> 结论：**DSH 已经自带一整套插件市场 + 安装器，我们要补的只有四件事。**

---

## 一、五条结论

1. **索引源就是一个 HTTP(S) URL + 一份 JSON**（格式 1），不是一套 REST API。我们只需要让内网市场服务托管这份 JSON，DSH 侧在 profile 里配个 URL 就能读。
2. **安装器 DSH 已有**：`pluginManager.installBundle(spec, {registry, enabled})` 负责 `pnpm add` + 选入 bundles + 激活 + 失败回滚 + 事件流。平台再写一套安装器是重复造轮子。
3. **官方没有中心市场**（原文："目前没有官方插件市场"）。发现页只列用户自己添加的索引源——我们的内网市场正好是它预留的位置。
4. **市场是实验性组合包，默认禁用**。启用动作 = 在 profile 里选入 `dsh-experimental-plugin-market-bundle`，它插入 `plugin-market` 服务行和 `ui-plugin-market` 浏览器行。
5. **我们要补的四个洞**：索引生成与托管、内网 registry 预置（禁公网回源）、白名单（DSH 完全没有）、跨端清单同步 + Portal 市场 UI（因为裁掉了 web 前端）。

---

## 二、涉及的包与职责

| 包 | 类型 | 职责 |
|---|---|---|
| `dsh-plugin-market` | Host 服务（可选） | 读 `indexes`、校验、缓存、搜索、标注安装状态与兼容性、提供 `plugin_market` 工具 |
| `dsh-plugin-market-index` | 纯库，无 I/O | 索引格式 1 校验器 `parseMarketIndex` + 安装参数生成 `marketInstallTarget` |
| `dsh-client-ui-plugin-market` | Web 浏览器插件 | "发现"标签页（68 KB client.js）。**我们裁掉了，用不上** |
| `dsh-plugin-manager` | Host 服务 | 安装/卸载/启停组合包、`inspect`、事件流、失败恢复、版本豁免 |
| `dsh-experimental-plugin-market-bundle` | 组合包 | 把上面两个挂成一行，默认禁用 |
| `dsh-client-ui-plugin-manager` | Web 浏览器插件 | 侧边栏"插件"页。裁掉 |

---

## 三、索引格式 1（我们要生成的东西）

顶层：

```json
{
  "format": 1,
  "title": { "zh": "内网插件市场", "en": "Intranet Plugin Market" },
  "description": { "zh": "…" },
  "metadata": {
    "categories": { "tool": { "title": {…} }, "ui": {…} },
    "labels": { "official": { "title": {…} } },
    "sortKeys": { "downloads": { "title": {…}, "order": "desc" } }
  },
  "plugins": [ … ]
}
```

单个插件：

```json
{
  "name": "@scope/pkg",
  "title": { "zh": "…" },
  "description": { "zh": "…" },
  "icon": "https://…/icon.svg",
  "author": "…",
  "homepage": "https://…",
  "repository": { "url": "https://…", "directory": "packages/x" },
  "metadata": {
    "category": "tool",
    "keywords": ["…"],
    "labels": ["official"],
    "sortKeys": { "downloads": 1234 }
  },
  "versions": [
    {
      "version": "0.7.1",
      "publishTimestamp": 1764000000,
      "source": { "type": "npm", "registry": "http://192.168.66.10:4873" },
      "engines": { "dsh": ">=0.2.0-rc.2" }
    }
  ]
}
```

硬规则（校验器会拒绝）：
- `format` 必须是 `1`；
- `versions` 非空，**按 SemVer 优先级降序**；
- `category` / `labels` / `sortKeys` 里的 id 必须在 `metadata` 里声明过，否则不匹配任何插件；
- `source.type` 只有 `npm`（可带 `registry`）或 `git`（`url` + 40 位小写 commit，可带 `path`）；
- `icon` 只接受 `data:`（解码后 ≤32 KiB）或绝对 URL，相对引用会按索引 URL 解析成绝对；
- 未定义的成员会被丢弃，缺省字段填空值。

安装 spec 的生成：npm → `name@version`（+ registry），git → `git+<url>.git#<commit>`（+ `&path:/<path>`）。

---

## 四、安装链路（DSH 已实现的部分）

```
用户点安装
  ↓
pluginManager.inspect(spec)          // 安装前检查
  · registry 包：pnpm view 查版本/engines/peerDependencies
  · 本地路径：读 package.json
  · git / tarball：只答复形式与 host
  失败码：invalid-spec / already-installed / not-found / not-a-package / not-a-bundle / network / unknown
  ↓
installBundle(spec, { registry, enabled, requestId })
  1. 查 profile 写锁（lockWaitMs 默认 120s，跨进程文件锁）
  2. pnpm add --registry <内网源>（saveExact: true）
  3. 成功则选入 dsh.profile.bundles（默认 enabled）
  4. 无 HMR → 发布 runtime resolution；有 HMR → 交给重组
  5. 失败 → 恢复 package.json + pnpm-lock.yaml 快照
  ↓
事件流（前端可直接订阅）
  plugin-manager/install-log     pnpm 输出逐行
  plugin-manager/install-state   installing / cancelling / applying
  plugin-manager/changed         完成
  ↓
生效
  有 HMR：原地重组，插件立即挂载
  无 HMR：restart-required（restartReason: no-hmr | package-moved）
```

关键细节：

- **注册表顺序**：`registry` → `fallbackRegistries`（默认 `https://registry.npmmirror.com/`）。**内网部署必须把 `fallbackRegistries` 置空**，否则断网时会尝试公网。
- **兼容性在 pnpm 之前检查**（registry spec）：`engines.dsh` 不满足直接失败，不下载任何东西。
- **版本豁免**存在 profile 的 `compatibility.json`，CLI 是 `dsh plugin --profile <p> allow-version <pkg@ver> --dsh-version <runtime> --accept-risk`。
- **构建脚本审批**：pnpm 11 拦下的依赖脚本进 `pendingBuilds`，要 `approvedBuilds` 显式授权才执行——这条正好对上离线包"prepare 脚本"那个坑。
- **无 HMR 时不能原地换版本**：装另一个版本必须**先卸载再安装**（`already-installed` 会直接拒绝）。
- **Desktop 的包管理由 Desktop shell 负责**（README 原文），不是 pluginManager。

---

## 五、市场服务的配置面（Host 侧）

| 配置 | 默认 | 内网建议 |
|---|---|---|
| `indexes` | `[]` | 预置一条内网索引 URL，且**只读**（不让用户改） |
| `fetchTimeoutMs` | `15000` | 保持 |
| `maxBytes` | `134217728` | 保持（索引别塞图标二进制） |
| `cacheTtlMs` | `600000` | 保持；发版后靠 `refresh` 或等 10 分钟 |

Remote 方法：`listIndexes()` / `setIndexes(urls)` / `search(url, query)` / `entry(url, name)`。
搜索支持 `text`（模糊、CJK 双字组合）、`category`、`labels`、`sort`（index / relevance / published / key）、`offset` / `limit`（≤100）、`refresh`。

**Portal 侧的两条可选路线**：
1. 调 Host 的 `search` / `entry` Remote 方法（前提：headless 把 Remote 暴露出来）——省掉自己解析索引；
2. Portal 后端直接取同一份索引 JSON 自己过滤——不依赖 Remote，但要自己实现搜索与状态标注。

---

## 五之二、索引源怎么注入（环境变量这条路能走通，但要绕一下）

先把事实说准：

- `indexes` 是 schemastery 配置项：`z.array(z.string().pattern(/^https?:\/\/\S+$/u)).default([]).volatile()`（`dsh-plugin-market/lib/index.js:364`）。
- 它持久化在 **profile 的 settings 条目**里：`setIndexes` 内部走 `settings.update(this.entryId, { indexes })`（同文件 `:428`）。
- **没有内置的 `DSH_PLUGIN_MARKET_*` 环境变量**：全仓库 grep `DSH_PLUGIN` / `MARKET_INDEX` 命中为 0。

但"用环境变量驱动索引源"这件事**确实能实现**，靠的是 cordis 的 `!!js` 机制：

- 入口列表解析器支持 YAML `!!js` 标量，经 Loader 的 `internal/config` interpolation 在**该行自己的 fiber 上下文里懒求值**（依据：`cordis-plugin-include/src/index.ts:162-166` 的注释，以及 `dsh-app-boot/lib/index.js:2518-2523` 的 `__jsExpr` 投影）。
- 所以 patch 里可以直接读环境变量：

```yaml
- id: plugin-market
  config:
    indexes: !!js [process.env.DSH_MARKET_INDEX]
    fetchTimeoutMs: !!js Number(process.env.DSH_MARKET_TIMEOUT || 15000)
```

- 注意两个边界：`!!js` 只对**行配置**生效，Include 自身字段（`path`、`enableLogs`）保持字面量；表达式在运行时求值并校验，写错不会在解析期报错，会在这行挂载时失败。

三档注入方式，按运维成本排序：

| 档 | 做法 | 适用 |
|---|---|---|
| A ✅ | 镜像/Dockerfile 设 `ENV DSH_MARKET_INDEX=…`，profile patch 里 `!!js [process.env.DSH_MARKET_INDEX]` | 集群，不同环境换 ENV 即可 |
| B | 启动脚本把 `$DSH_MARKET_INDEX` 渲染进 patch 文件 | 桌面，不想暴露 `!!js` 求值 |
| C | 预置 `settings` 条目（等价于调 `setIndexes`） | 单机固定源 |

无论哪档，**都要保持一个约束**：索引源对用户只读。`setIndexes` 是 Remote 方法，只要 Portal 不暴露它、settings 页面不给入口，用户就改不了——这是防止索引被换成外部源的唯一办法（DSH 自己不做来源校验，它只校验 URL 形式合法）。

---

## 五之三、Client 半的真实形态与搬运成本（含一处前判修正）

**上一版判断错了**：写成"纯函数体、不能 import、符号面只有 React/console/styles/host"。查 `lib/client.js` 首行即知不符。

实际形态是一个 **CJS 模块工厂**，注册到全局队列门面：

```js
window.__ModuleLoader__.load({
  id: "@deepseek-ai/dsh-client-ui-plugin-market",
  factory: (require) => { … }
})
```

它 `require` 四个目标：`react`、`react/jsx-runtime`、`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-store`。

运行时实际用到的 `ctx` 服务（源码行号）：

| 服务 | 用法 | 出处 |
|---|---|---|
| `ctx.remote.pluginMarket` | `listIndexes()` / `search(url, query)` / `setIndexes(urls)` | `client.js:1393`、`:1527`、`:1563` |
| `ctx.remote.$on` | 订阅 `plugin-market/changed`、`plugin-manager/changed` | `:1606`、`:1609` |
| `ctx.locale` | `register(NS, …)` / `bind(NS)` / `resolveText(text)` | `:1596`、`:1620`、`:1621` |
| `ctx.slots` | `inject("plugins.tab", …)` / `register({…, inject: () => face})` | `:1622` |
| `ctx.effect` | 生命周期注册 | `:1596` |
| 静态 `inject` | 声明依赖的服务名数组 | `:1585`、`:1632` |

依赖链（缺一不可）：

```
index.html <head> 注入 __ModuleLoader__ 队列门面 + bootstrap 脚本
        ↓
facade.create() 物化 modules bundle → createClientModuleSystem（dsh-client-modules 导出）
        ↓
外壳把该系统装进自身 Loader 的 internal；modules 插件发布为 ctx.modules
        ↓
dsh-cordis-client-runner（lib/client.js 411 KB）拉起客户端 cordis 树
        ↓
各 dsh-client-ui-* 的 client.js 按 combo 路由批量加载（/plugins/??…&rev=…）
        ↓
slots / primitives / store 由运行时内置提供（这三个包不在 node_modules，是前端 bundle 的一部分）
```

来源：`dsh-client-modules/README.zh.md:79-96`（combo 路由、head 注入、facade.create、`ctx.modules`）；`dsh-cordis-client-runner/lib/client.js` 411,698 B。

**一处对我们有利的事实**：README 明确"由 shell 持有的载体则可以在没有 Web server 时渲染同一批行"——Electron 壳可以直接承载这套前端装配，不必跑 web server。DSH Desktop 就是这么干的。

**一处关键前提已满足**：LibreChat client 的 React 是 `^18.2.0`（`packages/portal/librechat/client/package.json:109`），DSH client 插件的 peer/devDep 也是 `react ^18.2.0`。版本一致，理论上可共用同一实例，不必双 React。

**所以三条路的真实成本**：

| 路 | 做法 | 成本 | 代价 |
|---|---|---|---|
| A | 单独跑 DSH Web（`dsh-host-webserver` + `dsh-web-frontend`），LibreChat 用 iframe 嵌市场页 | **最低**，零改造 | 样式割裂、登录态要打通、移动端放弃 |
| B | 在 LibreChat 页面里初始化这套前端装配（facade + module system + client runner + slots 宿主），再 `load` 市场插件 | **中等**：前后端各一层适配；React 版本已对齐是最大有利条件 | 要跟 DSH 升级；`/plugins/*` combo 路由要由引擎侧透传 |
| C | 自绘市场页，只用 Host 的 `search` / `entry` | 最低且可控 | 不是"用原插件"，是"用它的数据" |

**结论改为**：Host 半原样可用；Client 半不是"搬不动"，而是"要连前端运行时一起搬"。B 可行，工程量在"装配"而非"改造插件"。

---

## 六、DSH 的三个洞，正好是我们的增量

| 洞 | 原文 | 我们的补法 |
|---|---|---|
| 索引没有签名 | "索引内容（包括 Git 条目的名称和版本）是市场的声明；实际安装什么由已安装的 manifest 决定" | 白名单（包名 + 版本范围）+ 索引由平台生成、用户不可改 + 安装后校验 `package.json` 的 name/version 与索引一致 |
| 不支持升级 | 索引里更高版本只标 `update-available`，升级要卸载再装 | 平台侧编排"卸载 → 安装"两步，前端显示为一个"更新"动作；失败回滚到旧版本（旧包仍在 pnpm store） |
| `setIndexes` 后写覆盖 | 两个窗口同时编辑会互相覆盖 | 索引源由平台下发并设为只读，用户侧不暴露 `setIndexes` |

另外两条 DSH 自己已经兜住了：安装失败恢复 `package.json` + lockfile；并发靠 profile 写锁。

---

## 七、对上轮设计的修正

| 上轮设计 | 修正后 |
|---|---|
| 市场服务要新增 `GET /api/plugins` 列表/详情/版本三个接口 | **不需要**。市场服务只要托管一份格式 1 的 JSON（可加一个 `/index.json` 静态文件），DSH 原生消费 |
| platform-core 做 8 个插件 API（install/update/remove/config/ui-list/tasks/sync） | 缩到 4 个：`market/index-url`（读配置）、`allowlist`（白名单）、`sync`（跨端清单）、`ui-list`（界面清单）。安装/卸载/启停走 DSH 的 `installBundle` / `listBundles` |
| 自研安装任务执行器（pnpm add + 预检 + 快照） | 复用 `pluginManager`，平台只做任务编排与状态透传（订阅 `install-state` / `install-log`） |
| `market_items` 表存条目与版本 | 改为缓存远端索引 JSON（TTL + ETag），条目结构由格式 1 决定，不再自造 |
| 插件配置由平台合成 patch 行 | 不变（这条是对的），但注意 DSH 的插件配置只来自 patch 行 `config:`，与市场无关 |

---

## 八、两种形态下谁执行安装

| | 集群 | 桌面 |
|---|---|---|
| 执行者 | 起一个常驻 profile 管理进程，或用 `dsh plugin --profile <p> add <spec>` CLI（CLI 不继承服务超时） | **Desktop shell**（README 明说 Desktop 包管理归 shell） |
| 并发 | profile 文件锁跨进程有效，可串行 | 单实例，天然串行 |
| 生效 | 无 HMR → 下次会话启动生效；用户看到"已安装，下次生效" | 可开 HMR → 立即生效 |
| 持久化 | profile 目录（PVC 或按清单重装） | 本地 profile 目录 |

**注意 headless 的限制**：headless 每次调用一个进程，进程内装完就退出。所以"点安装立刻可用"在集群侧做不到，只能"下次会话生效"。这不是缺陷，是要在 UI 上说清楚的事实。

---

## 九、缩水后的落地清单

必做：
1. **索引生成器**：从 Verdaccio 的包元数据 + 插件 `dsh` 字段生成格式 1 JSON，校验用 `parseMarketIndex` 自检（可在打包期跑）。
2. **市场服务托管**：静态 `index.json` + 图标资源 + 内网可达 URL。
3. **profile 预置**：`indexes` 指向内网 URL、`registry` 指向内网 Verdaccio、`fallbackRegistries: []`、选入 `dsh-experimental-plugin-market-bundle`。
4. **白名单服务**：包名 + 版本范围 + revision + 审计，安装前校验。
5. **Portal 市场 UI**：列表/详情/版本/安装按钮/状态轮询，数据源走第 1 条生成的索引（或 `search` Remote）。
6. **跨端清单同步**：`user_plugin_lists`（上轮第四节）+ revision 乐观锁。
7. **界面插件清单**：`channel=ui`，与 Portal 宿主对接。

不必做（DSH 已有）：pnpm 调用、bundles 写入、失败快照、写锁、兼容性检查、版本豁免、构建脚本审批、安装事件流。

---

## 十、待验证

- [ ] headless 是否暴露 `pluginMarket` / `pluginManager` 的 Remote 方法（决定 Portal 走 Remote 还是自读索引）
- [ ] `dsh plugin --profile <p> add <spec>` 在 headless 发行物里是否可用（CLI 是否随包）
- [ ] 内网 Verdaccio 的 `dist.tarball` URL 与 `source.registry` 是否一致（避免 `ERR_PNPM_TARBALL_URL_MISMATCH`）
- [ ] 选入 `dsh-experimental-plugin-market-bundle` 后，headless profile 是否会因缺 web 行而报错（`ui-plugin-market` 是浏览器行，headless 下应被跳过）
- [ ] 索引 20 MB 级时的解析阻塞（原文：100,000 插件 / 38 MiB 约 190 ms，可接受）
