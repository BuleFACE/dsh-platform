# 插件 UI 宿主规范 v2

| 项 | 内容 |
|---|---|
| 成文日期 | 2026-11-29 |
| 状态 | **已定**（v2 增量）。本文为可开工基线；v1 已验证口径原样保留，增补点逐条标注「v2 新增」；下游《前端二开与插件宿主-详细设计》第 6 章按本文落地实现 |
| 上游依据 | LibreChat二开架构与插件宿主-概要设计-v1 §4.2、ED-FE-04；设计总览-20261126 §3.2、§3.3、§3.4；说明书 §10.9.2、§10.9.6、§12.8.2；研究记录 `portal-ui-plugin-spec.md`（草案 v0，已由 v1 替代）；会话事件总线记录 `架构改造-会话事件总线-20261128.md` |
| 宿主事实 | 宿主是 fork 内的 LibreChat React 树：`packages/portal/librechat/client`（React `^18.2.0`、React DOM `^18.2.0`、Vite `^8.3.5`、TS `^5.9.3`、zod `^4.6.7`）；会话视图在同仓 `packages/chat` |
| 路线 | **方案 B**：自建 UI 插件规范 + 宿主，不兼容 DSH 原生 client 插件，只给迁移对照表（工作清单:22；二开概要 §1.3） |
| 产品原则 | 平台做一次宿主，插件作者写一次，用户只负责安装，不要求用户改前端 |
| 与 v1 关系 | v1（`插件UI宿主规范-v1.md`）保留不动；本文件是其全文升版。v1 已验证的 13 插槽表、manifest 字段表、校验规则、版本兼容、加载器、样式隔离、权限模型、市场闭环、四档落点、profile 关系、签名离线、DevEx、性能稳定性、Q8 六项全部保留；v2 增补：SlotCtx 三能力扩位（§2.4）、三权限位（§8）、插槽负载预算两列与 T-SLOT-04（§2.1、§14.5）、v1→v2 兼容闸门（§5.4） |

> 状态词口径（说明书 §3.3）：**已定 / 待实测 / 待裁决 / 不做**。本文不出现"待立项""后续再讨论"；证据不足处一律写「待实测」并附测法与判据。
>
> v2 偏差登记：SlotCtx 由 v1 的消息粒度单通道扩为三能力（projection / session-event / files-url），规范 v1→v2，对应前端偏差 **ED-FE-13**（见第 6 章 part-06-plugin-v2.md 偏差表）。

---

## 1 范围、边界与不做项

### 1.1 宿主位置

插件宿主长在 fork 的 LibreChat React 树内，不是独立前端工程（说明书 §10.9.6：市场页与会话界面同挂 LibreChat React 树）。宿主提供四件东西：具名插槽、manifest 校验、加载器、受限上下文 `SlotCtx`。插件产物是编译后的 React 组件 + 样式 + 清单，不持有壳、不持有路由、不直接读写宿主状态库。

### 1.2 明确不做

| 不做 | 结论 | 理由 | 代价 |
|---|---|---|---|
| 兼容 DSH 原生 `dsh-client-ui-*` 插件 | 不做 | 兼容层等于把 cordis client 运行时焊进本树，两侧升级都炸（方案 B；工作清单:22） | 原生界面插件需按本文迁移一次，见 §13.4 对照表 |
| iframe 微前端档 | 不做 | 样式不统一、交互弱、`postMessage` 通信成本高；不可信第三方本期不进内网市场（二开概要 §1.3；设计总览 §3.4） | 强隔离需求缺口由信任分级 + 错误边界 + 权限最小化承担，见 §8、§14 |
| Module Federation | 不做 | 内网离线 + 版本锁定场景下，MF 的远端容器与共享依赖协商收益为零、故障面为正（二开概要 §1.3） | 运行时换包能力受限，由 §6.2 的 P1 chunk 档兜底 |
| 插件自带 React 实例 | 不做（硬约束） | 双 React 实例导致 hooks 上下文丢失、函数组件状态崩溃 | 插件作者只能用 React 18.2 系 API，见 §6.3 |
| 插件直连引擎 / NATS / 四库 | 不做 | 前端只认 platform-core；引擎出站链路是服务端内部职责（说明书 §7.11） | 插件能力以 §8 授权清单为限 |
| 插件自行 fold 事件日志 | 不做（v2 硬约束） | 投影的 fold 与 asOfSeq 对齐是宿主职责；插件自行回放 / fold 日志会产生第二份派生状态，与宿主投影漂移，且重复消费增量帧 | 插件只能订阅宿主已 fold 好的投影值（§2.4.1）；确需逐帧处理的走 `onSessionEvent` 高级位（§2.4.2） |

### 1.3 能力边界

| 能力 | 结论 | 承载槽位 |
|---|---|---|
| 侧边栏按钮 / 标记 / 底部入口 | 已定 | `sidebar.top` / `sidebar.footer` / `sidebar.item.after` |
| 会话头部操作 | 已定 | `chat.header` |
| 空会话引导区扩展 | 已定 | `chat.empty` |
| 助手消息尾部预览块 | 已定 | `message.assistant.after` |
| 工具卡尾部扩展 | 已定 | `message.tool.after` |
| 输入区工具条 / 提示区 | 已定 | `composer.toolbar` / `composer.footer` |
| 右侧面板（团队视图：会话树 + 各节点流预览） | 已定 | `layout.right-panel` |
| 全局浮层 | 已定 | `layout.overlay` |
| 设置页分区 | 已定 | `settings.section` |
| 顶部横幅 | 已定 | `app.banner` |
| 订阅投影 key 变化 | 已定（v2） | 各槽经 `ctx.events.onProjection`；承载槽位见 §2.1 权限子集 |
| 订阅原始增量帧 | 已定（v2，高级） | 各槽经 `ctx.events.onSessionEvent`；仅明确需要逐帧处理的插件 |
| 文件可下载 / 预览 URL | 已定（v2） | 各槽经 `ctx.files.url(id)`；附件类槽位优先 |
| 替换核心交互（重写消息流、重写输入区） | 不做 | 走 fork 分支，不进插件体系 |
| 全局主题 / 皮肤覆写 | 不做覆写，只做 token 引用 | 样式规则见 §7 |

---

## 2 插槽清单定稿（13 个）

> 定稿依据：二开概要 ED-FE-04。草案 v0 的 `message.tool.before` 砍掉；`sidebar.top`、`chat.empty` 补入。插槽名一经发布即为契约：新增可，改名 / 删除必须走 v2 双挂，见 §5.3。
>
> **v2 插槽数量不变**：13 个一个不删、不降级、不"以后再说"。v2 只在槽位的负载分类与渲染预算上补两列（§2.1），并把事件 / 文件能力接到既有槽位的 `SlotCtx` 上（§2.4），不新增槽位。

### 2.1 总表

> 负载类型口径：**静态**＝挂载后不随会话流刷新；**低频更新**＝开合 / 切会话 / 配置变更时刷新；**高频流式**＝跟随 assistant 吐字与事件帧刷新；**树形导航**＝层级列表（会话树）展开 / 选中 / 节点计数刷新。一个槽可同时挂两类负载（如 `layout.right-panel`＝树形导航 + 高频流式）。
>
> 渲染预算口径：更新频率上限指宿主向该槽下发状态刷新的最高频次；单次渲染节点上限指单帧 DOM 节点数（含插件自渲染子树）。超预算走 §14.1 节流 / 降级。

