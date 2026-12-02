# DSH 插件市场与用户插件清单 · 设计草案 v0

> 建立：2026-11-26
> 状态：**草案，未开干**。供评审后排期。
> 定位：DSH Agent 前端的插件市场能力。**两类市场、两套安装目标、一份用户配置**。
> 前置：`plan-b-decisions-20261126.md`（per-user profile）、`portal-ui-plugin-spec.md`（界面插件规范）

> **2026-11-26 决策变更**：市场**不再自研**。Host 半直接用 DSH 原生（`dsh-plugin-market` + `pluginManager`），索引源换成内网 URL（用 `!!js` 读环境变量注入）。本文档的后续价值有三块：① 用户插件清单与同步模型（第三、四、八、九节）；② 白名单与离线导入（第十一、五之二节）；③ 若 Portal 自绘市场页，接口形状参考第十节。**自研"市场服务 API + 安装执行器"的部分作废**。

---

## 一、两类市场，一套后端

| | 功能型市场 | 界面型市场 |
|---|---|---|
| 装到哪 | 用户 **DSH profile**（node_modules + bundles 清单） | **Portal 插件注册表**（不进引擎） |
| 生效方式 | 引擎下次启动 / 重组时加载 | Portal 前端渲染时按注册表挂载 |
| 包形态 | npm tarball，`package.json` 顶层含 `dsh` 字段 | 同样 npm tarball，但需通过 Portal 插件规范校验（manifest + slots + 权限） |
| 市场 category | 工具 / 终端 / MCP / 技能 / 会话 | 界面 / 皮肤 |
| 上架门槛 | 审核 + `engines.dsh` 校验 | 审核 + **按 Portal 规范改造并校验通过** |
| 用户操作 | 安装 / 卸载 / 启停 / 配置 | 勾选组成清单（可排序、可启停） |

**共用一个市场服务实例**（`dsh-plugin-market`），用 `channel` 字段区分 `functional` / `ui`，前端分两个 tab。不建两套后端，避免索引、审核、评论各维护一份。

---

## 二、现有资产（不要重造）

| 资产 | 现状 | 用途 |
|---|---|---|
| `dsh-plugin-market` 索引站 | 已存在，`admin.html` + `POST /api/upload-md`，介绍页 `.md` 规范 | 市场索引源 |
| 介绍页 frontmatter 规范 | `name/title/description/author/homepage/category/engines`，category 词表固定 | 索引模型直接复用 |
| tarball A 规范 | `package.json` 含 `dsh` 字段才准上传；禁止 `publishConfig.registry` 指向外部源 | 上架校验 |
| 内网 Verdaccio | `uplinks: {}`、`proxy: []`，完全离线，包靠离线供应链上架 | npm 源 |
| `dsh-plugin-registry/` 部署套件 | `publish-all.sh`、`configure-client.ps1/.sh`（写 profile 级 `.npmrc`，含 `auto-install-peers=false`） | 部署与客户端接入 |
| 平台合成 patch 下传桥 | IN-09 已实现：平台合成 patch → 落盘 → 进入 dsh spawn argv | 下发插件配置 |
| per-user profile 决策 | 每用户独立 profile 目录 | 安装落点 |
| `scripts/offline/registry-sim.mjs` | 本地 Verdaccio 仿真 | 开发期联调 |

### 二之二、DSH 原生已有整套市场与安装器（详见 `dsh-native-market-facts.md`）

2026-11-26 查源码确认，以下能力 **DSH 自带，不要重造**：

| DSH 原生 | 干什么 | 我们要不要用 |
|---|---|---|
| `dsh-plugin-market` | 读 `indexes`（HTTP URL 列表）→ 校验 → 缓存 → 搜索 → 标注安装状态与兼容性 | ✅ 用，只配 URL |
| 索引格式 1（`dsh-plugin-market-index`） | 一份 JSON 的规格与校验器 | ✅ 按它生成，不自造结构 |
| `dsh-plugin-manager` | `inspect` / `installBundle` / `listBundles` / `cancelInstall` + pnpm + 失败快照 + 写锁 + 事件流 | ✅ 用，平台只做编排 |
| `dsh-experimental-plugin-market-bundle` | 把市场服务与发现页挂成一行，默认禁用 | ✅ 在 profile 里选入 |
| `dsh-client-ui-plugin-market` | Web "发现"标签页 | ❌ 裁掉了 web，改 Portal 自建 |

