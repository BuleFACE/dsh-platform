# 方案B定版：LibreChat 交互壳 + 裁剪版 DSH 内核（2026-11-26）

> **注（2026-11-27 整改）**：本文为 11-26 时期的架构基线，保留原文留档。其中与现行口径冲突的部分已由 11-27 裁决取代，现行口径以 `数据归属与外脑接入-20261127.md`、`云盘服务与远程执行器设计-20261127.md` 为准；整改明细见 `整改记录-20261127.md`。
>
> **被取代条目**：消息落 LibreChat Mongo 的决策被 D6 / D8 改写（评审 Q-24）。

> 本文是 2026-11-26 本轮架构讨论的结论沉淀，用于替代此前"LibreChat 做编排层 + 远端 DSH 共享池（方案A）"的思路，作为后续适配器、调度器、实例形态、MCP 权限链路的统一口径。
> 前置背景：DSH-agent v2 定案（DSH 仅作 执行引擎、混合实例、四库作用域、LibreChat 二开门户）。本文把"引擎放在哪里、壳和内核怎么拼"这一层敲死。

---

## 一、参照对象：豆包的真实实现（用作对标依据）

### 1. 云电脑模式
- 大脑（大模型推理、Agent 规划、多模态画面理解）在**沙箱外面**，是共享无状态的 Agent 服务池；沙箱里只有"手脚"：桌面、浏览器、截图、VNC 控制、命令执行。
- 沙箱内**不跑主模型、不做决策**；截图回传外层做多模态识别，外层再下发动作，形成闭环。
- 推测可放轻量本地小模型（OCR、控件检测）做加速，但主 Agent 循环始终在外层。

### 2. 大脑与用户账号的对应关系
- 大脑 Pod 是**共享池**，不绑定任何用户；Pod 重启、漂移不掉线。
- 绑定关系靠外部标识：`uid` / `sid` / `tid`（云电脑任务 ID，与沙箱强绑定）/ `tenant_id` 或 `app_id`（产品域）/ `feature_flags`。
- 沙箱本身**只认 tid，不认 uid**，tid 是审计与销毁的隔离层；沙箱逃逸拿不到原始账号凭证。
- 一个用户可并行多个 tid，对应多个独立沙箱。

### 3. 配置分层（五层覆盖，落地时可直接复用）
| 层级 | 内容 | 载体 | 生效范围 |
|---|---|---|---|
| 全局基线 | 引擎默认参数、安全规则、默认沙箱规格、默认超时 | 配置中心 / ConfigMap | 全集群 |
| 环境 Overlay | 测试/生产差异项 | ConfigMap（分环境） | 当前环境 |
| 功能域 | 云电脑、代码、运维等场景专属开关、工具白名单、镜像版本 | 配置表 | 对应域 |
| 用户级 | 个性化偏好、配额、自定义预设、知识库权限 | 用户库 | 该用户全部会话 |
| 会话/任务级 | 单次任务的超时、资源、提示词覆盖、工具子集 | 会话表 / 任务表 | 单次任务 |

关键规则：**静态配置下沉（配置中心/ConfigMap），动态配置上移（会话存储 + 请求上下文注入）**；Pod 不带任何私有配置，个性化配置不写进 Pod 环境变量。

### 4. 凭证与权限链路
- 用户前端 token 止步于接入网关，**不透传给 Agent，更不传给沙箱**。
- Agent 侧用平台级服务身份（service account）调用工具网关与沙箱调度，携带 `tid`，由调度侧校验 tid 归属 uid。
- 沙箱内只有一次性临时 VNC token，专用于画面 websocket。

### 5. 桌面版本地电脑模式
- 大脑**依然在云端**；本机只跑执行端：本地沙箱（跑脚本/代码）、GUI 采集器（截图、模拟点击、独立 Windows 虚拟桌面）、文件网关（授权范围内读写）、加密上行通道、指令接收器、轻量安全校验。
- 本地进程**不带模型权重、不做规划**；主推理、多模态理解仍上云。
- 电脑关机即断链，任务终止；这点与云电脑（沙箱在云上可继续跑）本质不同。