| # | 插槽名 | 用途 | LibreChat 实际挂载点（文件 : 组件 / 位置） | 可用权限子集 | 允许的负载类型 | 渲染预算（更新频率上限 / 单次渲染节点上限） | 多实例 | 排序 / 互斥 |
|---|---|---|---|---|---|---|---|---|
| 1 | `sidebar.top` | 侧栏导航列顶部入口区 | `client/src/components/UnifiedSidebar/ExpandedPanel.tsx`：flex-col 容器（L154）内，折叠按钮与 `NewChatButton`（L174）之前 | `ui:navigate`、`ui:panel`、`events:projection` | 静态；低频更新（导航项计数） | 16 ms 首渲染；更新 ≤ 1 Hz；节点 ≤ 40 | 是，按 `order` 纵向排列 | `order` 升序；可同 `group` 互斥 |
| 2 | `sidebar.footer` | 侧栏底部按钮 / 状态区 | 同文件：`mt-auto` 底部块（L197–201），`AccountSettings` 之前或之后 | `ui:navigate`、`ui:panel`、`ui:notify`、`events:projection` | 静态；低频更新（状态徽标） | 16 ms；更新 ≤ 1 Hz；节点 ≤ 40 | 是，纵向排列 | 同上 |
| 3 | `sidebar.item.after` | 会话列表项尾部标记 | `client/src/components/Conversations/Convo.tsx`：行容器（L351）内，`ConvoLink` 与徽章之后、`ConvoActions` 容器（L494）之前 | `session:read`（该项只读摘要）、`events:projection` | 低频更新（单会话行状态） | 每实例 8 ms；更新 ≤ 2 Hz / 行；节点 ≤ 20；离屏不渲染 | 是，每会话行一实例 | 同行内 `order`；同 `group` 互斥 |
| 4 | `chat.header` | 会话头部操作簇（摘要入口） | `client/src/components/Chat/Header.tsx`：左侧 `flex-1` 簇（L112–141）与右侧 `shrink-0` 簇（L143–181）；插件按 `slot.order` 插入两簇之间 | `session:read`、`ui:navigate`、`ui:panel`、`ui:notify`、`events:projection` | 低频开合；静态（摘要入口展开 / 收起时刷新） | 16 ms；更新 ≤ 1 Hz；节点 ≤ 40 | 是，按 `order` 排列 | `order`；同 `group` 互斥 |
| 5 | `chat.empty` | 空会话引导列（问候语与输入框之间） | `client/src/components/Chat/Landing.tsx`：根容器（L165）内、问候列 `contentRef`（L168）与 composer 之间 | `ui:navigate`、`ui:panel` | 静态 | 16 ms；挂载后不随流刷新；节点 ≤ 60 | 是，纵向排列 | `order`；同 `group` 互斥 |
| 6 | `message.assistant.after` | 助手消息尾部（交付物卡片 / 回执块） | `packages/chat/src/components/messages/ContentRow.tsx`：`host.renderContentParts(...)` 之后、`notice` 之前（L179–182）；仅助手行 | `session:read`、`message:read`、`file:read`、`files:url`、`ui:notify`、`events:projection` | 高频流式（卡片随消息批次出现）；批量出现（一轮多交付物）；含预览缩略图 | 每实例 8 ms；随消息批次节流（§14.1）；节点 ≤ 60 / 卡；预览图懒加载 | 是，每条助手消息一实例 | 同消息内 `order`；同 `group` 互斥 |
| 7 | `message.tool.after` | 工具卡尾部扩展 | `client/src/components/Chat/Messages/Content/ToolCallGroup.tsx`：`ToolGroupBody`（L733–744）所在 Provider 区块收尾处，L751 闭合 `div` 之前 | `session:read`、`message:read`、`file:read`、`files:url` | 低频更新（工具态 pending → done/error） | 每实例 8 ms；更新 ≤ 2 Hz / 组；节点 ≤ 30；离屏不渲染 | 是，每工具组一实例 | 同工具组内 `order`；同 `group` 互斥 |
| 8 | `composer.toolbar` | 输入框上方工具条 | `client/src/components/Chat/Input/Composer/Bar.tsx`：按钮行 `rowRef`（L401），`Palette(+)`（L404）与右侧 `controlsRef` 簇（L452）之间 | `ui:panel`、`ui:notify`、`session:read` | 静态 | 16 ms；节点 ≤ 30 | 否，每 pane 单实例 | `order`；同 `group` 互斥 |
| 9 | `composer.footer` | 输入框下方提示区 | `client/src/components/Chat/Input/ChatForm.tsx`：`ComposerField`（L838）之后的提示区（L876–897 提示段；`hints` 位 L800） | `ui:notify`、`ui:panel` | 静态；低频更新（草稿态提示） | 16 ms；更新 ≤ 1 Hz；节点 ≤ 30 | 否，每 pane 单实例 | `order`；同 `group` 互斥 |
| 10 | `layout.right-panel` | 右侧面板（团队视图：会话树 + 各节点流预览；与 Artifacts / 子代理 / 侧边聊互斥同位） | `client/src/components/Chat/Presentation.tsx`：`SidePanelGroup panel={panelElement}`（L263）；`panelElement` 合成位 L250 | `session:read`、`ui:panel`、`ui:navigate`、`storage:kv`、`events:projection`、`events:session` | **树形导航（会话树：展开 / 选中 / 节点计数）+ 高频流式（各节点流预览）** | 首渲染 32 ms；树结构更新 ≤ 5 Hz；流预览跟随宿主批次合并；节点 ≤ 500（树 + 可见节点预览）；帧率判据见 T-SLOT-04 | 否，单实例 | 同 `group` 互斥：同组只渲染 `order` 最小且启用者 |
| 11 | `layout.overlay` | 全局浮层（模态 / 抽屉 / 全屏覆盖） | **待实测**：`client/src/routes/Root.tsx` pane 容器（L209–215）内挂 React portal 全局浮层容器。LibreChat 现有浮层各自走 Ariakit portal，无统一 overlay 根节点 | `ui:panel`、`ui:navigate`、`ui:notify` | 静态；低频更新（浮层内表单 / 列表） | 首渲染 32 ms；更新 ≤ 2 Hz；节点 ≤ 200 | 是，按 `order` 堆叠 | `order`；层级由 portal 容器统一管理 |
| 12 | `settings.section` | 设置页新增分区 / 控制项 | `client/src/components/Nav/Settings/registry.tsx`：`registry: SettingEntry[]` 追加条目；渲染链路 `Dialog.tsx` → `Content.tsx` → `Section.tsx` | `storage:kv`（仅写本插件配置段）、`session:read` | 静态 | 16 ms；节点 ≤ 100 | 是，按 `tab` / `section` 归组 | 条目内 `order`；同 `section` 顺序排列 |
| 13 | `app.banner` | 顶部横幅条 | `client/src/routes/Root.tsx`：`<Banner onHeightChange={...} />`（L189）同级 | `ui:notify`、`ui:navigate` | 低频更新（横幅文案 / 状态） | 16 ms；更新 ≤ 1 Hz；节点 ≤ 30 | 是，纵向堆叠 | `order`；同 `group` 互斥 |

**锚点插入方式分级**：

| 级别 | 含义 | 涉及插槽 |
|---|---|---|
| 已有 React 子节点锚点 | 在既有组件 JSX 内插 `<Slot/>` 组件，随宿主树挂载 | 1–10、12、13 |
| 需新建容器锚点 | 宿主侧补一个 portal 容器（React portal 到 Root 节点）；若上游组件重构导致锚点丢失，兜底为 MutationObserver 按 `data-slot` 标记重挂 | 11 `layout.overlay` |

**重点槽位负载说明（v2 新增）**：

- **`layout.right-panel`（团队视图）**：团队 = 会话树 + 各节点自己的流。子智能体是独立 Session（独立 sessionId / 独立日志），团队视图必须用树形导航承载层级，各节点挂自己的流预览；不得塞进消息流——LibreChat 消息是扁平单链（`parentMessageId`），装不下树。入口在 `chat.header` / 侧栏，主体在右面板。预算：树结构变更与流预览刷新分两路节流，树重渲染不连带全量流预览；帧率与掉帧判据见 T-SLOT-04。
- **`message.assistant.after`（交付物卡片）**：交付物可一轮批量出现；卡片含预览缩略图 / 摘要。数据源双层：presented（助手消息内已呈现的交付物）为主，workspace / changes 清单兜底（详见第 6 章 §6.4）。预览 / 下载走 `files.url`；Office 类默认只给下载。
- **`chat.header`（摘要入口）**：低频开合，只放入口按钮 / 摘要徽标；展开态内容进 `layout.right-panel` 或 `layout.overlay`，不在头部簇内挂高频流。

**待实测项**：

| 编号 | 待测锚点 | 测法 | 判据 |
|---|---|---|---|
| T-SLOT-01 | `layout.overlay` 全局 portal 容器在 Root 树中的落点与 z 序 | 在本地起门户，于 Root pane 内注册一个测试浮层插件，记录挂载节点、堆叠层级与 Ariakit 弹窗的层级关系 | 浮层可覆盖会话区且不遮挡 Header 工具簇；关闭后节点从 DOM 移除；上游组件重构后锚点存活检查脚本可探测 |
| T-SLOT-02 | `composer.footer` 提示区在窄屏 / 空草稿态的换行行为 | Playwright 三档宽度（窄 / 中 / 宽）各渲染一次测试插件 | 插件块不挤占发送按钮位；空草稿态不出现幽灵高度 |
| T-SLOT-03 | `sidebar.item.after` 在虚拟列表离屏回挂时的组件复用 | 长会话列表滚动过屏再回滚 | 离屏行组件卸载、回挂重建；无残留监听与样式泄漏 |
| T-SLOT-04 | `layout.right-panel` 在高频流 + 树导航下的实测帧率与掉帧（v2 新增） | 本地起门户，注册一个团队视图样例插件：构造一棵 ≥ 20 节点的会话树，选中节点挂一轮 assistant 流式输出（≥ 30 s，逐 chunk 帧）；Playwright trace + 性能面板记录主线程帧率、掉帧占比、树重渲染次数、单帧节点数；重复冷启动 / 切节点 / 折叠展开各 5 轮 | 60 fps 基准下掉帧 < 5%；树结构刷新不触发整面板重渲染；单帧 DOM 节点 ≤ 500；流预览 P95 渲染 ≤ 16 ms；切选中节点后 100 ms 内新节点预览上屏；超预算帧被宿主节流合并，不卡死会话流 |

### 2.2 插槽 props 契约（TypeScript）

公共上下文 `SlotCtx`（字段受 §8 权限裁剪；未声明权限的字段为 `undefined`）：

```ts
// 宿主提供的受限上下文；插件只读，禁止保留游离引用跨渲染使用
interface SlotCtx {
  plugin: { id: string; manifest: PortalManifest };
  session: { id: string; title?: string; model?: string; endpoint?: string; agentId?: string | null } | undefined;
  messages: { getMessage(id: string): ViewMessage | undefined; subscribe(cb: () => void): () => void } | undefined;
  events: {
    onProjection(key: string, cb: (value: unknown, meta: ProjectionMeta) => void): () => void; // v2 推荐路径，§2.4.1
    onSessionEvent(cb: (frame: SessionEventFrame) => void): () => void;                        // v2 高级能力，§2.4.2
    onMessage(cb: () => void): () => void;                                                     // v1 粗粒度兼容位，§2.4.4
  } | undefined;
  files: { read(id: string): Promise<ArrayBuffer>; url(id: string): Promise<FileUrlResult> } | undefined;
  api: { call(route: string, payload?: unknown): Promise<unknown> } | undefined;
  host: {
    notify(i: { level: 'info' | 'warn' | 'error'; text: string }): void;
    openPanel(name: string, props?: Record<string, unknown>): void;
    navigate(path: string): void;
  } | undefined;
  kv: { get<T = unknown>(key: string): T | undefined; set<T = unknown>(key: string, value: T): void } | undefined;
  theme: { mode: 'light' | 'dark'; tokens: Record<string, string> };
}

interface ProjectionMeta { asOfSeq: number; stale: boolean; source: 'snapshot' | 'event'; }
interface SessionEventFrame {
  kind: 'session-event' | 'assistant-stream'; seq: number; sessionId: string;
  attemptId?: string; revision?: number; index?: number; payload: unknown; receivedAt: number;
}
interface FileUrlResult {
  url: string; expiresAt: number; revoked: boolean;
  code?: 'ok' | 'file-not-found' | 'file-revoked' | 'permission-denied'; name?: string; mime?: string;
}
interface ViewMessage {
  messageId: string; role: 'user' | 'assistant' | 'system'; createdAt?: string; model?: string;
  text?: string; attachments?: Array<{ id: string; name: string; url?: string }>;
}
```

> 类型字段释义：`ProjectionMeta.asOfSeq`＝该投影值对应的事件序号（宿主对齐，插件只读不推算）；`stale`＝本地投影落后基线（冷重建 / 重连恢复期）；`source`＝首帧来自全量快照还是增量帧。`SessionEventFrame` 带归属 `sessionId` 与 `attemptId` / `revision` / `index`；`FileUrlResult.expiresAt` 为有效期截止（epoch ms），`revoked=true` 时 `url` 为空。

各插槽入参：

| 插槽名 | 组件 props 类型 |
|---|---|
| `sidebar.top` | `{ ctx: SlotCtx }` |
| `sidebar.footer` | `{ ctx: SlotCtx }` |
| `sidebar.item.after` | `{ ctx: SlotCtx; item: { conversationId: string; title: string; endpoint?: string; isActive: boolean; unseen: boolean } }` |
| `chat.header` | `{ ctx: SlotCtx }` |
| `chat.empty` | `{ ctx: SlotCtx }` |
| `message.assistant.after` | `{ ctx: SlotCtx; message: ViewMessage }` |
| `message.tool.after` | `{ ctx: SlotCtx; tool: { toolCallId: string; name: string; state: 'pending' \| 'done' \| 'error'; status?: string; summary?: string } }` |
| `composer.toolbar` | `{ ctx: SlotCtx; composer: { draft: string; files: Array<{ id: string; name: string }>; disabled: boolean } }` |
| `composer.footer` | `{ ctx: SlotCtx; composer: { draft: string; disabled: boolean } }` |
| `layout.right-panel` | `{ ctx: SlotCtx; panel: { open: boolean; close(): void } }` |
| `layout.overlay` | `{ ctx: SlotCtx; overlay: { open: boolean; close(): void; position: 'center' \| 'bottom' \| 'side' } }` |
| `settings.section` | `{ ctx: SlotCtx; config: Record<string, unknown>; setConfig(patch: Record<string, unknown>): void }` |
| `app.banner` | `{ ctx: SlotCtx; banner: { dismiss(): void } }` |