因此本设计的"市场服务列表 API"**不需要新增**：市场服务只要托管一份符合格式 1 的 `index.json`。

---

## 三、核心模型：声明式物化（这是整套设计的地基）

```
用户配置（desired state）  →  同步到云端   →  引擎启动时 reconcile  →  profile（actual state）
   插件清单 + 每插件 config                     装缺失、卸多余、改配置
```

**profile 是可重建的物化结果，不是权威数据。** 权威数据是「用户插件清单 + 配置」。这解决了三个问题：

1. 集群 Pod 重建 / 漂移 → profile 丢失 → 启动时按清单重装，幂等恢复；
2. 桌面与集群两端 → 同一份清单，各自物化；
3. 回滚 → 只改清单，下次物化即回到旧状态。

据此定三条硬规矩：
- 清单是唯一事实来源，禁止在 profile 里做「清单之外的手工改动」；
- 每次物化产出**快照**（bundles 清单 + 包名@版本 + lockfile 摘要），失败可回滚；
- 物化幂等：同清单重复执行结果一致，不重复安装。

### 三级物化层

| 层 | 内容 | 位置 | 生命周期 |
|---|---|---|---|
| 基础层 | 镜像预置的常用插件集（模板 profile） | 镜像 / 模板目录 | 随镜像 |
| 用户增量层 | 用户清单里超出基础层的部分 | 用户 profile 目录（PVC / 本地） | 持久，可重建 |
| 会话临时层 | 单次任务临时插件 | 会话工作区 | 随会话销毁 |

启动时只做 diff：基础层已满足的不动，增量层缺的从 Verdaccio 装（离线源在，装得快），多余的按清单卸。

---

## 四、数据模型

> **存储后端可替换**：清单既可存 MongoDB，也可存 git 声明仓（可行性见 `profile-git-store-评估.md`）。下面只是逻辑模型，不绑定存储。若走 git，`user_plugin_lists` 的落点是每用户一个 repo 的 `package.json` + patch 文件，字段语义不变。

### 1. `market_items`（市场条目，从市场服务同步）

```json
{
  "name": "dsh-tool-activator",
  "channel": "functional",
  "category": "工具",
  "title": "工具按需激活",
  "description": "…",
  "author": "…",
  "homepage": "…",
  "engines": { "dsh": ">=0.2.0-rc.2" },
  "versions": [{ "version": "0.7.1", "publishedAt": "…", "tarball": "…", "shasum": "…" }],
  "readmeMd": "…",
  "auditStatus": "approved",
  "portalSpec": null
}
```

### 2. `user_plugin_lists`（用户插件清单，权威数据）

```json
{
  "uid": "…",
  "channel": "functional",
  "items": [
    { "name": "dsh-tool-activator", "version": "0.7.1", "enabled": true,
      "config": { "autoActivate": true }, "pinned": true, "updatedAt": "…" }
  ],
  "revision": 12,
  "updatedAt": "…",
  "deviceOrigin": "desktop-win11"
}
```

界面型同表，`channel: "ui"`，`items` 里多两个字段：`slotOrder`（同槽位排序）、`enabled`。
两个 channel 的清单**分开存、分开下发**，不混在一张 patch 里。

### 3. `plugin_install_tasks`（安装任务）

```json
{
  "tid": "…", "uid": "…", "channel": "functional",
  "action": "install|update|remove|enable|disable|configure",
  "target": "profile:u-<uid>|portal:registry",
  "targetVersion": "0.7.1",
  "state": "queued|resolving|installing|materializing|done|failed",
  "error": { "code": "…", "message": "…", "hint": "…" },
  "startedAt": "…", "finishedAt": "…"
}
```

### 4. `plugin_snapshots`（物化快照，回滚用）

```json
{ "uid": "…", "profile": "u-<uid>", "bundles": ["…"], "packages": { "pkg": "1.0.0" }, "lockHash": "…", "createdAt": "…" }
```

---

## 五、功能型插件安装链路

> 下面这条链路里，第 4–7 步**DSH 已经实现**（`pluginManager.installBundle`：pnpm 调用、bundles 写入、失败快照、写锁、兼容性检查、构建脚本审批、事件流）。平台只需做第 1–3 步（鉴权、白名单、建任务）和第 8 步（状态透传 + 生效提示）。