### 6. 关键结论（本轮最重要的认知修正）
> **豆包的"云端大脑"不是单纯的 执行引擎，而是两层：**
> 1. **会话编排层**：上下文组装、预设合并、权限校验、工具白名单过滤、会话与工作区持久化、事件回调、凭证签发；
> 2. **Headless Agent 引擎**：只吃组装好的完整上下文 + runtime_config，执行 ReAct 循环、MCP 协议解析、思考、工具调用、结果回写。
>
> 编排层可以放在云端后端，**不影响** DSH 插件（MCP 工具）能不能用——决定能不能用的是【谁持有会话凭证、谁控制工具白名单、注入什么 transport】，而不是"组装上下文的代码跑在哪台机器上"。

---

## 二、DSH Headless 相对 Web / Desktop 的减法（裁剪依据）

### 1. 相对 DSH Web
剥掉：全部前端页面与静态资源、内置用户/会话/消息持久化、内置 MCP 托管与 stdio 进程拉起、内置文件服务、预设管理界面与本地 preset 目录、内置沙箱与 VNC 调度、内置登录与 RBAC、内置后台任务与状态管理。
保留：Cordis 编排内核、Agent 规划循环、LLM 适配器、MCP 连接器、多模态解析、runtime_config 覆盖与提示词渲染、窗口压缩。

### 2. 相对 DSH Desktop
在其上再剥：Electron 外壳与原生桌面能力（窗口/托盘/通知/菜单/自启）、Web UI 与本地 HTTP 服务（默认 3080）、内置 Node/pnpm/Python 运行时封装（容器化时改由镜像提供）、交互式多轮会话与人工干预通道、桌面自动化与本地文件系统类插件。
服务化时额外剥：本地持久化（`~/.dsh` 会话/配置/凭据）、本地插件目录与 stdio MCP 托管、本地凭据文件、单用户常驻进程形态。

> 注意：**Headless 不是"关掉 Web 页面"的开关**火箭。必须把状态存储、托管服务、界面相关逻辑真正剥离出引擎进程，才具备做服务池的前提。

---

## 三、两条路线对比与选型

| 维度 | 方案A：LibreChat 做网关 + 远端 DSH 池 | 方案B：LibreChat 只取交互层 + 内核换成裁剪版 DSH |
|---|---|---|
| 分工 | 两个独立服务，跨机器 HTTP+SSE | 壳与内核同一实例，进程内或 localhost 调用 |
| 适合 | 多用户集群、共享大脑池、大并发、沙箱暖池 | 单实例/单机部署、桌面打包、中小并发 |
| 集成 | 网络 RPC | 进程内嵌入 或 localhost 本地接口 |
| 扩缩 | 引擎可独立水平扩容 | 整实例扩缩（进程池版靠子进程数） |
| 升级 | 两侧解耦迭代 | 紧耦合时需整体重新发布 |

**已定：选方案B。**
理由：与本项目"DSH 只做 执行引擎 + LibreChat 二开门户"的定案一致，链路短、离线交付简单、桌面与集群两个形态可共用一套内核。
补充取舍：集成方式优先 **localhost 本地松耦合**（接口协议统一），为将来平滑改指向远端集群地址预留口子；桌面打包形态可退化为进程内嵌入。

---

## 四、方案B 定版架构

