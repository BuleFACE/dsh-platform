# Portal UI 插件规范与宿主 · 设计草案 v0

> 建立：2026-11-26
> 状态：**草案，未开干**。仅记录方向与结构，供评审后排期。
> 定位：**方案 B——自建 UI 插件规范 + 宿主**。不做「兼容 DSH 原生 client 插件」，改由插件作者按本规范迁移一次。
> 产品原则：平台做一次宿主，插件作者写一次，**用户只负责安装**，不需要改造 LibreChat。

---

## 一、为什么不走「兼容 DSH 原生插件」

| 路径 | 含义 | 判断 |
|---|---|---|
| A. 兼容 `dsh-client-ui-*` | 在 LibreChat 里重建 cordis client 运行时：slots 注册表 + `inject` 服务容器 + `host.call` RPC + guard 白名单 | ❌ 成本极高，等于把 DSH 的 UI 框架焊进 LibreChat，两边升级都会炸 |
| B. 自建规范 + 宿主 | LibreChat 长出插槽与加载器，插件按新 manifest 编写 | ✅ 本草案 |

对 DSH 插件的策略：**不兼容，给迁移对照表**（slots 名映射、`inject` → slotCtx 字段、`host.call` → Portal API、`--dsw-*` token → Portal token）。迁移一次的成本对插件作者可接受，兼容层则是永远追不上的负债。

---

## 二、能力边界（能做什么、不能做什么）

| 能力 | 可行性 | 机制 |
|---|---|---|
| 侧边栏加按钮 / 面板 | ✅ | `sidebar.*` 插槽 + React 组件 |
| 消息卡片加预览块 | ✅ | `message.*` 插槽 |
| 右侧预览面板 / 轨迹视图 | ✅ | `layout.right-panel` 插槽 |
| Composer 工具条 | ✅ | `composer.*` 插槽 |
| 设置页新增分区 | ✅ | `settings.*` 插槽 |
| 全局主题 / 皮肤 | ✅ | CSS token 映射，不改 React 树 |
| 替换核心交互（重写消息流等） | ⚠️ | 不做成插件，走 fork 分支 |
| 第三方不可信插件 | ⚠️ | iframe 微前端，样式与通信受限 |

---

## 三、四层架构

### 1. 插槽层（Slot Layer）

在 LibreChat 固定位置埋具名插槽，宿主只负责「按注册表渲染」：

```tsx
<Slot name="sidebar.footer" ctx={slotCtx} />
<Slot name="message.assistant.after" ctx={slotCtx} />
<Slot name="layout.right-panel" ctx={slotCtx} />
```

首批建议插槽（10–13 个，覆盖 80% 需求；插槽名一旦发布即为契约）：

| 分组 | 插槽名 | 用途 |
|---|---|---|
| 侧栏 | `sidebar.footer` | 底部按钮区 |
| 侧栏 | `sidebar.item.after` | 会话项尾部标记 |
| 聊天 | `chat.header` | 会话头部操作区 |
| 消息 | `message.assistant.after` | 助手消息尾部（预览卡） |
| 消息 | `message.tool.before` / `message.tool.after` | 工具卡片前后 |
| 输入 | `composer.toolbar` | 输入框上方工具条 |
| 输入 | `composer.footer` | 输入框下方提示区 |
| 布局 | `layout.right-panel` | 右侧面板 |
| 布局 | `layout.overlay` | 全局浮层 |
| 设置 | `settings.section` | 设置页分区 |
| 全局 | `app.banner` | 顶部横幅 |

原则：**插槽点少而稳**。每多一个插槽点，就多一处跟上游升级的冲突面。

### 2. 注册表（Registry）

```json
{
  "id": "com.example.preview",
  "name": "预览卡",
  "version": "1.0.0",
  "engines": { "portal": ">=0.9 <1", "react": "^18" },
  "entry": { "type": "module", "component": "./dist/index.js", "style": "./dist/style.css" },
  "slots": [
    { "name": "message.assistant.after", "order": 10, "component": "PreviewCard" }
  ],
  "permissions": ["session:read", "file:read", "ui:notify"],
  "trust": "verified"
}
```