```
[前端 市场详情页 · 安装按钮]
        ↓ POST /api/dsh/plugins/install  {name, version, config}
[Portal 服务端代理]（鉴权，注入 uid）
        ↓
[platform-core 插件服务]
   1. 校验：包在 market_items 且 auditStatus=approved；engines.dsh 与目标引擎版本兼容
   2. 写 user_plugin_lists（revision+1）、建 install_task
        ↓ 任务队列
[目标环境执行器]
   · 集群：目标引擎 Pod 所在 PVC 的 profile 目录
   · 桌面：本地 profile 目录
   3. 快照当前 profile
   4. pnpm add <pkg>@<ver> --registry=<内网 Verdaccio>（.npmrc：auto-install-peers=false）
   5. 把包名写入 dsh.profile.bundles（有序）
   6. 生成/更新该插件的 patch 行 config
   7. 重新物化：`dsh --profile u-<uid> --dump-config` 预检（schema 校验不通过即回滚）
        ↓
   8. 生效：引擎下次启动加载；长驻/热替换场景按 hmr 规则处理
        ↓
[回传] 任务状态 → 前端；失败带错误码与修复提示
```

**安装目标必须说清楚**：这里的「DSH 本体」指**用户自己的 profile**，不是共享镜像。共享镜像不可写、也不该写。

### 失败处理（对应离线仓库已实测的坑）

| 现象 | 原因 | 处理 |
|---|---|---|
| 依赖解析失败 | 内网仓库缺传递依赖 | 任务失败 + 提示补包；打包侧需带全 dependencies |
| peer 缺失 | `auto-install-peers` 开启 | `.npmrc` 固定 `auto-install-peers=false`，peer 由宿主提供 |
| publish 被公网劫持 | 包内 `publishConfig.registry` | 上架时自动清洗该字段 |
| prepare/build 脚本失败 | 官方包无 node_modules | 打包期 `--ignore-scripts`；安装期禁跑构建脚本 |
| 装完 schema 校验失败 | config 写错或插件不兼容 | `--dump-config` 预检失败即回滚快照 |

---

## 五之二、离线导入（桌面无网场景）

用户自己拿到 `.tgz` 离线包，本地装：

```
[前端 我的插件 · 导入离线包] 选择 .tgz
        ↓
[本地安装器]
   1. 校验 `package.json` 含 `dsh` 字段（A 规范）
   2. pnpm add ./<pkg>.tgz --offline（registry 不可达时走本地文件）
   3. 包名写入 bundles，config 走默认值或用户填
   4. 清单条目标记 `pendingSync: true`、`origin: offline-import`
        ↓
[联网后]
   5. 上报清单 → 服务端按白名单校验（包名 + 版本）
        · 在白名单：接受，清 `pendingSync`
        · 不在白名单：拒绝该条目，保留本地可用但标记 `unapproved`
```

三条硬规则：
- 离线装的东西**联网后必须过白名单**，否则白名单形同虚设；
- 拒绝不等于删除，本地仍可用，但前端显示"未获准"角标，且不参与跨端同步；
- 离线包必须来自可信渠道（产品方发放或已审核包），来源不明的包直接拒装。

---

## 六、插件配置：schema 驱动表单

插件配置只来自 patch 行的 `config:`（DSH 不会自动加载插件自带 YAML）。所以前端要能生成表单，需要 schema，两条路：

| 方案 | 做法 | 评价 |
|---|---|---|
| A. 插件 manifest 声明 `configSchema` | 上架时要求提供 JSON Schema 文件，市场存字段 | ✅ 推荐：不执行插件代码，安全、可离线校验 |
| B. `dsh --dump-config-schema` 导出 | 加载插件后打印 JSON Schema | ⚠️ 需 import 插件模块（等于执行代码），只能在隔离容器做，且仅限已审核插件 |

采用 A，B 作为审核期的辅助校验手段。

- 前端按 JSON Schema 渲染表单（字段类型、必填、默认、枚举、描述）；
- 提交后写 `user_plugin_lists.items[].config`；
- 下发时合成 patch 行：

```yaml
- id: dsh-tool-activator
  config:
    autoActivate: true
    maxTools: 30
```

- config 变更走 `configure` 任务，只重写 patch 行 + 预检，不重装包。

---

## 七、界面型插件链路