```
[LibreChat 前端交互壳]
  · 对话页 / 流式消息渲染 / Markdown·代码块
  · 文件上传与预览 / 工作区文件浏览 UI
  · 消息卡片：thinking / tool_call / tool_result（原生支持，见流式协议②）
  · noVNC iframe 容器（云电脑画面）
        ↓
[LibreChat 后端（自研增量模块，替代原生 Agent 体系）]
  · 鉴权（只做身份，不做 Agent 业务）
  · 会话编排层：上下文组装、预设合并、工具白名单过滤、会话持久化、事件回调
  · 用户 MCPHub 长期 token 保管 + 按会话签发短期 session token
  · 文件接收与工作区存储
  · SSE 透传（前端原生渲染，后端不做 OpenAI 格式转换）
        ↓ localhost / 进程内
[裁剪版 DSH 内核（执行引擎，无状态）]
  · Cordis 内核 + Agent 循环 + LLM 适配器
  · 单一 MCP 连接器（只连 MCPHub）
  · 多模态理解、runtime_config 覆盖、提示词渲染、窗口压缩
        ↓ 携带短期 token
[云端 MCPHub]
  · 工具注册/鉴权/限流/审计/白名单
  · 文件网关、OpenSandbox 云电脑、mem0、WeKnora 四库
```

### LibreChat 侧：删什么、留什么
删掉：原生 LLM 适配器与模型路由、原生 Agent 框架与 Gizmo 智能体、原生 Tools/MCP 集成（避免双套 MCP）、原生提示词模板与内置预设、原生上下文裁剪逻辑（交给 DSH 内核）。
保留：前端对话与渲染、文件上传/预览、用户登录与 JWT 鉴权、静态资源与路由、会话列表 UI、iframe 容器、工作区浏览 UI。

### 状态归属
| 状态 | 存放位置 |
|---|---|
| 消息、思考链、工具调用与结果 | LibreChat 后端 MongoDB（全量持久化） |
| Agent 预设（系统/团队/用户三层） | MongoDB 预设表，LibreChat 提供管理页 |
| 用户级/会话级配置 | MongoDB，请求前合并进 runtime_config |
| 工作区文件（用户级/会话级） | LibreChat 侧对象存储或 NAS |
| 任务级临时文件 | OpenSandbox 沙箱内 emptyDir，任务结束即销毁 |
| 记忆 / 四库 | 独立服务，注册为 MCP 工具，由 DSH 按需调用 |

**铁律：DSH 每次请求必须接收全量上下文（含历史消息、思考链、工具结果），不保存任何跨请求状态；请求结束即清空。**

---

## 五、两个形态分支

| 项目 | 桌面本地版 | 集群云端版 |
|---|---|---|
| 上下文组装位置 | 本地 LibreChat 后端 | 云端 LibreChat 后端 |
| DSH 位置 | 本机 localhost / 进程内 | 本机 localhost 子进程池 |
| 并发模型 | **单实例单会话，串行排队** | **进程池，一会话绑一 DSH 子进程** |
| MCP transport | MCPHub 网络 MCP + 本地 stdio MCP | **仅 MCPHub 网络 MCP，禁用 stdio** |
| 长期凭证持有 | 本地后端 | 云端后端 |
| 云端同步 | 会话/工作区增量同步到云端 | 本身在云端 |
| 内核代码 | 同一套镜像/代码包 | 同左 |

> 差异**全部来自上游注入的 runtime_config 开关**，DSH 内核不做环境嗅探、不写"我在云环境所以禁用 X"这类判断。

---

## 六、流式协议：选②（前端原生扩展）

DSH 直接输出原生事件，LibreChat 后端只做透传，不做 OpenAI 格式转译：

| 事件 | 含义 |
|---|---|
| `text` | 正文分片 |
| `thinking` | 思考链内容 |
| `tool_call` | 工具调用请求 |
| `tool_result` | 工具调用结果 |
| `image` | 截图 / 图片结果 |
| `error` | 错误 |
| `done` | 结束 |

前端改造量：新增思考面板、工具调用卡片、图片卡片三类渲染分支；消息模型需支持同一轮内多事件交错排序。

---

## 七、MCP 与 Token 链路（解决"云环境插件失效"顾虑）