### 2.3 上下文来源（宿主侧真实接线，不是假想库）

| 数据 | 宿主来源（已核源码） | 插件可见面 |
|---|---|---|
| 当前会话摘要 | 主源：`ChatContext`（`@librechat/chat/react`，`packages/chat/src/react/chat/context.ts`）的 `conversation: TConversation \| null`；路由兜底：react-router-dom `useParams()` 的 `/c/:conversationId`；recoil 兜底：`store.conversationByIndex(0)` / `conversationIdByIndex(0)`（`client/src/store/families.ts` atomFamily / selectorFamily） | 只暴露 §2.2 的只读摘要字段 |
| 消息缓存 | `ChatContext.getMessages(messagesKey)` / `subscribeMessages` / `getMessagesRevision()`（`packages/chat/src/react/chat/contract.ts`） | `ctx.messages` 只读句柄，不暴露数组引用 |
| 投影帧（v2） | 宿主桥接层消费事件桥三路：projection（`ProjectionSnapshot` 全量 + `asOfSeq`，`onChanged` / `onEventChanged` 订阅；projcache 三处必写；`coldSnapshot` 冷重建）、session/event、assistant-stream；详见第 6 章 §6.2 | `ctx.events.onProjection` 订阅 key 值；`ctx.events.onSessionEvent` 拿原始帧 |
| 主题 | 宿主 `data-theme` / 根 class 与 CSS token 变量 | `ctx.theme` 只读 |
| 服务端数据 | `@tanstack/react-query` v4 hooks（`client/src/data-provider`）；另有 recoil 旧 atom、jotai 新 atom 并存 | 插件不直连 query cache / atom；需要的数据经 `ctx.api.call` 走 allowlist 路由 |

> 状态库事实：LibreChat client 同时存在 recoil `^0.7.7`（旧 UI atom，`client/src/store/*`）、jotai `^2.12.5`（新 atom，如 `store/navigation.ts`、`settingsOpenAtom`）、`@tanstack/react-query` v4（服务端态）、swr 并存。插件禁止直接订阅其中任何一个；宿主桥接层在 §5.4 / 第 6 章实现。

### 2.4 SlotCtx 事件与文件能力（v2 新增）

> v1 的 `SlotCtx` 事件面只到"消息"粒度（`messages.subscribe` / 既有 `onMessage` 位），撑不住三类功能：① 订阅某个业务投影值及其变化（交付物清单、节点状态、计数徽标）；② 少数插件需要逐帧处理原始增量（流式排版、逐 chunk 高亮、自研流预览）；③ 附件预览 / 下载需要可访问的 URL，而 `files.read(id)` 只返回 `ArrayBuffer`。v2 为此扩三个能力，权限模型见 §8。

#### 2.4.1 `events.onProjection(key, cb)` —— 推荐路径（权限 `events:projection`，默认最小权限）

- **语义**：订阅投影帧某个 key：回调首帧给当前值（来自全量 `ProjectionSnapshot`）+ `asOfSeq`；后续帧给新值与新 `asOfSeq`。宿主负责把事件日志 fold 成投影并维护 asOfSeq 对齐；**插件不得自己 fold 日志**，不得自行回放事件流重建状态。
- **对齐与重建**：进入会话 / 重连时宿主先给冷快照（`coldSnapshot` 冷重建：全量投影 + 基线 seq），再追增量帧；本地投影落后基线时 `meta.stale = true`，插件呈现加载 / 陈旧态，不得拿旧值当最终态。
- **key 白名单**：可订阅 key 由宿主桥接层枚举（交付物清单、会话树节点、节点运行态等）；未登记 key 订阅返回空订阅器并记审计。
- **节流与清理**：更新合并到宿主批次内下发，同一 key 一帧内多次变更只发最新值（最终一致）；返回取消订阅函数，槽位卸载时宿主统一释放（§14.3）。

#### 2.4.2 `events.onSessionEvent(cb)` —— 高级能力（权限 `events:session`，需显式声明）

- **语义**：原始增量帧通道：`session/event`（逐事件）+ `assistant-stream`（逐 chunk）。帧带归属 `sessionId`、`seq`、`attemptId` / `revision` / `index`；宿主不做业务 fold，原样裁剪后下发。
- **适用面**：**只给明确需要逐帧处理的插件**：自研流式排版、逐 chunk 高亮 / 计数、观察事件序列本身的诊断类插件。常规卡片 / 徽标 / 树视图一律走 `onProjection`。
- **边界与异常**：子智能体是独立 Session（独立 sessionId / 日志），跨子会话帧以 `sessionId` 区分归属，宿主不替插件归并成树；本通道不提供全量快照，基线态先用 `onProjection` / `messages` 取首帧。高频帧在宿主侧批次合并与节奏控制（第 6 章 §6.2.3）；回调异常由桥接层捕获归一，不向消息流抛错；清理同 §2.4.1。

#### 2.4.3 `files.url(id)` —— 可下载 / 可预览 URL（权限 `files:url`，需显式声明）

- **语义**：在 `files.read(id)`（ArrayBuffer）之外，返回可直接用于 `<img>` / `<a download>` / 预览组件的签名 URL；句柄边界与 `file:read` 一致：仅当前会话附件白名单，路径不逃逸。
- **签名 / 有效期**：URL 由服务端短时签发（带过期 `exp`、资源 id、作用域签名），前端不持有长期令牌；默认 TTL 与续期见 T-FILE-01，临期由宿主在已渲染卡片上提示续期，插件不缓存死链。
- **被吊销表现**：文件删除 / 权限回收 / 会话结束后签名失效：`url()` 返回 `code: 'file-revoked'`（或 `'file-not-found'` / `'permission-denied'`），`revoked = true`、`url` 为空；已渲染卡片收到吊销通知后切"不可用"占位态，不把死链当可点；死链请求返回 403 / 410 结构化错误，走宿主错误归一。
- **能力分级**：预览（图片 / 文本 / 音视频）与下载共用同一 URL；Office 类（docx / xlsx / pptx 等）宿主默认只给下载、不内嵌预览（第 6 章 §6.4.3）。

#### 2.4.4 `onMessage` —— 粗粒度兼容位（保留，不推荐新插件使用）

v1 的消息写回通知（`messages.subscribe` / `onMessage`）保留为兼容位，不删除。它为何不足以承担 v2 功能：

| 不足 | 说明 |
|---|---|
| 拿不到 turn 边界 | 回调只通知"消息缓存写回"，不区分一个 turn 的开始 / 结束、attempt 结算；插件无法判断一轮交付是否完成 |
| 拿不到交付物与改动 | 不区分消息正文、交付物卡片、workspace / changes 改动；插件要自己在文本里猜产物，脆弱且跨版本漂移 |
| 拿不到投影全量 | 只给当前会话消息缓存写回事件，拿不到结构化投影（节点树、运行态、交付物清单），也拿不到 asOfSeq 对齐口径 |
| 粒度错位 | 高频吐字阶段逐消息回调迫使插件自己做节流合并，重复实现宿主已有批次逻辑 |

新插件按功能选通道：结构化状态 → `onProjection`；逐帧处理 → `onSessionEvent`；只需要"当前会话有没有新消息"这类粗通知 → `onMessage`（兼容位）。

---

## 3 manifest 规范

### 3.1 字段表

| 字段 | 类型 | 必填 | 取值域 / 规则 | 校验失败行为 |
|---|---|---|---|---|
| `id` | `string` | 是 | 反向域名式：`^[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)+$`；全宿主唯一；上架后不可变 | 拒绝上架；加载失败码 `manifest/schema` |
| `name` | `LocalizedText` | 是 | `{ zh: string; en?: string }` 或纯字符串；非空 ≤ 40 字符 | `manifest/schema` |
| `version` | `string` | 是 | SemVer `^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$` | `manifest/schema` |
| `description` | `LocalizedText` | 否 | ≤ 200 字符 | 截断记录，不拒 |
| `author` | `{ name: string; url?: string }` | 否 | url 必须为内网相对路径或 `mailto:`；外链拒绝 | `manifest/schema` |
| `icon` | `string` | 否 | 包内相对路径；解码后 ≤ 32 KiB；`data:` 内联仅允许 SVG | `manifest/schema` |
| `engines.portal` | `string` | 是 | SemVer 范围（`>=x <y` / `^x.y` / `~x.y`）；与宿主 portal 版本闸门比对 | 加载码 `manifest/engines-portal`；市场标注不兼容 |
| `engines.react` | `string` | 是 | 固定对齐宿主：`^18.2.0`；写别的范围直接拒 | `manifest/engines-react` |
| `entry.type` | `'module' \| 'builtin'` | 是 | `builtin`：构建期打包档；`module`：运行时 chunk 档（P1） | `manifest/schema` |
| `entry.component` | `string` | 是 | 包内相对路径，默认导出 React 组件；不得指向包外 | `manifest/schema` |
| `entry.style` | `string` | 否 | 包内相对 CSS 路径 | `manifest/schema` |
| `entry.assets` | `string[]` | 否 | 包内相对路径白名单；字体 / 图片；禁远程 URL | `manifest/schema` |
| `slots` | `SlotEntry[]` | 是 | 至少 1 项；见下 | `manifest/schema`；槽名非法 `manifest/slot-unknown` |
| `slots[].name` | `string` | 是 | 必须在 §2.1 十三槽白名单内 | `manifest/slot-unknown` |
| `slots[].order` | `number` | 否 | 默认 100；整数，`-10000..10000` | `manifest/schema` |
| `slots[].group` | `string` | 否 | 同组互斥标识；`^[a-z0-9-]+$` | `manifest/schema` |
| `slots[].component` | `string` | 否 | 覆盖 `entry.component` 的槽级组件路径 | `manifest/schema` |
| `slots[].permissions` | `PermissionKey[]` | 否 | 必须是 §8 枚举子集；槽级再裁剪 | `manifest/permission-unknown` |
| `permissions` | `PermissionKey[]` | 否 | 全局声明键；与槽级并集；逐项枚举校验。v2 新增 `events:projection` / `events:session` / `files:url` 三键，见 §8.1 | `manifest/permission-unknown` |
| `styles` | `object` | 否 | `{ scoped: true; layers?: string[]; tokens?: string[] }`；`scoped` 必须为 `true` | `manifest/schema` |
| `trust` | `'builtin' \| 'verified' \| 'untrusted'` | 是 | 决定加载档与沙箱强度；`untrusted` 本期不进上架清单 | `manifest/schema` |
| `integrity` | `object` | 服务端填 | `{ sha256?: string; signature?: string; signer?: string; issuedAt: string }`；前端只读，不得自算 | 不符码 `manifest/integrity-mismatch` |
| `configSchema` | `object` | 否 | JSON Schema（volatile），供 `settings.section` 自动渲染表单；字段类型 / 必填 / 枚举 / 默认值 | `manifest/schema` |
| `ui.preview` | `string` | 否 | 市场卡片预览图，包内相对路径 | `manifest/schema` |