```
[前端 界面市场 · 勾选/排序]
        ↓
[user_plugin_lists channel=ui]（含 slotOrder、enabled）
        ↓
[Portal 启动 / 登录后拉取清单]
        ↓
[Portal 插件宿主]（按 portal-ui-plugin-spec.md）
   校验 manifest → 校验 slot 名合法 → 校验权限 → 加载 → 挂载 → 失败降级为占位
```

与功能型的三个关键差异：

1. **不进 DSH profile**，不进 `bundles`，不产生 patch 行；
2. **上架前必须通过 Portal 规范校验**（manifest 字段、slot 名在白名单内、权限声明合法、样式禁全局选择器），校验不通过不允许上架——这就是"按我们规范改造"的硬约束；
3. 用户操作是**选择与排序**，不是"安装包"；包的分发可由 Portal 构建期打包或运行时 chunk 加载，用户不用关心。

---

## 八、同步语义

| 场景 | 策略 |
|---|---|
| 桌面 → 云端 | 上报**意图清单**（name@version + config + enabled），不上报 profile 实物 |
| 云端 → 桌面 | 拉取权威清单，按 revision 比对；云端更新则本地覆盖 |
| 冲突 | 云端为准；本地较新时生成"待确认变更"，不静默覆盖 |
| 版本不存在 | 标记 `unavailable`，不自动升级到别的版本，等用户选择 |
| 多设备 | 以 `revision` 做乐观锁，写入冲突返回 409 并提示刷新 |
| 离线 | 本地保留最后一次清单与物化快照，离线可继续用；新增安装需仓库可达 |

---

## 九、前端页面

| 页面 | 内容 |
|---|---|
| 市场首页 | 两个 tab（功能插件 / 界面插件）；分类筛选、搜索、排序（推荐/最新/下载量） |
| 插件详情 | `.md` 介绍页渲染、版本列表与 engines 兼容提示、安装按钮、已装状态 |
| 我的插件 | 已装列表（版本、状态、更新时间）、启停、配置、卸载、检查更新 |
| 配置表单 | JSON Schema 驱动的表单，带默认值、校验、保存 |
| 界面清单 | 勾选 + 排序 + 启用开关；预览图（可选） |
| 任务中心 | 安装/更新/卸载任务状态、错误码、重试 |

状态机：`queued → resolving → installing → materializing → done | failed`，前端轮询或 SSE。

---

## 十、API 契约（占位，内网联调再定）

> **市场服务先留空**：地址、路径前缀、鉴权方式全部走配置文件，代码不写死。
> 建议配置项：`market.baseUrl`、`market.apiPrefix`（默认 `/api`）、`market.authTokenRef`、`market.timeoutMs`、`market.channelMap`。
> 下表只是**契约占位**，到内网对齐真实接口后再落实现；platform-core 侧 API 可以先按此形状开工，用配置切换到 mock。

**市场服务（契约占位，实现待定）**

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/index.json` | 整份索引（格式 1），静态托管即可 |
| GET | `/icons/{name}.svg` | 图标资源（或索引里用 `data:` 内联，解码后 ≤32 KiB） |
| POST | `/api/upload-md` | 介绍页上传（已有，不改） |

> 列表、搜索、分页、排序**全部由 DSH 的 `pluginMarket.search` 在 Host 侧完成**，服务端不需要实现查询接口。这也解释了为什么"API 可以留空"——真正需要的只有一个静态 JSON 地址。

**platform-core**

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/dsh/plugins/list` | 代理 `pluginManager.listBundles()`，合并 `channel=ui` 清单 |
| POST | `/api/dsh/plugins/install` | 建任务 → 调 `installBundle` → 透传 `install-state` / `install-log` |
| POST | `/api/dsh/plugins/update` | 编排"卸载 → 安装"两步（DSH 不支持原地升级） |
| POST | `/api/dsh/plugins/remove` | 建任务 → 卸载 |
| POST | `/api/dsh/plugins/config` | 写插件 config（只重写 patch 行，不重装） |
| POST | `/api/dsh/plugins/ui-list` | 保存界面插件清单（含排序，不进 profile） |
| GET | `/api/dsh/plugins/tasks/{tid}` | 任务状态 + pnpm 日志尾部 |
| POST | `/api/dsh/plugins/sync` | 清单上行/下行（带 revision） |
| GET/POST | `/api/dsh/allowlist` | 白名单读取与维护（管理端） |

> 安装、卸载、启停的**执行**全部交给 DSH 的 `pluginManager`；platform-core 只做鉴权、白名单、编排、同步与任务状态。原来那 8 个 API 里有一半可以不存在的。


