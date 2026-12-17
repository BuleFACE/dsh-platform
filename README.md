# DSH Agent

> **AaaS（Agent as a Service）**：把会干活的 Agent 做成组织可分配、可管理、可计量、数据留在内网的服务。
> **产品目标：Agent SDK** —— 一套引擎与契约，对内可编排、对外可集成、全程可审计。

DSH Agent 不是一个聊天框，是一层「Agent 供给能力」：用户按需取用一个能读写文件、调用工具、跑长任务的智能体，平台负责身份、配额、审计与数据边界。三种运行形态（本机 / 云主机 / 内网集群）共用同一套代码，只换配置。

## 现在是什么状态

| 层 | 状态 |
|---|---|
| 设计 | 基线 v1 收口（§0–§13，2632 行）+ AaaS 目标态 R1–R9 详细设计已出，决策项基本拍完 |
| 代码 | 脚手架最小集已跑通：门户 ↔ platform-core ↔ engine-bridge ↔ 引擎，真实流式回复、刷新后会话持久化已验证 |
| 运行 | 测试 VM 常态在线，门户入口由外部门户仓提供 |
| 建设方式 | **脚手架 + 积木**：先立最小集，之后每个增量都是一块可独立合入、可独立回滚的积木 |

积木清单与排期见 [`docs/开发计划-脚手架增量-26批起-20261202.md`](docs/开发计划-脚手架增量-26批起-20261202.md)。

## 架构

```
用户 ──► 门户（外部门户仓提供，会话/RBAC/市场页）
           │  /api/dsh-admin/*   管理代理 ──► platform-core /admin/*
           │  /api/dsh-chat/*    轻量对话 ──► platform-core /v1/chat/completions
           │  custom endpoint ────────────► platform-core /v1（OpenAI 兼容门面）
           ▼
       platform-core（自研核心：门面 + 适配器 + 调度 + 四库网关 + 任务中心）   :3100
           │  C7 事件总线（NATS JetStream，会话真相源）
           ▼
       engine-bridge（会话桥：一个会话一个引擎进程）──► 执行引擎（DSH 原生）
                                          └─► 工具 / 工作区 / 四库只读检索

依赖：MongoDB（门户）· PostgreSQL（四库台账 + 审计）· NATS（C7）· MinIO（归档）
```

三条硬约束：**引擎不认识用户**（身份只在平台侧）、**引擎无状态**（会话真相源在 C7）、**执行归属随执行器**（本机跑在本机，集群跑在 Pod）。

## 目录

```
config/                 配置基线：base.yaml + <env>.yaml + <env>.env，同一代码只换配置
packages/
  shared/               引擎适配器契约 + OpenAI 兼容门面 + mock 引擎
  platform-core/        NestJS 核心服务：/v1、/admin、/healthz；admin/c7/session/archive/audit/mcp/facade/fourlib
  engine-bridge/        会话桥：接 C7、管引擎进程、吐会话事件
  agentd/               命令消费者（B33-I11-r2）
  dsh-plugin-agent-memory/ 记忆插件（DSH 原生插件形态）
  dsh-plugin-event-seam/   事件接缝插件
  session-persistence-nats/ 会话持久化 NATS 接缝
deploy/
  docker/               各组件 Dockerfile（构建上下文＝仓根）
  engine/               引擎构建件（Phase-1 遗留）
  overlays/prod/        生产覆盖层
  platform-core/        platform-core k8s 清单
docs/
  baseline/             设计基线 v1 全套（基线、说明书 v1.9、专题设计、台账、索引、自检）
  aaas/                 AaaS 大评审与目标态详细设计（R1–R9、差距矩阵、迭代路线图）
  design/               实现级设计（前端二开与插件宿主 v2、插件 UI 宿主规范 v2、事件总线）
  evidence/             实测与验证报告
  team/                 团队协作规范模板
  research/             研究记录（被基线引用的取证材料）
  *.md                  技术契约与事实（引擎 API、四库端点、内网限制、ARM64…）
prompts/                各阶段执行提示词
scripts/                构建、仿真、离线工具
vendor/                 离线依赖
```