**SlotEntry 补充约束**：同一插件可挂多个槽；同一槽可被同一插件注册多个组件条目；`entry.component` 与 `slots[].component` 至少一处有效。

**v2 权限声明补充约束**：

- `events:session` 属高级能力：上架前在市场条目标注"订阅原始事件帧"；审核口径比普通权限严（§9.1 标签）。
- `files:url` 与 `file:read` 独立：声明 `files:url` 隐含具备 `file:read` 句柄边界校验，但反向不成立；只声明 `file:read` 的插件拿不到 URL。
- 权限只减不增：运行时不可申请新权限；需要 `events:session` / `files:url` 必须在 manifest 显式声明并发版本过审（§8.2 第 2 条）。

### 3.2 JSON Schema（zod 可执行版本）

> 运行环境 zod `^4.6.7`（宿主 `package.json` 实查）。下面为可直接编译的 zod 定义，字段语义与 §3.1 一一对应；v2 增量为 `PermissionKey` 枚举三键与 §2.2 类型。

```ts
import { z } from 'zod';

const LocalizedText = z.union([
  z.string().min(1).max(200),
  z.object({ zh: z.string().min(1).max(40), en: z.string().max(40).optional() }),
]);

const SlotName = z.enum([
  'sidebar.top', 'sidebar.footer', 'sidebar.item.after',
  'chat.header', 'chat.empty',
  'message.assistant.after', 'message.tool.after',
  'composer.toolbar', 'composer.footer',
  'layout.right-panel', 'layout.overlay',
  'settings.section', 'app.banner',
]);

const PermissionKey = z.enum([
  // v1 既有键
  'session:read', 'message:read', 'file:read', 'api:call',
  'clipboard:write', 'ui:notify', 'ui:panel', 'ui:navigate',
  'storage:kv', 'ui:config',
  // v2 新增三键
  'events:projection', 'events:session', 'files:url',
]);

const SlotEntry = z.object({
  name: SlotName,
  order: z.number().int().min(-10000).max(10000).default(100),
  group: z.string().regex(/^[a-z0-9-]+$/).optional(),
  component: z.string().optional(),
  permissions: z.array(PermissionKey).optional(),
});

export const PortalManifest = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)+$/),
  name: LocalizedText,
  version: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/),
  description: LocalizedText.optional(),
  author: z.object({ name: z.string().min(1), url: z.string().optional() }).optional(),
  icon: z.string().optional(),
  engines: z.object({
    portal: z.string().min(1),
    react: z.string().refine((v) => /^\^?18\.2\./.test(v), {
      message: 'engines.react 必须对齐宿主 React 18.2 系',
    }),
  }),
  entry: z.object({
    type: z.enum(['module', 'builtin']),
    component: z.string().min(1),
    style: z.string().optional(),
    assets: z.array(z.string()).optional(),
  }),
  slots: z.array(SlotEntry).min(1),
  permissions: z.array(PermissionKey).optional(),
  styles: z.object({
    scoped: z.literal(true),
    layers: z.array(z.string()).optional(),
    tokens: z.array(z.string()).optional(),
  }).optional(),
  trust: z.enum(['builtin', 'verified', 'untrusted']),
  integrity: z.object({
    sha256: z.string().optional(),
    signature: z.string().optional(),
    signer: z.string().optional(),
    issuedAt: z.string().optional(),
  }).optional(),
  configSchema: z.record(z.unknown()).optional(),
  ui: z.object({ preview: z.string().optional() }).optional(),
});

export type PortalManifest = z.infer<typeof PortalManifest>;
```

**zod 增量校验（v2）**：① `events:session` 属高级权限，上架检查要求 `trust` 不为 `untrusted`，否则 `manifest/permission-elevated`；② 声明 `files:url` 不强制 `file:read`，句柄边界仍按附件白名单校验，schema 不做并集推导。

### 3.3 示例 manifest

```json
{
  "id": "com.example.preview-card",
  "name": { "zh": "回答预览卡", "en": "Answer Preview Card" },
  "version": "1.1.0",
  "engines": { "portal": ">=1.0 <2", "react": "^18.2.0" },
  "entry": { "type": "builtin", "component": "./dist/index.js", "style": "./dist/style.css" },
  "slots": [
    {
      "name": "message.assistant.after",
      "order": 10,
      "permissions": ["message:read", "file:read", "files:url", "events:projection"]
    }
  ],
  "permissions": ["session:read"],
  "styles": { "scoped": true },
  "trust": "verified",
  "author": { "name": "平台组" }
}
```

团队视图（右面板）同理：槽位 `layout.right-panel`，权限 typically `session:read` + `events:projection` + `events:session` + `storage:kv`，全局补 `ui:panel` / `ui:navigate`。

---

## 4 校验规则

### 4.1 三层校验

| 层 | 时机 | 校验内容 | 不过处置 |
|---|---|---|---|
| 构建期 / 上架前 | 市场索引生成、门户打包 | §3.2 schema；槽名白名单；权限枚举；engines 闸门；样式 lint（§7.4）；`entry` 路径存在性；高级权限（`events:session`）标注与信任级比对 | 拒绝上架（索引不落盘，对齐 `scripts/market/gen-index.mjs` 自检不过不落盘的既有口径）；打包期样式 lint 失败中断构建 |
| 安装期（服务端） | `installBundle` 链路，说明书 §10.9.2、§12.8.2 | 白名单比对；manifest 复校；完整性校验（§12）；依赖闭包 | 拒绝安装并计数；失败回滚快照（说明书 §10.9.2） |
| 加载期（宿主） | 前端读取清单、挂载前 | schema 复校；槽名 / 权限复校；engines 与宿主版本比对；integrity 白名单比对；v1 旧 manifest 按 §5.4 闸门判定 | 该插件降级为占位，不崩宿主；记入审计，见 §9.4 |

### 4.2 语义校验规则

| 规则 | 说明 | 失败码 |
|---|---|---|
| 槽名白名单 | `slots[].name` 必须等于 §2.1 十三具名之一；未注册槽位不允许出现 | `manifest/slot-unknown` |
| 权限枚举 | `permissions` 与槽级 `permissions` 必须在 §8 枚举内；不允许自定义权限键 | `manifest/permission-unknown` |
| engines 闸门 | `engines.portal` 与宿主 portal 版本做 SemVer 范围比对；`engines.react` 必须 `^18.2.0` | `manifest/engines-portal` / `manifest/engines-react` |
| 样式作用域 | `styles.scoped === true`；禁全局选择器；禁无作用域 `position: fixed` 全屏覆盖（`layout.overlay` 槽内除外，且必须挂宿主 portal 容器） | `manifest/style-global-selector` / `manifest/style-fixed-overlay` |
| 路径安全 | `entry.*` / `assets` / `icon` / `ui.preview` 为包内相对路径；禁止 `..` 逃逸、禁止远程 URL | `manifest/schema` |
| 依赖声明 | 共享依赖必须在 §6.3 `PORTAL_MODULES` 表内由宿主 external；表内模块插件不得打包自带 | 构建期警告转错误（见 §6.3） |
| v1 闸门（v2） | v1 插件 manifest 无 `engines.portal` 次版本声明或声明范围不覆盖 v2 宿主：按 §5.4 降级规则处理，不静默失效 | `manifest/engines-portal` |

### 4.3 失败码总表（前端可判定）

| 失败码 | 阶段 | 用户可见表现 |
|---|---|---|
| `manifest/schema` | 校验 | 市场详情标注"清单格式错误"；加载位留空占位 |
| `manifest/slot-unknown` | 校验 | 同上，附未知槽名 |
| `manifest/permission-unknown` | 校验 | 同上，附未知权限键 |
| `manifest/permission-elevated` | 上架期 | 含高级权限但信任级不足；拒绝上架，提示走审核 |
| `manifest/engines-portal` | 校验 / 加载 | 标注"与当前门户版本不兼容"，不可启用 |
| `manifest/engines-react` | 校验 | 标注"React 版本不兼容"，不可启用 |
| `manifest/style-global-selector` | 构建期 | 拒绝上架；不进入用户可见分支 |
| `manifest/style-fixed-overlay` | 构建期 | 拒绝上架 |
| `manifest/integrity-mismatch` | 安装期 / 加载期 | 拒绝启用；提示"完整性校验未通过"，记审计 |
| `runtime/load-failed` | 加载期 | 插件位降级占位；我的插件列表标"加载失败"，可重试 |
| `runtime/render-error` | 渲染期 | 错误边界捕获，单槽降级占位；不影响其余插件与会话渲染 |
| `runtime/timeout` | 渲染期 | 超渲染预算降级占位，见 §14.1 |
| `runtime/permission-denied` | 调用期 | 未声明权限被调用：结构化错误码返回插件；插槽降级空态 / 禁用；记审计；不静默放行（§8.2） |
| `runtime/file-revoked` | 调用期 | URL 已吊销 / 不可用：卡片切不可用占位；记审计（§2.4.3） |

---

## 5 版本兼容策略

### 5.1 闸门语义

| 项 | 结论 | 规则 |
|---|---|---|
| portal 版本闸门 | 已定 | `engines.portal` 为 SemVer 范围；宿主按自身 portal 版本做比对。`>=x <y` 表示兼容大版本 y 之前；`^x.y` 允许同大版本次版本升级；不满足则 `manifest/engines-portal` |
| React 对齐 | 已定 | 宿主 React 18.2 系；`engines.react` 固定 `^18.2.0`；插件 external 宿主实例，禁止自带（§6.3） |
| 插槽契约版本 | 已定 | 插槽契约随 portal 版本走；**新增**槽位 / 新增可选 props 属次版本兼容；**改名 / 删除 / props 变必填或类型收窄**属主版本破坏，必须走 v2 前缀并在迁移期双挂 |

### 5.2 兼容矩阵生成

上架期由索引生成器产出兼容矩阵：宿主版本清单 × 各插件 `engines` 范围，市场页标注"兼容 / 不兼容 / 未知"。矩阵数据来自 manifest 声明，不执行插件代码。宿主版本号在启动时写入 `SlotCtx.plugin` 与启动配置，加载期复校一次。

### 5.3 契约演进规则