### 1. 两类 MCP 的准入隔离
- **网络型 MCP（MCPHub 托管）**：http/ws transport，与引擎运行位置无关，集群版与桌面版都可用。
- **stdio 型 MCP（本地进程）**：仅桌面本地版可用，集群版一律不注入。
- 准入开关由**编排层**决定：
  - 集群版 `allow_stdio_mcp: false`，不向 runtime_config 注入任何 stdio 工具定义；
  - 桌面版 `allow_stdio_mcp: true`，可注入本地 stdio 工具。
- 预设中每条工具必须显式标注 transport，编排层加载时按形态过滤：
  ```json
  {
    "tools": [
      { "id": "web-search", "transport": "http", "endpoint": "mcphub://..." },
      { "id": "local-file-explorer", "transport": "stdio", "command": "..." }
    ]
  }
  ```

### 2. Token 分级
- 用户绑定 MCPHub 的**长期凭证**只存在 LibreChat 后端（加密落库），由云端管理后端负责维护、刷新。
- 每次开启 Agent 会话，后端向 MCPHub 换取**短期 session token**：绑定 `sid`、限定工具白名单、带过期时间。
- 短期 token 放进 runtime_config 下发 DSH；DSH 进程内不持久化任何 token，请求结束即失效。
- MCPHub 侧做真正的权限校验、配额、审计、高危拦截；DSH 的 MCP 连接器**只做协议转发，不做权限决策**，也不主动拉取用户权限或工具列表。

### 3. 硬性规则
1. DSH 只配置**唯一 MCP 入口**（MCPHub），禁止直连任何第三方 MCP。
2. 集群版 runtime_config 一旦混入 stdio 定义，DSH 会尝试 fork 本地进程并失败——必须在编排层过滤，不靠 DSH 报错兜底。
3. 编排层前置过滤工具白名单，减少无效调用；审计口径以 MCPHub 记录为准（uid/sid/tid/插件/动作/耗时）。
4. 桌面版与集群版**同一内核**，不产生分支代码。

---

## 八、DSH 插件机制：安装、加载与两种落地方案（未拍板）

> 本节区分两种常被混谈的「插件」。**MCP 工具**是协议调用，按用户/会话授权，引擎零安装；**DSH 插件（cordis 插件）**是进程内 npm 包代码，必然装在引擎侧，粒度只能到实例级。两种落地方案都记录在此，暂不选定。

### 1. DSH 插件 ≠ MCP 工具

| 维度 | DSH 插件（cordis 插件） | MCP 工具 |
|---|---|---|
| 本体 | npm 包，导出 `name/inject/Config/apply(ctx, config)` | 远端服务，暴露 `tools/list`、`call_tool` |
| 生效方式 | 被引擎进程 `import()` 进模块图，注册钩子（`agent/pre-step`、`agent/turn-stopping` 等） | 配地址 + token，协议调用 |
| 安装位置 | `profiles/<p>/node_modules`，清单写入 `dsh.profile.bundles` | MCPHub 侧，全局注册一次 |
| 作用 | 改引擎行为：注入上下文、拦截工具调用、改系统提示、写记忆 | 给引擎提供外部能力 |
| 差异化粒度 | **实例级（镜像 / Profile）** | 可按用户、按会话授权 |

关键边界：能按用户动态加载的必须是**数据**（提示词、工具 schema、config），不能是**代码**。这也是豆包只把「技能」做成数据、把工具放网关的原因。

### 2. 两级开关（均已源码验证）

**第一级 · 包级：是否在 bundles 清单里**

```json
{
  "dependencies": { "mem-reflect": "...", "policy-guard": "..." },
  "dsh": { "profile": { "bundles": [
    "@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless", "mem-reflect"
  ] } }
}
```

`policy-guard` 装着但不在清单里 → 不加载。代码里以 `enabled: bundles.includes(name)` 标记，`bundle && !enabled` 即「已安装未启用」，且 `dsh plugin` 更新包时保留该禁用选择（`preserveDisabled`）。【源码依据】`dsh-app-boot/lib/index.js:1167-1176`、`:1214-1223`