---

## 十一、安全与治理

1. **只允许内网源**：安装器把 registry 固定为内网 Verdaccio，禁止任何公网 registry，禁止包内 `publishConfig.registry` 生效（上架时清洗 + 安装时忽略）。
2. **白名单制（硬门槛）**：产品发布前对候选插件全量过审，产出 `plugin_allowlist`（包名 + 允许版本范围 + 审核记录）。**安装、升级、离线导入同步**三处都校验白名单，不在名单内一律拒绝。白名单带 `revision`，变更留审计。
   - 名单内分两级：`normal` 直接装；`requires-approval` 需用户二次确认（只给声明了敏感权限的插件留这个口子）。
   - 待确认：是否所有功能型插件都要二次确认（用户已倾向"用白名单替代二次确认"，本节按"白名单为主 + 高风险确认"写）。
3. **版本锁定**：清单记录精确版本 + `pinned`；禁止自动跨大版本升级。
4. **快照回滚**：每次物化前快照，失败自动回滚；保留最近 N 份。
5. **权限最小化**：安装任务执行器只挂载目标 profile 目录，禁网出站（除内网源），限时。
6. **代码即风险**：功能型插件在引擎进程内执行，等价于任意代码。必须审核；高风险插件建议标记 `requires-approval`，安装时二次确认。
7. **审计**：安装/卸载/配置变更写审计（uid、包名、版本、动作、结果）。

---

## 十二、与既有设计的衔接

| 既有设计 | 衔接点 |
|---|---|
| per-user profile（已拍板） | 安装落点 = 该用户 profile；清单变更 → 下次物化 |
| 平台合成 patch 下传桥（IN-09） | 插件 config 由该桥合成下行，不新增链路 |
| Portal UI 插件规范（v0） | 界面型市场的上架校验直接复用该规范 |
| hmr（仅桌面启用） | 装新包触发 profile 重组；新包首次加载是否需重启，列为待验证 |
| 暖池 | 暖池 Pod 只装基础层；用户增量层在会话 Pod 物化 |

---

## 十三、待定 / 待验证

- [x] ~~市场服务列表 API 是新增还是在现有 `admin.html` 后端上扩展~~ → **已定：留空配置化，内网联调时再定实现**
- [ ] profile 存储：git 声明仓 vs MongoDB + revision（评估见 `profile-git-store-评估.md`，需先跑四项验证）
- [ ] profile 存储（若不用 git）：集群用 PVC 还是"每次启动重装"（后者更无状态，但要评估冷启动时间）
- [x] ~~桌面离线场景~~ → **已定：离线包自行安装，联网后同步并过白名单复核**（见五之二）
- [ ] 物化耗时基线：单插件安装 + 预检的秒级预算
- [ ] 新装插件在 hmr 下能否免重启生效（`node_modules` 新增包的替换行为需实测）
- [ ] 白名单维护流程：谁审、复审周期、紧急上架通道
- [ ] configSchema 的规范与校验工具（JSON Schema 版本、默认值注入）
- [ ] 界面型插件的分发方式（构建期打包 / 运行时 chunk / iframe）
- [ ] 市场条目与 Verdaccio 版本列表的一致性校验（避免市场显示有版本、仓库无包）

## 十四、风险

1. **冷启动膨胀**：用户插件越多，物化越慢 → 靠基础层预置 + 依赖缓存镜像。
2. **依赖地狱**：多个插件依赖不同版本的同一包 → pnpm 可隔离，但 peer 冲突需审核期发现。
3. **离线包来源不可控**：用户自行拿到 `.tgz`，来源与完整性无法证明 → 离线包必须带发行方签名或哈希清单，导入时校验，校验不过拒装。
4. **白名单僵化**：名单外的合理需求无法自助满足 → 留"申请上架"通道，但**不做自助安装**，防止白名单被绕过。
5. **审核成本**：功能型插件是任意代码，审核不严等于开后门。
6. **清单漂移**：手工改 profile 会破坏声明式模型 → 启动时检测并告警，必要时强制重置。
7. **git 方案引入新运维面**：多一个仓库服务要备份、要 GC、要权限管理 → 若只为"版本历史"上 git，不如 MongoDB + 快照；上 git 的真正理由是"clone 初始化 + push 同步 + diff 检测"三件事一起要。