1. 新增槽位：次版本发布，旧插件不受影响。
2. 新增可选 props：次版本发布；旧插件忽略新字段。
3. 改名 / 删除槽位：主版本发布；旧名在一个大版本内双挂（旧槽渲染指向新槽），双挂期内给迁移告警；到期移除。
4. 权限键收紧：旧声明保留但字段置 `undefined`，新权限键随次版本发布。
5. 上游组件重构导致锚点漂移：跑插槽点存活检查（对照 §2.1 文件与组件名），锚点丢失的槽位标 T-SLOT 待实测项，不静默消失。

### 5.4 v1 → v2 宿主加载 / 降级规则（v2 新增）

> 口径：v1 插件在 v2 宿主上必须有明确的加载或降级结论，**不许"静默失效"**——要么按兼容位正常加载，要么在市场 / 列表给出不可用原因，不能出现"勾选了但没反应、也没提示"。

| 场景 | 判定 | v2 宿主行为 |
|---|---|---|
| v1 manifest 字段 | v1 既有字段（id / name / version / entry / slots / permissions / styles / trust / integrity 等）全部保留解析，不删字段、不改语义；v2 新增字段缺失按可选处理 | 旧字段原样生效 |
| v1 插件引用 v2 新能力 | v1 manifest 未声明 `events:projection` / `events:session` / `files:url`，代码即使引用新 ctx 字段 | 对应字段按未声明裁剪为 `undefined`（§8.2）；调用走 `runtime/permission-denied`，插槽降级空态；不因引用新字段而加载失败 |
| 版本闸门 | 只有 v2 manifest（`engines.portal` 覆盖 v2 宿主范围）显式声明新权限键才下发新能力；v1 范围不覆盖 v2 宿主版本 | 闸门不满足 → `manifest/engines-portal`，状态 `failed.incompatible`；市场标注"与当前门户版本不兼容，需插件升级"；不加载、不占槽 |
| 兼容位与旧契约保留 | v1 的 `messages.subscribe` / `onMessage` 粗粒度通知继续下发；十三槽与既有 props 全部保留，v2 只新增可选能力、未收窄既有类型 | v1 既有卡片 / 徽标功能不受影响；旧 props 契约照常渲染，新增可选字段被忽略；兼容位不标废弃 |
| 双挂期 | 后续槽位改名 / 删除按 §5.3 第 3 条在一个大版本内双挂；双挂期旧槽给迁移告警 | 告警走宿主通知通道；不在控制台静默吞掉 |
| 降级可见性 | 任何因版本 / 权限 / 完整性导致的不加载 | 市场详情与"我的插件"列表显式标失败码与原因；可重试 / 提示升级；不留无状态条目 |

**升级路径（插件作者侧）**：v1 插件接入 v2 能力只需发新版本：manifest 补 `engines.portal` v2 范围 + 按需声明三新权限键；组件内把 `onMessage` / 自 fold 逻辑迁移到 `onProjection`。既有 v1 行为不变，不强制升级。

---

## 6 加载器与共享模块

### 6.1 两档加载取舍

| 档 | 结论 | 适用 | 实现 | 代价 |
|---|---|---|---|---|
| 构建期打包（主档） | **已定，主路径** | `builtin` 与内网 `verified` 插件 | 构建期把插件组件与样式打进 LibreChat client bundle；清单在构建期静态注册进宿主注册表 | 上新插件需随门户版本重出包；bundle 体积随插件数增长 |
| 运行时 chunk（P1） | **已定，降级路径** | "不重出包就要上新插件"的 `verified` 条目 | Vite 原生 dynamic `import()` 同源静态产物；externals 走 §6.3 表；integrity 消费服务端白名单 | 多一次 chunk 拉取；chunk 与宿主版本必须同批校验；不做远程容器协商 |

**不做**：iframe 档（§1.2）；Module Federation（§1.2）；eval 动态包（DSH 原生那套无 JSX、无 import、符号面受限的代价不继承）。

### 6.2 加载路径（要点）

- 构建期档：插件清单在门户装配阶段静态 import 注册；无运行时网络请求。
- chunk 档：注册表条目只存 `entry.component` 路径与 integrity 摘要；首次挂载时 `import()`，成功后缓存模块导出；失败走 `runtime/load-failed` 降级。
- 两档共用同一套注册表、槽位分发与权限守卫，差异只在模块取得方式。

### 6.3 `PORTAL_MODULES` 共享模块表（宿主提供，插件 external）

> 表内模块由宿主打包单例提供；插件构建配置必须 external，不得打包自带。React 系双实例会让 hooks 崩溃，属硬约束。下表依据 `client/package.json` 实查。

| 模块说明 | external 导入名 | 宿主版本实查 | 插件可用面 |
|---|---|---|---|
| React | `react` | `^18.2.0` | hooks / 组件 API，18.2 系 |
| JSX 运行时 | `react/jsx-runtime` | 随 react | 编译产物 |
| React DOM | `react-dom` | `^18.2.0` | 仅 `createRoot` 类型引用；插件不另挂根 |
| React DOM client | `react-dom/client` | 随 react-dom | 同上 |
| 路由 | `react-router-dom` | `^7.18.2` | 读路由参数；写导航走 `ctx.host.navigate`，不自行 push |
| 校验 | `zod` | `^4.6.7` | manifest / configSchema 校验 |
| 日期 | `date-fns` | `^3.3.1` | 格式化 |
| 类名 | `clsx` | `^2.1.1` | 类名拼接 |
| 类名合并 | `tailwind-merge` | `^3.7.0` | 与 token 类名合并 |
| 国际化 | `i18next` / `react-i18next` | `^24.2.2` / `^15.4.0` | 文案走宿主 locale |
| 服务端态 | `@tanstack/react-query` | `^4.28.0` | 只读既有查询；不另建 query client |
| 虚拟列表 | `@tanstack/react-virtual` | `3.13.23` | 长列表场景 |
| 状态（旧） | `recoil` | `^0.7.7` | 仅宿主桥接层使用；插件不直接订阅 |
| 状态（新） | `jotai` | `^2.12.5` | 同上 |
| 宿主组件原语 | `@librechat/client` | workspace 内建 | Button / TooltipAnchor / Spinner / cn 等 |
| 会话视图合同 | `@librechat/chat/react` | workspace 内建 | Context / 契约类型 |
| 会话组件 | `@librechat/chat/components` | workspace 内建 | Composer 等既有原语 |
| 数据类型 | `librechat-data-provider` | workspace 内建 | `TConversation` / `TMessage` 等类型 |

**表外依赖规则**：未列入上表的运行时依赖，构建期档随插件打进 bundle；chunk 档必须在打包期并入同源产物，不允许运行时从公网 / 未知源拉取（说明书 §14.7.6）。图标库 `lucide-react` 允许作为表外依赖随插件打包，但优先复用 `@librechat/client` 原语。

### 6.4 与 DSH `PLATFORM_MODULES` 的关系

DSH 客户端共享模块表 `PLATFORM_MODULES` 含 `react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@deepseek-ai/cordis`、`zod`、`@tanstack/react-virtual`。本宿主另立 `PORTAL_MODULES`：不抄 `cordis`（宿主不跑 cordis 运行时）；React 对齐本树 18.2 系而非 DSH 版本；其余按上表实查增补。两套表不互通。

---

## 7 样式隔离

### 7.1 结论

插件样式只消费宿主 CSS token，作用域限制在插件根节点内；宿主不要求插件写 CSS-in-JS，但禁止任何形式的全局样式污染。

### 7.2 隔离手段（构建期 + 运行期双层）

| 层 | 机制 | 规则 |
|---|---|---|
| 容器属性 | 插件根节点带 `data-plugin-id="<pluginId>"` | 插槽渲染容器统一注入；插件组件不自己写 id |
| 选择器前缀 | 构建期 PostCSS 为插件 CSS 补 `[data-plugin-id="..."]` 作用域前缀 | 插件源码可写普通类名，产物自动前缀 |
| 层叠顺序 | 插件样式进 `@layer plugin.<pluginId>`，排在宿主 token 层与基础组件层之后 | 不允许 `@layer` 之外的高优先级覆写 |
| token 只读 | 插件只引用 `--theme-*` 变量；不覆写 token 值；不写死颜色 / 字号 | 主题切换时跟随宿主 `data-theme` / 根 class 自动变化 |
| 运行期容器约束 | 插件根节点受插槽容器宽度 / 高度约束；溢出由容器裁剪 | 禁止插件修改宿主布局骨架 |

### 7.3 主题跟随

插件不订阅主题切换事件；颜色 / 间距全部取 token 变量。宿主切换 light / dark 时，根属性变化驱动变量切换，插件样式自动跟随。需要按模式分支的极少样式，用 `[data-theme='dark'] [data-plugin-id='...']` 限定在作用域内。

### 7.4 构建期样式 lint（硬规则）

| 规则 | 判定 | 处置 |
|---|---|---|
| 禁全局选择器 | 产物中不得出现 `html`、`body`、`:root`、`*` 裸选择器，不得有无作用域的标签选择器 | 失败码 `manifest/style-global-selector`，拒绝上架 / 中断打包 |
| 禁全屏覆盖 | 除 `layout.overlay` 槽外，禁 `position: fixed`；overlay 槽内 fixed 必须在宿主 portal 容器内定位 | `manifest/style-fixed-overlay` |
| 禁 token 覆写 | 不得 `--theme-*: <值>` 写入 | 同上 |
| 禁外链字体 / 远程样式 | `url()` 仅允许包内相对路径 | `manifest/schema` |

---

## 8 权限模型

### 8.1 能力 → 声明键 → ctx 字段 → 校验点 → 越权行为（五列表）