**第二级 · 插件行级：patch 行 `disabled: true`**

```yaml
- id: mem-reflect
  disabled: true
- id: policy-guard
  config:
    maxSteps: 12
```

bundle 已在清单，但可单独禁用某一行；telemetry 补丁与加载失败行的降级都用这个字段。【源码依据】`:1105-1109`、`:2334`

### 3. 四层 patch 叠加与分层配置的对应

由低到高：bundles 自带 patch → `profiles/<p>/cordis.patch.yml` → `$DSH_HOME/cordis.patch.yml` → `--patch`。【源码依据】README「The tree composes over an empty root」、`dsh-app-boot/lib/index.js:494-497`

映射到本项目的分层配置：bundles patch = 镜像基线；profile patch = 环境 overlay（构建时固定）；home patch = 平台全局（ConfigMap 挂载）；`--patch` = 会话/任务级（编排层按请求生成）。

### 4. 方案A：每用户 / 每会话独立 profile（真·按用户加载包）

- 目录：`$DSH_HOME/profiles/u-<uid>/`（或 `s-<sid>/`），`package.json` 的 bundles 按该用户插件清单生成
- node_modules 与共享 pnpm store 硬链，或用 `cp -al` 从模板复制，避免重复占盘
- 启动：`dsh --profile u-<uid> --patch /run/session/<sid>.yml`
- 可行性依据：`initProfile(dir, bundles)` 可程序化指定清单（`:611`）；`writeProfileBundles` 可改写（`:1188`）；CLI 支持非内置名创建 profile（`--from-default-profile`）
- 代价：profile 是文件级状态，多进程并发写会撞 profile 写锁，必须 per-user 甚至 per-session 隔离；用户间版本漂移导致能力不一致、排障困难；profile 目录 inode 膨胀；每个 profile 都要生成与校验
- 适用：用户数可控、确有「用户自带 hook 插件」诉求的场景

### 5. 方案B：模板化 profile + 会话级 patch（未拍板，倾向此项）

- 预置 3–5 套 profile 模板：`standard` / `cloud-pc` / `devops` / `desktop-local`
- 用户的「插件配置」= 选哪个模板 + `--patch` 中的 config 开关（含 `disabled`）
- LibreChat 只提供「授权与开关面板」，写的是授权表与配置数据，不往 node_modules 装包
- 优点：包集合收敛、版本统一、可回归、可灰度、无并发写锁问题
- 缺点：不能真正按用户装自定义包；用户自定义扩展需改做成 MCP 工具或独立实例
- 适用：共享池 + 离线交付 + 50 人规模（与既定容量口径一致）

### 6. 两方案对比

| 维度 | 方案A（per-user profile） | 方案B（模板 + patch） |
|---|---|---|
| 差异化粒度 | 包集合可按用户不同 | 仅 config 与开关 |
| 磁盘与镜像 | 目录膨胀，需硬链缓解 | 一套包，多模板共用 |
| 版本一致性 | 易漂移 | 强一致 |
| 并发安全 | profile 写锁冲突风险 | 只写临时 patch，无冲突 |
| 排障成本 | 高（需记录每用户包快照） | 低 |
| 冷启动 | 额外 profile 初始化开销 | 仅 patch 解析 |
| 用户自定义 hook | 支持 | 不支持，需转 MCP 或专属实例 |
| 适用规模 | 小规模、强定制 | 共享池、标准化交付 |

### 7. 两方案共同约束（headless 实测/源码依据）

- headless **每次调用一个进程**，插件实例不跨进程复用，内存态随进程退出丢失（Q6）——插件要存状态只能落盘或每轮从外部重拉
- headless / SDK / ACP 的 YAML **默认禁用 hmr**，但 profile patch 可重新启用；启用后业务插件可热替换而不重启，框架级依赖仍需重启（详见本节第 9 小节）
- 配置只来自各层 patch 行的 `config:`，插件自带 YAML 不会自动加载；YAML 不做 `${ENV}` 插值，环境变量只能在 `!!js` 里读 `process.env`（Q7）
- schema 校验失败对必需插件是**启动致命错误**，编排层生成 patch 前必须先过 schema 校验（Q7）
- `insert:` 行只能 `import()` **已安装包名**，包不在 node_modules 则加载失败
- 基线冷启动 1.4–1.6s，activate 671–1003ms（Q11），按用户加载越多、启动越慢，靠暖池掩盖

