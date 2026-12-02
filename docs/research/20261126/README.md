# 研究记录 · 2026-11-26 · DSH Agent DSH Agent

本目录集中存放 2026-11-26 这条架构研究线的全部记录文件，避免散落在 `docs/` 与根目录里找不着。

## 文件清单

**建议先读 `设计总览-20261126.md`**——它是这条线的收敛版，只收录已拍板项与待实现清单，其余文档是论证过程与事实依据。

| 文件 | 内容 | 状态 |
|---|---|---|
| `设计总览-20261126.md` | 架构四层、14 条已拍板决策、模块设计、待实现清单（P0–P3 + 挂起）、未决项、四硬冲突 | 本轮新增，**入口文档** |
|---|---|---|
| `plan-b-decisions-20261126.md` | 方案B 定版：参照豆包事实、Headless 减法、两形态、流式协议②、MCP 与 Token、插件机制、服务分级、上下文同步、待定 15 条、踩坑 11 条 | 已交付 |
| `portal-ui-plugin-spec.md` | Portal UI 插件规范草案 v0：四层架构、首批插槽、manifest、SlotCtx、样式隔离、MVP | 待评审 |
| `plugin-market-design.md` | 插件市场与用户插件清单草案 v0：双市场、声明式物化、三级物化层、4 张表、安装链路、API、安全 | 待评审 |
| `profile-git-store-评估.md` | 用轻量 git 仓库存用户 profile 的可行性评估 | 本轮新增 |
| `dsh-native-market-facts.md` | DSH 原生插件市场与安装器机制（格式 1 索引、installBundle、兼容性、三个洞） | 本轮新增 |
| `market-page-design-c.md` | 方案 C：市场页自绘 + 原生能力，三类插件分流（功能/界面/预设） | 本轮新增 |
| `工作清单.md` | 决策 9 条、四硬冲突、P1 三实验 + V1 验证、Q1–Q10、P2/P3 挂起项 | 活跃维护 |

## 新旧路径对照

本次归档把 4 份文件从原位置移入本目录，原路径不再存在：

| 原路径 | 现路径 |
|---|---|
| `工作清单.md`（仓库根） | `研究记录-20261126/工作清单.md` |
| `docs/plan-b-decisions-20261126.md` | `研究记录-20261126/plan-b-decisions-20261126.md` |
| `docs/portal-ui-plugin-spec.md` | `研究记录-20261126/portal-ui-plugin-spec.md` |
| `docs/plugin-market-design.md` | `研究记录-20261126/plugin-market-design.md` |

其他文档正文里若出现上述 `docs/...` 路径的叙述性提及，按上表换算即可（已确认没有 markdown 链接指向这些文件，移动不会产生死链）。

## 本线已达成的结论（速查）

1. 方案B：LibreChat 只取交互层，内核换成裁剪版 DSH；DSH 仅作 执行引擎。
2. 流式协议选②：DSH 原生事件直出，后端只透传，前端补 thinking / tool_call / tool_result / image 卡片。
3. 桌面版单实例单会话串行；集群版进程池一会话一子进程；两形态都留，配置切换。
4. 引擎进程形态：**两者都留**（子进程 / 进程内嵌），配置切换；hmr 仅桌面启用。
5. 插件加载粒度：**per-user profile**。
6. UI 插件：**自建规范 + 宿主**（方案B），不兼容 DSH 原生 client 插件。
7. 插件市场 Host：**用 DSH 原生**（`dsh-plugin-market` + `pluginManager`），不新增市场 API。
8. 市场页：**方案 C 自绘**，因为只有自绘才能零成本调用 LibreChat 的 context / toast / 路由 / 权限 / 主题。
9. 市场三类分流：功能型 → profile；界面型 → Portal 清单；预设 → profile + 设默认（互斥）。核心：**装 ≠ 用**。
10. 插件来源治理：**白名单制**（发布前全量过审），白名单外不可装。
11. 离线装插件：离线包自行安装标 `pendingSync`，联网后过白名单复核。
12. 市场索引源：patch 里 `!!js` 读 ENV，用户侧只读。
13. 索引生成器已实现跑通：只收 `dsh.bundle.patch` 的包，打 channel 标签，格式 1 自检。
14. P0 不依赖 Remote：读 `index.json` + 自算 profile 状态 + `dsh plugin` CLI，三种进程形态共用。

## 相关但不在本目录的既有文档

- `docs/dsh-plugin-runtime-facts.md`（11-22，Q1–Q12 插件运行时事实基线）
- `docs/management-page-scope.md`（管理页接口范围，2.4 插件/MCP 绑定与 Token）
- `docs/desktop-shell.md`、`docs/local-engine-runtime.md`（桌面壳与本地引擎运行时）
- `docs/intranet-only-blockers.md`（IN-01～IN-22 内网阻塞项）
- `docs/local-vs-intranet-status.md`（本地/内网能力对照）