| 能力 | 声明键 | ctx 字段 | 校验点 | 越权行为 |
|---|---|---|---|---|
| 读会话摘要 | `session:read` | `ctx.session` | 加载期 manifest 声明校验；渲染期守卫从 ChatContext / 路由取数后按声明下发 | 未声明：字段为 `undefined`；插件读取经 Proxy 拦截抛 `PluginPermissionDenied`；记审计；该槽降级占位，不崩宿主 |
| 读消息 | `message:read` | `ctx.messages` | 同上；限当前会话消息缓存 | 越权访问其他会话消息：拦截抛错 + 审计 + 降级 |
| 读附件 / 文件 | `file:read` | `ctx.files.read(id)` | 句柄仅覆盖当前会话附件；路径白名单 | 句柄外路径：拒绝并抛错 |
| 调 L2 接口（allowlist） | `api:call` | `ctx.api.call(route, payload)` | 路由必须在宿主 allowlist 枚举内；方法 / 参数契约按路由校验 | 未列入 allowlist：拒绝调用 + 审计 + 占位 |
| 写剪贴板 | `clipboard:write` | `ctx.clipboard`（并入 host 能力） | 能力探测：Web 非安全上下文 `navigator.clipboard` 不可用，降级为选中文本提示；Electron 走 bridge | 不可用环境：字段 `undefined`；调用抛 UNSUPPORTED |
| 通知 | `ui:notify` | `ctx.host.notify(...)` | 内置 toast / 通知通道；`Notification` API 非安全上下文不可用 | 未声明：方法 `undefined`；调用抛错 + 审计 |
| 开面板 | `ui:panel` | `ctx.host.openPanel(...)` | 面板名必须在已注册面板白名单内 | 未知面板：拒绝 + 审计 |
| 站内导航 | `ui:navigate` | `ctx.host.navigate(path)` | 路径限站内路由；拒绝外链协议 | 外链：拒绝 + 审计 |
| KV 存储 | `storage:kv` | `ctx.kv` | 命名空间强制 `<pluginId>:` 前缀；容量上限（待实测 T-KV-01）；只读本插件命名空间 | 越前缀读写：拦截抛错 |
| 写自身配置 | `ui:config` | `settings.section` 的 `config` / `setConfig` | 只能写本插件 `configSchema` 声明的字段 | schema 外字段：忽略 + 审计 |
| 订阅投影 key（v2） | `events:projection` | `ctx.events.onProjection` | 加载期声明校验；桥接层按 key 白名单订阅投影帧；asOfSeq 对齐由宿主完成 | 未声明：`events.onProjection` 为 `undefined`；调用返回结构化错误 `runtime/permission-denied`；插槽降级空态 / 禁用；记审计；不静默放行 |
| 订阅原始事件帧（v2，高级） | `events:session` | `ctx.events.onSessionEvent` | 同上；另需信任级达标（上架期 `manifest/permission-elevated` 校验）；帧载荷按当前会话边界裁剪 | 未声明：方法 `undefined`；调用拒绝 + 审计 + 降级；不向未授权插件扇出逐帧流 |
| 文件 URL（v2） | `files:url` | `ctx.files.url(id)` | 句柄边界同附件白名单；URL 由服务端短时签发；吊销 / 过期按 §2.4.3 归一 | 未声明：`files.url` 为 `undefined`；调用返回 `runtime/permission-denied`；卡片不给预览 / 下载入口；记审计 |

### 8.2 权限裁剪规则

1. 全局 `permissions` 与槽级 `slots[].permissions` 取并集；ctx 字段按"槽位所在插件声明 ∩ 宿主运行时能力"裁剪，缺一即 `undefined`（对齐二开概要 §6.2 能力探测口径）。
2. 权限只减不增：插件不能在运行时申请新权限；需要新能力必须发新版本过审。
3. 所有越权访问写审计：uid、pluginId、槽位、声明键、被访问字段 / 路由、结果。审计上报走宿主既有通道，插件不留自己的上报链路。
4. 降级语义：单插件越权或报错只降级该插件的该槽位；宿主会话渲染、其余插件不受影响（§14.2 错误边界）。
5. **最小权限默认（v2）**：
   - `events:projection` 属常规能力，是事件面的默认最小权限位；常规插件需要结构化状态订阅时声明。
   - `events:session` 与 `files:url` **不在默认最小权限内**，必须在 manifest 显式声明；未显式声明则对应能力不下发。
   - 宿主不替插件"宽口径默认开放"任何新通道；新能力默认关闭，声明后按白名单开通。
6. **拒绝表现（v2 统一口径）**：
   - 未声明权限被调用时，宿主返回结构化错误码（§4.3 `runtime/permission-denied`；文件类 `runtime/file-revoked`），错误形状 `{ code, message, pluginId, slot, capability }`；
   - 插件插槽降级为空态 / 禁用态（按钮置灰、卡片占位"无权限"），**而不是崩溃、白屏或抛未捕获异常**；
   - 宿主记审计（uid、pluginId、槽位、被调能力、结果）；
   - **不静默放行**：不存在"未声明也能调通"的路径；Proxy 拦截在调用入口，不返回宿主内部对象引用。

### 8.3 待实测

| 编号 | 待测项 | 测法 | 判据 |
|---|---|---|---|
| T-KV-01 | `storage:kv` 单插件容量上限与序列化边界 | 本地写入 1 KB / 100 KB / 1 MB 三档 | 超限拒绝并回读仍为旧值；非可序列化值拒绝写入 |
| T-API-01 | `api:call` allowlist 路由在空网环境下的超时与错误归一 | 断网起门户调一个 allowlist 路由 | 走宿主统一错误归一（说明书 §15.4；详细设计第 3 章），插件不自行弹错 |
| T-FILE-01 | `files.url` 签名 URL 的默认 TTL、续期与吊销表现（v2） | 本地签发一条附件 URL；分别测临近过期、会话结束、文件删除三态；观察已渲染卡片 | 过期 / 吊销后请求返回 403 / 410 结构化错误；卡片切不可用占位；续期策略（前端临期刷新 or 重新签发）落定；无长期令牌落前端存储 |
| T-EVT-01 | `events:projection` 在冷重建 / 重连恢复期的 stale 态呈现（v2） | 断网 / 重连后进入会话，观察插件首帧与 `meta.stale` | 首帧来自冷快照；恢复期 `stale=true` 时插件呈现陈旧 / 加载态；追平后自动切正式态；不出现旧值冒充最终态 |

---

## 9 市场与宿主对接

### 9.1 渠道标签与呈现

索引格式 1 丢弃自定义顶层字段，分类只能落在 `metadata.labels`（设计总览 §3.3）：

| 标签 | 含义 | 门户呈现 |
|---|---|---|
| `channel:functional` | 功能型（装 profile） | 功能插件 tab；本规范不约束其界面 |
| `channel:ui` | 界面型 | 界面插件 tab |
| `channel:preset` | Agent 预设 | 预设 tab |
| `native` | DSH 原生 web client 插件，无 Portal manifest | **默认隐藏**；详情页标注"原生界面插件，当前门户不适用"；不可安装、不可勾选 |
| `portal` | 按本规范改造、manifest 校验通过 | 正常展示，可勾选 / 排序 / 启停 |

判定事实：`dsh.client.platform === "web"` 且无 Portal manifest 的包，装了没界面（设计总览 §3.2）。`native` 条目不进界面 tab 列表，只在搜索直达详情时给出不适用说明。

**v2 高级能力标注**：清单含 `events:session` 的条目在市场卡片标注"订阅原始事件帧（高级权限）"；含 `files:url` 的标注"可访问附件链接"。标注数据来自 manifest 声明，市场页不执行插件代码。

### 9.2 界面清单与落点

- 用户侧界面清单：`user_plugin_lists` 中 `channel: "ui"`，条目含 `name`、`version`、`enabled`、`slotOrder`（同槽排序）、`revision`（plugin-market-design §4.2）。
- 清单是权威数据；宿主启动 / 登录后拉取清单，按清单挂载；清单变更走 revision 乐观锁同步。
- 安装链路复用原生 `pluginManager.installBundle`（说明书 §10.9.2）；DSH 不支持原地升级（返回 `already-installed` 直接拒），更新必须先卸再装，UI 合成一个动作；失败恢复 `package.json` + `pnpm-lock.yaml` 快照。

### 9.3 安装 → 启用 → 渲染 → 卸载闭环（状态机）

```
                 市场条目
                   │ 安装（勾选）
                   ▼
              listed.disabled ──启用──▶ listed.enabled
                   │                        │ 拉取清单 / 加载 manifest
                   │                        ▼
                   │                  resolving（校验 manifest / engines / integrity）
                   │                        ├── 失败 ──▶ failed.manifest / failed.incompatible / failed.integrity
                   │                        ▼
                   │                  loading（取模块：builtin 静态注册 / chunk dynamic import）
                   │                        ├── 失败 ──▶ failed.load
                   │                        ▼
                   │                  active（插槽挂载，受错误边界保护）
                   │                        │ 停用
                   │                        ▼
                   └──────────────◀ listed.disabled
                   │ 卸载
                   ▼
               removed（清注册表条目 / chunk 缓存 / KV 命名空间保留策略见 §14.4）
```

**状态定义**：

| 状态 | 含义 | 用户可见 |
|---|---|---|
| `listed.disabled` | 在清单内但未启用 | 我的插件列表开关关闭 |
| `listed.enabled` | 已启用，待 / 已加载 | 开关开启 |
| `resolving` | 校验中 | 列表加载态 |
| `loading` | 模块加载中 | 插槽位骨架 / 占位 |
| `active` | 已挂载渲染 | 插件内容可见 |
| `failed.manifest` | manifest 校验不过 | 错误码 + 文案；不可重试启用，需更新版本 |
| `failed.incompatible` | engines 不兼容 | 标注兼容版本范围 |
| `failed.integrity` | integrity 不符 | 拒绝启用；提示联系管理员；记审计 |
| `failed.load` | 模块加载失败 | 占位 + 重试按钮 |
| `removed` | 已卸载 | 列表移除；残留清理见 §14.4 |

### 9.4 三种失败分支的用户可见表现

| 分支 | 判定 | 表现 | 降级 |
|---|---|---|---|
| 加载失败 | `runtime/load-failed`（chunk 拉不到 / 模块导出缺失） | 插槽位渲染占位块；我的插件标"加载失败"，附重试 | 该插件槽位留空；其余插件正常；可手动重试 |
| 版本不兼容 | `manifest/engines-portal` / `manifest/engines-react` | 市场与列表标注"与当前门户版本不兼容"，启用按钮禁用 | 不加载；不占插槽 |
| integrity 不符 | `manifest/integrity-mismatch` | 标注"完整性校验未通过"，不可启用；记审计 | 不挂载；清单条目标 `unapproved`，不参与跨端同步 |

### 9.5 对接端点（契约形状，内网联调对齐）