### 8. 层级澄清：ctx / Agent / 会话（单用户形态不需要多 ctx）

| 层 | 是什么 | 数量关系 |
|---|---|---|
| cordis ctx | 一套插件树（一个 profile 实例） | 单机单用户 = **1** |
| Agent | 一个会话（sessionId） | N |
| turn | 一次驱动 | 每会话串行 |

- `ctx.agents` 是 `AgentRegistry`，内部 `store = new Map()`，按 sessionId 存多个 live Agent，原生即支持多会话并存。**【源码依据】`dsh-agent/lib/index.js:322-323`**
- 同一会话有独占写句柄（`session/writer-held`）、被 subagent 占用时报 `session/agent-busy`，不同会话可并行；冷会话不激活 Agent，列表/历史只读持久化。**【依据】`dsh-api-session-controller/README.zh.md:34,44,65`**
- 因此**单机单用户形态 = 1 个 ctx + N 个 Agent**，与原生桌面版完全一致，不需要多 ctx。
- 多 ctx 只在「同一进程要同时承载多套插件集」时成立（多租户各装各包，或一个用户并行两个不同 profile 的引擎）。**多个 ctx 共存于同一 Node 进程未实测**，定时器、全局单例、env、fs 句柄均为进程级，属未验证风险。
- 同一用户多会话需要不同工具集时，走 **preset + 工具白名单**（数据层），不走多 ctx（代码层）。

### 9. 插件热替换（HMR）与重启边界

**默认关、可以开**：base 组合包在拿到 `profileContext` 时以 `root: []` 启用 HMR；headless / SDK / ACP 在 YAML 里默认禁用，profile patch 可重新启用：

```yaml
- id: hmr
  disabled: false
  config:
    root: ["."]
```

**启用后不需要重启的三类变化**（原文明确：「无需重启；不要求通过 root 监听源码」）：
1. 普通插件代码原地修改；
2. `node_modules` 下已安装包被原地替换或被另一次安装升级；
3. bundles 清单增删（manifest 变化触发重组）。

**机制四步**：文件指纹比较（inode/大小/mtime）→ 逐出模块缓存（沿 ESM 链接与 CJS `children` 传播）→ 停掉受影响的 Loader entry → `recomposeProfile()` 重新启动，由 Loader 导入当前文件。HMR 自身不 import 替换代码，因此已停用、已删除的 entry 不会执行新代码；替换实例激活失败会清理并恢复原实现，旧插件回滚。

**仍然必须重启的场景**：

| 场景 | 原因 |
|---|---|
| 宿主依赖变化（cordis / app-boot / loader，经 bin 链接静态导入） | 被标 pending，Plugin Manager 报 `restart-required` |
| 包目录被移动（`package-moved`） | resolution 变化 |
| 打包 worker loader / TSX loader / 自建 Worker 线程 | 这些不暴露 Node `loadCache` |
| 文件比较失败、无法确定变化 URL | 无法安全逐出 |
| 框架本体升级 | 超出插件热替换范围 |

**四个代价，需写进验收**：
1. **绕过版本兼容闸门**：兼容性检查只在启动/重组/preset 挂载时执行，Loader 导入模块时不检查，手动改过的包可绕过 `engines.dsh`。
2. **打断进行中的会话**：受影响的 entry 被 stop，正在使用该插件的 turn 会中断；需低峰执行或按会话调度。
3. **静态传播盲区**：对陈旧模块的动态 `import()` 下次调用才求值新文件，导入方仍跑旧逻辑；已存在的 Worker 各自保留缓存。
4. **监听成本**：profile 下每个符号链接都会扩大比较范围。