## 外部仓（已迁出）

| 仓 | 范围 |
|---|---|
| `dsh-deploy` | 整栈 compose、平台侧 k8s 清单、依赖件（PG/NATS/MinIO/Mongo/Gitea）、发布清单 `latest.yaml`、VM 同步脚本、镜像版本表 |
| `dsh-sdk-python` | Python SDK 与 CLI（`dsh_sdk` / `dsh_cli`） |
| `dsh-design` | 设计基线母本、台账、批次脚本归档（B30/B31/B36 及 desktop 启动脚本副本） |

> 门户（LibreChat 二开）与 Electron 桌面壳不在本仓；桌面壳源码可经归档 tag `archive/platform-desktop-2026-12-17` 找回。

## 本地开发

```powershell
pnpm install
pnpm verify          # lint + test + build
pnpm sim             # 本地仿真：mock 引擎 + 模拟四库/MCPHub
```

只跑核心服务：

```powershell
pnpm build
node packages/platform-core/dist/main.js      # 默认 DSH_ENV=local，监听 3100
curl http://127.0.0.1:3100/healthz
```

配置分层优先级：`环境变量` > `config/<env>.yaml` > `config/base.yaml`。`base.yaml` 不含任何环境专属地址；`local/test/prod` 只写差异键；容器注入用 `DSH__<SECTION>__<KEY>=value`。

## 发布链路

```
feat/<批次>-<主题>  ──push──►  GitHub
                                  │  GitHub Actions（云端 runner）
                                  ▼
                        docker build ──► 阿里云 ACR（namespace dsh-agent）
                                  │
                                  ▼
                    测试 VM 拉新 tag ──► kubectl set image ──► 滚动更新 ──► 前端可见
```

- 一个增量一个分支，全绿后合回 `main`；`main` 始终可部署
- 发布清单、回滚与手动兜底见 `dsh-deploy` 仓 `deploy/releases/latest.yaml` 与 `deploy/pipeline/`
- 云端构建的 workflow 在 26 批落地（`.github/workflows/`）

## 文档地图

| 想了解 | 看这里 |
|---|---|
| 设计基线（唯一权威口径） | `docs/baseline/设计基线-v1.md` |
| 概要与详细设计 | `docs/baseline/概要与详细设计说明书-v1.9.md` |
| 决策台账 / 冲突与待验证 / 编号索引 | `docs/baseline/设计基线-v1-*.md` |
| AaaS 目标态详细设计（R1–R9） | `docs/aaas/09-AaaS目标态详细设计总纲.md` |
| 设计—代码差距 | `docs/aaas/09-设计代码差距矩阵.md` |
| 第一版脚手架与迭代路线 | `docs/aaas/11-最小可用集与增量迭代路线图.md` |
| 前端二开与插件宿主 | `docs/design/frontend/前端二开与插件宿主-详细设计-v2.md` |
| 插件 UI 宿主规范（13 插槽） | `docs/design/frontend/插件UI宿主规范-v2.md` |
| 事件总线选型与设计 | `docs/design/事件总线-NATS-JetStream-设计-v1.md` |
| 引擎 API 契约 | `docs/engine-api-contract.md`、`docs/engine-adapter-contract-v0.md` |
| 四库端点契约 | `docs/fourlib-endpoint-contract.md` |
| 内网限制 / 离线依赖 | `docs/intranet-only-blockers.md`、`docs/intranet-offline-deps.md` |
| 新人上手 | `docs/DSH Agent新人上手指南.md` |

## 协作

- 分支：`main`（可部署）· `feat/<批次>-<主题>`（一批一分支）· `fix/*`（紧急修复）· `legacy-main-gitee`（旧托管快照，只读）
- 提交粒度：一批 = 一个 milestone = 3–6 个可独立合入的提交
- 团队协作细则（Git 流程、任务拆分、PR 与验收模板）：`docs/team/协作规范模板/`