对齐 `market-page-design-c.md` §四 与 plugin-market-design §10：

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/market/ui-list` | 当前用户界面插件清单（含 enabled / slotOrder / revision） |
| `POST` | `/market/ui-list` | 保存清单（勾选 / 排序 / 启停），带 revision 乐观锁 |
| `POST` | `/market/ui-plugins/{id}/enable` | 启用 / 停用 |
| `POST` | `/market/ui-plugins/install` | 安装（白名单 + manifest + integrity 前置校验） |
| `POST` | `/market/ui-plugins/{id}/uninstall` | 卸载 |
| `GET` | `/market/index` / `/market/search` | 索引与搜索；`fetchedAt` 透传；拉取默认 `fetchTimeoutMs 15000`、`maxBytes 128MiB`、`cacheTtlMs 600000`（说明书 §10.9.1） |

---

## 10 混合型插件「按半边拆」四档落点

> 口径：混合型插件（功能半边 + 界面半边）按半边拆，不按包拆（工作清单:134）。node 半边装 profile 无条件生效；client 半边按可复用度四档处理。

| 档 | 界面形态 | 落点 | 宿主机制 |
|---|---|---|---|
| 1. 设置表单 | 插件配置项 | `settings.section` 槽 | manifest 带 `configSchema`（volatile JSON Schema）；通用设置页按 schema 自动渲染表单，写回本插件配置段。对齐 DSH `dsh-settings` 的 `autoGenerate` 思路；本宿主侧对应 `registry` 条目行组件渲染（`Nav/Settings/registry.tsx`），不要求插件自写设置页 |
| 2. 状态回执 | 服务端 / 引擎产出的状态卡片 | 通用事件卡渲染器，挂 `message.assistant.after` 所在消息流 | 复用 action-card 机制：卡片是 assistant 消息里 `language: action-card` 的围栏代码块（JSON：`action` / `title` / `brief` / `details`），前端隐藏代码块并渲染成卡片；回执动作为 Remote 方法 `act(sessionId, cardId, verb, payload)`。载体是 markdown 不是 React 组件，插件 / 服务端都能产出 |
| 3. 强定制交互 | 独立面板 / 工具条 / 浮层 | Portal 伴侣插件，按交互形态选槽：面板 → `layout.right-panel`；工具条 → `composer.toolbar`；浮层 → `layout.overlay`；消息内 → `message.assistant.after` | 按本规范单独出一个 `portal` 包，与 node 半边解耦版本 |
| 4. 纯装饰 | 仅样式 / 标语点缀 | **不做** | 进迁移对照表，不提供槽位；确有需要走主题 token 定制，不走插件 |

**市场标注**：混合型条目在卡片上标注三项——功能可用度、界面缺失度、是否有官方伴侣插件；无伴侣插件的界面需求按档 1 / 2 评估能否声明式覆盖。

**v2 团队视图落点**：跨会话树 / 多节点流预览属档 3 强定制交互，落 `layout.right-panel`；不允许塞进扁平消息流（§2.1 重点槽位说明）。

---

## 11 插件与 per-user profile 的关系

### 11.1 定论

| 维度 | 界面型插件（本规范约束） | 功能型插件 |
|---|---|---|
| 装到哪 | platform-core 侧：PG 台账（`user_plugin_lists` channel=ui）+ 静态产物目录；**不进 profile** | 用户 profile 的 `package.json` bundles + 可写 overlay 目录 |
| 生效范围 | 只对该 uid 生效；宿主按 uid 拉取清单 | 引擎启动 / 重组时按 profile 加载 |
| 与只读插件层关系 | 不受"插件层只读挂载"规则约束；界面产物走 platform-core 静态产物目录 | 受只读 plugin-layer 约束：层标识 `(DSH 版本, 认可清单版本)`；profile `node_modules` 经 junction 指向只读层；可写部分只在 overlay |
| 物化 / 同步 | 清单声明式同步（revision 乐观锁）；产物不随 profile 物化 | 按 profile 物化：缺装、多余卸、快照回滚 |
| 跨端 | 清单上行 / 下行；产物在各端静态目录就位 | profile 可重建，引擎退出不持有插件文件（设计总览 §3.2） |

### 11.2 规则

1. 界面插件清单与产物不落 profile 的 `dsh.profile.bundles`，不产生 patch 行，不进引擎闭包。
2. 界面插件的用户级偏好（启停、排序、KV）随清单 / 宿主存储走，不写 profile 配置层。
3. 功能型插件的界面半边若按 §10 拆出伴侣插件，伴侣插件登记在界面清单，node 半边仍在 profile；两侧版本独立声明、各自兼容闸门。
4. 集群形态：界面产物随门户静态资源分发；profile 只读层规则只约束功能型插件（D15 口径，`插件层与本地运行态-20261128.md` §1.1）。

---

## 12 签名与离线校验

### 12.1 结论

| 项 | 定论 | 理由 | 代价 |
|---|---|---|---|
| 校验点位置 | **服务端安装期校验**；前端只消费服务端下发的 integrity 白名单 | 内网是 HTTP 非安全上下文，浏览器侧 `crypto.subtle` 不可用；前端不能自算 sha256 / 验签（二开概要 §7.2） | 前端无法在加载前独立证明包完整性；信任边界在服务端 |
| 签名方案 | **Ed25519 签名为主，sha256 摘要为辅** | Ed25519 适合离线包发行方签名校验；sha256 用于产物摘要与白名单比对 | 需维护签名密钥对与轮换流程（对应 IN-06 口径） |
| 离线包导入 | 离线包带签名 / 摘要；服务端导入时验签 + 白名单复核；未过复核标 `pendingSync` / `unapproved`，保留本地但不参与跨端同步（设计总览 §3.3；工作清单:8） | 内网物理隔离，包靠离线供应链上架 | 来源不明的包直接拒装 |
| 前端职责 | 只比对服务端清单下发的 `integrity` 字段；不引入 Web Crypto 调用 | 非安全上下文下 API 不可用，写了也是死代码 | 前端无独立离线验签能力 |

### 12.2 校验时机

| 时机 | 动作 |
|---|---|
| 打包 / 上架 | 发行方对产物出 sha256；签名密钥签 manifest + 摘要 |
| 服务端安装期 | 复校 manifest、验签、比对白名单与摘要；写入 `integrity` 记录 |
| 宿主加载期 | 读取服务端下发的 integrity 白名单；不符即 `manifest/integrity-mismatch` |

### 12.3 待实测

| 编号 | 待测项 | 测法 | 判据 |
|---|---|---|---|
| T-SIG-01 | Ed25519 密钥在离线打包机与内网服务端之间的分发 / 轮换流程 | 本机起服务端校验桩，签 / 验一对包 | 验签失败包被拒；密钥轮换后旧签名按过渡期策略判定 |
| T-SIG-02 | 离线导入包 `pendingSync` 状态在断网 / 复网两态的表现 | 断网导入 → 复网触发复核 | 复核通过清标记；拒绝则标 `unapproved` 且不跨端同步 |

---

## 13 开发者体验

### 13.1 脚手架

| 件 | 内容 |
|---|---|
| 模板仓库 | manifest 骨架、入口组件、样式文件、`configSchema` 示例、vitest + 渲染测试占位 |
| CLI | `create portal-plugin`（生成骨架）、`dev`（本地调试）、`build`（产出 bundle / chunk 产物 + manifest 校验）、`lint`（样式与选择器规则） |
| 类型包 | 导出 §2.2 `SlotCtx` / `ViewMessage` / `ProjectionMeta` / `SessionEventFrame` / `FileUrlResult` / 插槽 props 类型与 manifest zod 类型（v2 同步新增类型） |

### 13.2 本地调试

| 能力 | 结论 | 说明 |
|---|---|---|
| 宿主 mock | 已定 | 无完整门户时，用 mock `SlotCtx` + 插槽容器渲染组件；权限字段按声明开关；v2 三能力在 mock 内可模拟投影帧 / 原始帧 / 签名 URL |
| hot reload | 已定（开发模式） | Vite HMR 对插件组件生效；注册表条目热替换；仅开发模式，生产包不依赖 HMR |
| 示例插件 | 已定 | 一个 `message.assistant.after` 预览卡示例 + 一个 `settings.section` 表单项示例；v2 补一个 `layout.right-panel` 团队视图示例（树 + 流预览） |
| 调试面板 | 待实测 T-DEV-01 | 开发模式下列出已注册插件、槽位、权限裁剪结果、渲染预算耗时、投影订阅 key 与帧速率；测法：本地起门户挂测试插件观察面板；判据：每槽位显示耗时与降级原因 |

### 13.3 发布前自检清单

manifest schema 过 zod；槽名 / 权限在白名单；样式 lint 过；React 未打包自带；engines 闸门填齐；`configSchema` 与设置表单字段一致；产物路径存在；v2 新能力（`events:session` / `files:url`）已在 manifest 显式声明；代码未自行 fold 事件日志。

### 13.4 迁移对照表（DSH 原生 → Portal）

> 方案 B 不做兼容层；下表给插件作者一次性迁移参照。

| DSH 原生概念 | Portal 对应 | 说明 |
|---|---|---|
| 原生侧边栏注入 | `sidebar.top` / `sidebar.footer` / `sidebar.item.after` | 按落点选槽 |
| 原生头部菜单注入 | `chat.header` | 头部两簇按 `order` 排 |
| 原生消息卡片注入（助手尾部） | `message.assistant.after` | 消息经 `ctx.messages` / props 取 |
| 原生工具卡注入 | `message.tool.after` | 工具状态经 `tool` props |
| 原生 composer 扩展 | `composer.toolbar` / `composer.footer` | 工具条 / 提示区分开 |
| 原生设置页注入 | `settings.section` | 走 `configSchema` 自动渲染 |
| 原生面板 / 浮层 | `layout.right-panel` / `layout.overlay` | 互斥与层级按 §2.1 |
| `inject.session` | `ctx.session`（`session:read`） | 只读摘要，不再有服务容器直注 |
| `inject.message` / `inject.messages` | `ctx.messages`（`message:read`） | 只读句柄 + 订阅 |
| `inject.file` | `ctx.files.read`（`file:read`） / `ctx.files.url`（`files:url`，v2） | 附件句柄；预览 / 下载走 URL |
| `host.call('<方法>')` | `ctx.api.call(route, payload)`（`api:call`，allowlist） | 方法名映射到 allowlist 路由；未列入的不可调 |
| `host.notify` / 弹层 | `ctx.host.notify` / `ctx.host.openPanel` / `ctx.host.navigate` | 按 §8 权限键 |
| 原生事件订阅（消息粒度） | `ctx.events.onProjection`（推荐） / `onSessionEvent`（高级） / `onMessage`（兼容位） | v2 通道选择见 §2.4 |
| `--dsw-*` token / 环境凭据 | **不迁移到前端插件** | 凭据走服务端 `tokenRef` 占位符通道（对齐 profile 敏感信息占位符规范）；插件代码内不读环境变量、不存密钥 |
| 原生 patch 配置行 | manifest `configSchema` + `settings.section` | 配置写回清单条目，不写 patch |

---

## 14 性能与稳定性

### 14.1 渲染预算与节流

| 场景 | 预算 | 节流 / 降级 |
|---|---|---|
| 消息级槽（`message.assistant.after` / `message.tool.after` / `sidebar.item.after`） | 每实例 8 ms 首渲染 | 随消息批次合并提交（对齐二开概要 §4.1：80 ms 或 24 帧合并，rAF 对齐）；离屏行不渲染（复用宿主 `useRowReached` / 离屏行机制）；单实例超时 `runtime/timeout` 降级占位 |
| 常规槽（侧栏 / 头部 / 空态 / composer / 设置 / 横幅 / 面板 / 浮层） | 16 ms；面板展开态 32 ms | 不参与流式节流；超预算降级占位 |
| 团队视图右面板（`layout.right-panel`，v2） | 首渲染 32 ms；树结构 ≤ 5 Hz；流预览跟随宿主批次合并；单帧节点 ≤ 500 | 树重渲染与流预览分两路：节点选中 / 展开只重渲染受影响子树；流预览在面板不可见 / 窗口最小化时暂停合并，恢复时一次冲刷；超 T-SLOT-04 判据按 §14.2 降级 |
| 流式高频下 | 插件订阅消息写回后，渲染合并到宿主批次内，不另起 setState 链 | 窗口不可见时暂停合并，恢复时一次冲刷 |
| 投影 / 事件帧（v2） | 宿主桥接层先做批次合并与 asOfSeq 对齐，再下发插件回调；插件回调内不做同步重计算 | 高频帧在宿主侧节流（第 6 章 §6.2.3）；回调异常归一到宿主错误通道 |

### 14.2 错误边界

1. 每个槽位一个错误边界：插件渲染抛错只捕获该槽，降级占位块，错误记审计。
2. 边界内不向上抛；宿主会话消息流、其余插件不被连带。
3. 插件模块加载失败、导出缺失、组件非函数组件三类分别走 `runtime/load-failed` / `runtime/render-error`。
4. v2 事件回调内异常（投影 / 原始帧订阅）在桥接层统一捕获归一，不冒泡到会话消息流；连续异常的订阅被宿主摘除并降级该槽。

### 14.3 内存与泄漏检测

| 项 | 规则 |
|---|---|
| 订阅清理 | 插件返回的订阅 / 观察器 / 定时器必须在卸载回调里释放；注册表维护卸载清单，槽位卸载时统一调用；v2 的 `onProjection` / `onSessionEvent` 订阅器一并纳入卸载清单 |
| 泄漏检测（开发模式） | 开发模式下记录插件挂载 / 卸载次数与残留监听；卸载后仍触发的回调记告警 |
| 长任务 | 插件不在消息渲染链内做同步重计算；重活走 `ctx.api.call` 异步 |
| chunk 缓存 | chunk 档模块在插件卸载后按策略释放缓存条目，避免长期驻留 |

### 14.4 禁用 / 卸载后的残留清理

| 残留项 | 清理动作 |
|---|---|
| React 组件树 | 槽位卸载，错误边界与占位移除 |
| 订阅 / 监听 / 定时器 | 按卸载清单释放；投影 / 事件帧订阅同步退订 |
| chunk 模块缓存 | 卸载后移除条目；builtin 档随包不释放 |
| KV 存储 | 卸载默认保留（可在清单条目标记清除）；命名空间 `<pluginId>:` 不与其他插件串 |
| 样式 | 插件样式表随模块卸载移除；`data-plugin-id` 节点一并移除 |
| 审计 | 卸载动作记审计（uid、pluginId、版本、结果） |

### 14.5 待实测

| 编号 | 待测项 | 测法 | 判据 |
|---|---|---|---|
| T-PERF-01 | 消息级插件在 20–60 帧/秒流式下的主线程占用 | Playwright trace + 性能面板，挂 10 条助手消息各带插件块，跑一轮流式 | 页面 ≥ 50 fps；单槽渲染 P95 ≤ 8 ms；超时降级触发不卡死会话流 |
| T-PERF-02 | 插件数量对 bundle 体积的影响 | 分别打包 1 / 5 / 10 个 builtin 插件产物 | 记录增量体积；超 §8 体积预算时 chunk 档分流 |
| T-LEAK-01 | 反复启停插件后的监听 / 节点残留 | 开发模式下启停 20 轮，观察 DOM 节点数与监听数 | 回落基线 ±5%；无 `data-plugin-id` 残留节点 |
| T-SLOT-04 | 右面板团队视图高频流 + 树导航帧率与掉帧（v2 新增） | 见 §2.1 T-SLOT-04 测法 | 60 fps 下掉帧 < 5%；树刷新不触发整面板重渲染；单帧节点 ≤ 500；流预览 P95 ≤ 16 ms |

---

## 15 Q8 六项定论（逐条：结论 / 理由 / 代价）

> 对应工作清单 Q8 六项待答；草案 v0 §七待定项在此收口。v2 未改变六项结论，仅补 v2 能力对各项的影响。

### 15.1 React 版本对齐

- **结论**：已定。插件必须对齐宿主 React 18.2 系（`engines.react: ^18.2.0`），React / React DOM 全部 external 宿主单例，禁止插件自带 React。
- **理由**：双 React 实例会让 hooks 上下文丢失、函数组件状态崩溃；宿主 `package.json` 实查 `react ^18.2.0` / `react-dom ^18.2.0`，生态（markdown、虚拟列表、Radix 系）在 18 上稳定。
- **代价**：插件作者不能使用 React 19 的 `use` / Actions 等新特性；宿主未来升级 React 大版本时，全部插件需重测，兼容闸门按主版本切。

### 15.2 运行时加载方式（dynamic import vs Module Federation）

- **结论**：已定。构建期打包为主档；运行时 chunk 用 Vite 原生 dynamic `import()`，为 P1 降级路径；**Module Federation 不做**。
- **理由**：内网离线交付 + 版本锁定场景下，MF 的远端容器与共享依赖协商收益为零、故障面为正；Vite `import()` 已满足"不重出包上新 verified 插件"的少量需求，且 externals 边界清晰。
- **代价**：chunk 档仍需处理与宿主版本的同批校验、chunk 缓存释放；MF 能提供的运行时共享依赖协商能力本期放弃。

### 15.3 iframe 档是否做

- **结论**：**不做**。
- **理由**：iframe 样式不统一、交互弱、`postMessage` 通信成本高；本期不可信第三方不进内网市场，强隔离需求由信任分级 + 错误边界 + 权限最小化承担（§8、§14）。
- **代价**：若未来引入不可信第三方插件，需要另立隔离方案（届时再评估 sandbox / web 组件）；本期宿主内插件同主上下文执行，审核是主要防线。

### 15.4 插件签名与离线校验

- **结论**：已定。校验点在服务端安装期；Ed25519 签名为主、sha256 摘要为辅；前端只消费服务端下发的 integrity 白名单，不做浏览器侧验签 / 自算摘要。
- **理由**：内网 HTTP 非安全上下文，`crypto.subtle` 不可用（二开概要 §7.2）；离线包必须在供应链与安装两处留校验证据。
- **代价**：前端无独立完整性证明能力；需要配套签名密钥管理与轮换流程（IN-06 口径）；离线导入依赖服务端复核通道。v2 的 `files.url` 签名 URL 复用同一服务端信任边界，前端不自签。

### 15.5 市场归属（用户侧市场页 vs 管理侧市场管理）

- **结论**：已定，双归属。用户侧市场页（浏览 / 安装 / 启用 / 排序 / 卸载）长在 LibreChat React 树；管理侧市场管理（索引维护 / 上架审批 / 白名单 / 台账 / 审计）在管理 Web。两种角色权限完全不同，不合在一页（二开概要 ED-FE-07；说明书 §10.9.6）。
- **理由**：用户侧只做自装动作，管理侧能看到全量台账与审批；合页会让普通用户看到管理动作。
- **代价**：两套市场 UI 共用同一索引服务与清单数据；前端要维护用户视图与管理视图两份页面。v2 高级权限（`events:session`）的审核动作归管理侧。

### 15.6 UI 插件与 per-user profile 的关系

- **结论**：已定。界面型插件**不进 profile**：清单与产物落 platform-core 侧（PG 台账 + 静态产物目录），按 uid 生效；只有功能型插件写 profile 的 `package.json` bundles 与可写 overlay 目录，受只读 plugin-layer 分层解析约束。
- **理由**：设计总览 §3.2 已定界面型装"Portal 插件清单（不进 profile）"；只读插件层规则（D15）约束的是引擎插件物化，不约束界面产物；界面插件不参与引擎闭包与 profile 重建。
- **代价**：界面插件跨端同步走清单 revision，不享受 profile 物化的幂等重建；集群侧门户静态产物需随版本分发到位。

---

## 附录 A 与既有文档的衔接

| 既有口径 | 本文衔接 |
|---|---|
| 说明书 §10.9.2 安装复用 `installBundle`、白名单 + manifest 校验 | §4.1 安装期校验、§9.2 闭环 |
| 说明书 §10.9.1 索引拉取参数默认值 | §9.5 端点表 |
| 说明书 §10.9.6 市场页挂 LibreChat React 树 | §1.1 宿主位置 |
| 设计总览 §3.2 三类插件归属、原生界面插件不适用 | §9.1、§11.1 |
| 设计总览 §3.4 UI 插件四层（插槽 / 注册表 / 加载器 / 契约） | §2、§3、§6、§8 |
| 二开概要 §4.1 插件态存宿主内部 registry | 第 6 章注册表实现 |
| 二开概要 ED-FE-04 十三插槽定稿 | §2.1 |
| 会话事件总线记录：`session/event` + `agent/assistant-stream` 两路上行、follow 快照（cursor / records / projections / assistantStream 基线）；子智能体是独立 Session（独立 sessionId / 日志），团队 = 会话树 + 各节点自己的流 | §2.3 投影帧来源、§2.4 三能力、第 6 章 §6.2 / §6.3 |
| reasoning 是 ContentBlockMap 一等块；流协议有 `reasoning-delta`（`data-provider/src/types/transport.ts:251`；`chat/src/core/steps/text.ts:80`） | §2.4.2 原始帧载荷；第 6 章流预览 |

## 附录 B 待实测项汇总

| 编号 | 主题 | 章节 |
|---|---|---|
| T-SLOT-01 | overlay portal 锚点与 z 序 | §2.1 |
| T-SLOT-02 | composer.footer 窄屏换行 | §2.1 |
| T-SLOT-03 | 列表离屏回挂复用 | §2.1 |
| T-SLOT-04 | 右面板团队视图高频流 + 树导航帧率 / 掉帧（v2 新增） | §2.1、§14.5 |
| T-KV-01 | KV 容量与序列化边界 | §8.3 |
| T-API-01 | allowlist 路由断网超时归一 | §8.3 |
| T-FILE-01 | 文件签名 URL TTL / 续期 / 吊销（v2 新增） | §8.3 |
| T-EVT-01 | 投影冷重建 / 重连 stale 态（v2 新增） | §8.3 |
| T-DEV-01 | 开发调试面板 | §13.2 |
| T-SIG-01 | 签名密钥分发 / 轮换 | §12.3 |
| T-SIG-02 | 离线导入 pendingSync 两态 | §12.3 |
| T-PERF-01 | 流式下消息级槽位帧率 | §14.5 |
| T-PERF-02 | 插件数对 bundle 体积影响 | §14.5 |
| T-LEAK-01 | 启停残留检测 | §14.5 |

> v1→v2 变更对照：插槽 13 个不增不删；事件通道新增 `onProjection` / `onSessionEvent`，`onMessage` 保留兼容位；文件新增 `files.url`；权限键 +3；预算列拆为负载类型 + 渲染预算两列；新增 §5.4 兼容闸门；待实测 +T-SLOT-04 / T-FILE-01 / T-EVT-01；偏差 ED-FE-13。