**对进程内嵌形态的意义**：这条把重启面从「整站」缩到「单插件」，只有框架升级需要整包发布窗口。client 侧（浏览器模块图）不由 Node 侧 HMR 负责，对应 `dsh-client-hmr`；社区同类插件（如 dsh-unlag 一类）宣称的「不重启换代码 + 重建界面」，原理大概率是「Node 侧 loader 热替换 + Client 侧 client-hmr 重挂载」两段组合，采用前应核对其 manifest 是否声明 `dsh.bundle`、是否依赖 loader 内部接口、是否对 `restart-required` 有兜底。

---

## 九、服务分级：编排层与引擎是否为两级（对照豆包）

结论：**豆包是部署两级、逻辑两级**，且实际更细。

| 层级 | 是否有独立数据 | 是否独立扩缩 | 是否独立故障域 |
|---|---|---|---|
| 接入网关（鉴权） | 无（只透传 uid） | 是 | 是 |
| 会话编排层（会话服务） | 有（会话、上下文、预设、配置、授权） | 是 | 是 |
| Headless 引擎池 | 无（入参即全部状态） | 是 | 是 |
| 工具网关（MCPHub） | 有（工具注册、凭证、审计） | 是 | 是 |
| 沙箱调度（云电脑执行端） | 无（只认 tid） | 是 | 是 |

判据是三条：**独立数据所有权、独立扩缩能力、独立故障域**。编排层持有状态、引擎只有算力，因此确属两级服务。

对照本项目三种部署形态（与插件方案是**两个独立决策维度**，不要混谈）：

| 形态 | 逻辑分层 | 部署分级 | 说明 |
|---|---|---|---|
| 方案A（远端引擎池） | 两层 | **两级** | 最接近豆包；编排服务与引擎可独立扩缩 |
| 方案B · localhost 松耦合 | 两层 | 同机两级 | 两个进程、接口清晰，同机部署，可平滑改指向远端 |
| 方案B · 进程内嵌 | 两层 | 一级 | 壳与引擎合并，部署最简，无法单独扩引擎 |

选择口径：要对标豆包、支持多用户独立扩缩 → 部署两级；要离线交付最简、单机为主 → 合并部署。

---

## 十、会话上下文与同步策略

- 全量上下文入参，禁增量：否则 Pod/进程漂移即失忆。
- 思考链、工具结果随流式返回由 LibreChat 拼接并落库；断点续传时由后端重新组装全量上下文。
- 窗口压缩在 DSH 内核执行前完成（原生能力），后端只存原始完整历史，不做压缩。
- 云端为准、本地为缓存；冲突以云端覆盖本地，避免多端串数据。
- 取消/超时：前端发 cancel → 后端透传 abort → DSH 终止循环；不应残留子进程。

---

## 十一、待敲定 / 待落地清单

| # | 事项 | 状态 |
|---|---|---|
| 1 | 集成方式：localhost 松耦合（默认） vs 进程内嵌入 | 倾向 localhost，待确认 |
| 2 | 并发：桌面串行 / 集群进程池（池大小、回收策略、空闲超时） | 已定方向，参数待定 |
| 3 | runtime_config 标准 JSON Schema（含 allow_stdio_mcp、plugin_whitelist、session_token、超时组） | 待出 |
| 4 | DSH 原生事件 → 前端消息模型的字段映射与外层协议定义 | 待出 |
| 5 | LibreChat 后端自研模块清单：编排器、预设服务、token 服务、文件网关客户端 | 待拆分排期 |
| 6 | MCPHub 短期 token 签发接口约定（换取、续期、吊销） | 待与内网侧对齐 |
| 7 | 预设表结构（system/tenant/user 三层）与工具 transport 标记规范 | 待出 |
| 8 | 工作区分层与文件流转（上传→工作区→沙箱→回传→下载）接口约定 | 部分在既有 workspace-archive-chain 文档中 |
| 9 | 桌面版本地 stdio MCP 白名单与安全边界 | 待定 |
| 10 | 进程池并发下的内存基线与 ARM64 实测 | 待测 |
| 11 | 插件加载粒度：方案A（per-user profile） vs 方案B（模板 + patch） | 未拍板，倾向 B |
| 12 | 服务分级：部署两级（编排服务 + 引擎池） vs 合并部署（壳内嵌引擎） | 未拍板，两维度独立决策 |
| 13 | 若走方案B：profile 模板清单与每套模板的 bundles 内容 | 待出 |
| 14 | 是否启用 hmr 作为插件热替换通道（含验收项：版本闸门绕过、进行中会话中断、Worker 场景） | 待定，倾向启用 |
| 15 | 多 ctx 共存可行性实验（仅当出现「同进程多套插件集」需求时才做） | 按需 |