字段约定：
- `engines.portal`：版本闸门，不满足拒绝加载并给原因
- `slots.order`：同槽位排序；支持 `group` 做互斥
- `permissions`：最小权限声明，运行时校验
- `trust`：`builtin` / `verified` / `untrusted`，决定加载方式与沙箱强度

### 3. 加载器（Loader）

| 档次 | 适用 | 方式 | 代价 |
|---|---|---|---|
| 构建期打包 | 官方 / builtin 插件 | 直接进 bundle | 升级需重新出包 |
| 运行时远程 chunk | verified 插件 | 动态 `import()` + 完整性校验 | 需 CSP、版本耦合 |
| iframe 微前端 | untrusted 插件 | `postMessage` 通信 | 样式不统一、交互弱 |

不建议一开始就做 eval 动态包（DSH 那套为热加载与强隔离付出了「无 JSX、无 import、符号面受限」的代价）；产品化交付用编译期 React + 运行时注册表即可。

### 4. 上下文与权限（SlotCtx）

插件只能拿宿主给的受限 ctx，不许碰全局：

```ts
type SlotCtx = {
  session: { id: string; title?: string; model?: string }   // 只读摘要
  theme: { mode: 'light' | 'dark'; tokens: Record<string, string> }
  host: {
    openPanel(name: string, props?: unknown): void
    notify(input: { level: 'info' | 'warn' | 'error'; text: string }): void
    navigate(path: string): void
  }
  files: { read(id: string): Promise<ArrayBuffer> }          // 只读句柄
  events: { onMessage(cb: (m: MessageView) => void): () => void }
}
```

权限与 ctx 字段一一对应：manifest 没声明的权限，ctx 上相应能力为 `undefined`。

---

## 四、样式与隔离

- 插件只消费 Portal 的 CSS token，不写全局选择器；
- 插件根节点带 `data-plugin-id`，样式作用域限制在其内；
- 构建期 lint 检查：禁止 `html` / `body` / `*` 选择器，禁止 `position: fixed` 全屏覆盖（除 overlay 类插件）；
- 每消息插槽设渲染预算（如 16ms），超时降级为占位。

---

## 五、fork 升级策略

- 插槽改动收敛到 `packages/portal/patches/ui-slots/`，与上游同步时只解这一处冲突；
- 插槽名版本化：新增可以，改名/删除必须走 `v2` 前缀并在迁移期双挂；
- 定期跑「上游 diff → 插槽点存活检查」脚本，防止上游组件重构把插槽位置冲掉。

---

## 六、MVP 路径（建议顺序）

1. 定 **3 个插槽**（`sidebar.footer`、`message.assistant.after`、`layout.right-panel`）+ 1 份 manifest 规范 + 1 个示例插件；
2. 跑通「安装 → 渲染 → 卸载」闭环，含插件加载失败降级；
3. 补权限模型与样式隔离校验；
4. 补 `settings.section` 与 `composer.toolbar` 两个高频插槽；
5. 最后做插件市场 / 安装 UI。

---

## 七、待定项

- [ ] React 版本与 LibreChat 是否同版本（决定运行时 chunk 能否共享 React）
- [ ] 运行时加载选 Vite 原生 dynamic import 还是 Module Federation
- [ ] iframe 档是否本期要做
- [ ] 插件签名 / 完整性校验方案（内网可离线校验）
- [ ] 插件市场 UI 归属（LibreChat 管理页 or 独立页）
- [ ] 与「per-user profile」的关系：UI 插件是否随 profile 一起切换

---

## 八、风险

1. **升级冲突**：插槽改动落在 fork 上，上游组件重构会让插槽失效 → 需存活检查脚本。
2. **样式污染**：一个插件写全局选择器能把整个门户配色搞乱 → 构建期 lint + 运行时作用域。
3. **性能**：消息级插槽在高频流式输出下可能拖慢渲染 → 渲染预算 + 节流。
4. **安全**：第三方 JS 在主上下文执行 → 按 trust 分级，不可信走 iframe。
5. **契约漂移**：插槽名单频繁变动会让插件作者失去信心 → 一次发布、版本化管理。