---

## 十二、需要避免的做法（踩坑清单）

1. ❌ 让 DSH 自己查配置、拉 token、拉工具列表 → 内核被绑死到用户库与 MCP 账号体系，两种形态严重耦合。
2. ❌ 给每个用户起一个 DSH 实例 → 资源爆炸，无法做池化与弹性。
3. ❌ 把用户 JWT 透传给 DSH 或沙箱 → 违背不可信执行域原则。
4. ❌ 用户级配置写进 Pod 环境变量 → Pod 复用时串上下文。
5. ❌ 简单 `--no-web` 当 Headless → 引擎仍在读本地 preset、自己拉 MCP、自己存会话，不具备池化条件。
6. ❌ 集群版 runtime_config 里混入 stdio MCP → fork 失败、僵尸进程、安全风险。
7. ❌ 后端把 DSH 事件转译成 OpenAI 格式再喂前端 → 思考链与工具卡片信息丢失，已选路线②，不做该转译。
8. ❌ 把 DSH 插件当 MCP 工具处理 → 前者是进程内代码，只能实例级加载；误判成「配地址即用」会在共享池里踩版本漂移与串用户的坑。
9. ❌ 多个会话并发写同一个 profile 目录的 bundles 清单 → 撞 profile 写锁，出现半写入或加载错包。
10. ❌ 认为「改一个插件必须重启整个服务」 → 那是默认 headless 配置下的表现，不是平台限制；长驻 profile 开 hmr 后业务插件可热替换，只有框架级依赖与打包 worker 场景需重启。
11. ❌ 为「单用户多会话」去 boot 多个 ctx → 多会话用多 Agent 即可（1 ctx + N Agent）；多 ctx 只服务「同进程多套插件集」，且其共存安全性未实测。

---

## 十三、与既有文档的关系

- `docs/engine-adapter-contract-v0.md`、`docs/engine-api-contract.md`：引擎侧接口契约，本文的 runtime_config 与事件类型需回写进该契约。
- `docs/scheduler-phase1.md`：混合实例（暖池×8+会话 Pod）调度，集群版进程池上线后需与调度口径对齐。
- `docs/librechat-phase1.md`、`docs/portal-fork-baseline.md`：门户二开基线，本文明确了"只取交互层"的裁剪范围。
- `docs/workspace-archive-chain.md`：工作区与归档链路，对应本文第十一节第 8 项。
- `docs/dsh-plugin-runtime-facts.md`：DSH 插件运行时事实基线（Q1–Q12），本文第八节的包契约、两级开关、headless 约束均以该文实测结论为依据。
- `dsh-hmr/README.zh.md`：第八节第 9 小节的热替换机制、可热替换范围与 `restart-required` 场景，均引自该文。
- `dsh-api-session-controller/README.zh.md`：第八节第 8 小节的会话写锁、冷会话懒加载、多 tab 行为，均引自该文。
- `docs/engine-image-v1.md`：镜像交付口径，本文第八节两方案的 bundles 清单需与镜像构建流程对齐。
