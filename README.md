# DSH Agent 产品化重构 · Monorepo

DSH 只做 **headless 引擎**（Engine-as-a-Service）；门户与会话层 **二开 LibreChat（MIT）**，源码在独立仓 `librechat-dsh`；
自研核心收窄为 **引擎适配器 / 调度器 / 四库网关 / 任务中心**。全栈 Node 24 + TypeScript。

> 当前阶段：**脚手架最小集已跑通，进入搭积木阶段**。积木清单见
> [`docs/开发计划-脚手架增量-26批起-20261202.md`](docs/开发计划-脚手架增量-26批起-20261202.md)。

## 仓库

| 仓库 | 地址 | 内容 |
|---|---|---|
| 主仓（本仓库） | `github.com/BuleFACE/dsh-platform` | platform-core、engine-bridge、shared、scheduler、desktop、deploy、config、docs |
| 门户仓（独立） | `github.com/BuleFACE/librechat-dsh` | LibreChat 二开（fork，含上游完整历史） |

两仓均私有，`main` 为开发主线。历史 Gitee 主线以 `legacy-main-gitee` 分支保留。

## 架构一览

```
用户浏览器 ──► LibreChat 门户（门户仓）         NodePort 30180
                 │  /api/dsh-admin/*  代理 ──► platform-core  /admin/*（只读 8 条）
                 │  /api/dsh-chat/*   轻量对话页 ──► platform-core  /v1/chat/completions
                 │  custom endpoint ───────────►  platform-core  /v1（OpenAI 兼容 facade）
                 ▼
             platform-core （自研核心：适配器 + 调度 + 四库网关 + 任务中心）   端口 3100
                 │  C7 事件总线（NATS JetStream）
                 ▼
             engine-bridge（引擎会话桥）──► DSH headless 引擎（Pod 内 dsh 进程）

依赖：MongoDB（门户）/ PostgreSQL（四库 + 审计）/ NATS（C7）/ MinIO（归档）
```

## 目录结构

```
config/                  配置基线：base.yaml + <env>.yaml + <env>.env（同一代码，只换配置）
packages/
  shared/                引擎适配器契约 + OpenAI 兼容 facade + mock 引擎
  platform-core/         NestJS 核心服务：/v1、/admin、/healthz；模块 admin/c7/session/archive/audit/mcp/facade/fourlib
  engine-bridge/         DSH 引擎会话桥：一个 Pod 一个 dsh 进程，接 C7
  scheduler/             调度器（暖池 PoC → 生产调度）
  dsh-plugin-agent-memory/   DSH 记忆插件（原生插件形态）
  dsh-plugin-event-seam/     DSH 事件缝插件
  desktop/               Electron 桌面壳（探针阶段）
  portal/                LibreChat 二开落点（源码在独立仓，此处仅 librechat.yaml 配置）
deploy/
  docker/                platform-core / engine-bridge / portal 三个 Dockerfile
  k8s/                   k3s 部署清单（23-available-set、24-engine-real）
  deps/                  MongoDB / PostgreSQL / NATS / MinIO 清单
  platform-core/ portal/ scheduler/ engine/   各组件部署清单
  overlays/prod/         生产覆盖层（kustomize）
  pipeline/              手动交付 runbook + 流水线草案
docs/                    技术事实文档（契约、回滚、内网限制）+ 开发计划
prompts/                 Agent 执行提示词（内网研发、市场）
scripts/                 构建、部署、仿真、离线工具
vendor/                  第三方依赖（离线）
```

## 本地开发

### 环境要求

- Node 24（`engines` 锁 `>=24 <25`），pnpm 9
- 依赖与构建产物统一落 D 盘（`.npmrc` 已配置 store-dir）

### 常用命令

```powershell
pnpm install          # 安装依赖
pnpm lint             # 全仓 lint
pnpm test             # 全仓单测（vitest）
pnpm build            # 全仓编译
pnpm verify           # lint + test + build 三件套
pnpm sim              # 本地仿真（mock 引擎 + 模拟四库/MCPHub）
```

### 本地跑 platform-core

```powershell
pnpm build
node packages/platform-core/dist/main.js     # 默认 DSH_ENV=local
curl http://127.0.0.1:3100/healthz
curl http://127.0.0.1:3100/v1/models
```

## 配置分层（硬约束：环境差异零代码改动）

优先级：`环境变量` > `config/<env>.yaml` > `config/base.yaml`

- `base.yaml`：结构、默认值、模型清单，**不含任何环境专属地址**
- `local.yaml` / `test.yaml` / `prod.yaml`：只写差异键（深合并，数组整体替换）
- `*.env`：`DSH__<SECTION>__<KEY>=value` 形式的最高优先级覆盖，容器/部署时注入
- 环境选择：`DSH_ENV=local|test|prod`；配置目录：`DSH_CONFIG_DIR`（默认为仓库 `config/`）

## 常态运行与发布链路

**测试 VM 常驻环境**（x86 Debian 13 + k3s）：门户 `http://192.168.66.10:30180`，namespace `dsh23`。

```
开发：feat/<批次>-<主题> 分支 ──► push GitHub
                                              │
构建：GitHub Actions 云端 runner ──► docker build ──► push 阿里云 ACR（namespace dsh-agent）
                                              │
发布：VM 拉取新 tag ──► kubectl set image ──► 滚动更新 ──► 前端可见
```

- 每个增量一个分支（`feat/26-xxx`），合回 `main` 后自动触发构建；具体 workflow 见 `.github/workflows/`（26 批落地）
- VM 侧同步：当前手动 `~/dsh-update.sh <组件:tag>`，26 批改为自动拉取
- 镜像 tag 规则、回滚口径见 [`deploy/pipeline/手动交付三步-runbook.md`](deploy/pipeline/手动交付三步-runbook.md)

## 开发节奏：脚手架 + 积木

1. 脚手架（已完成）：门户 ↔ platform-core ↔ engine-bridge ↔ 引擎 全链路跑通，云构打通，刷新持久化修复
2. 每批积木（26 批起）：**一个分支 = 一个 milestone = 3~6 个 issue**，同分支顺序提交，全绿后合回 `main`
3. 四条线并行：A 前端 / B 后端 / C API 调用 / D 四库四作用域
4. 批次、看板、待拍决策见开发计划文档

## 文档索引

| 类别 | 文档 |
|---|---|
| 开发计划（当前） | `docs/开发计划-脚手架增量-26批起-20261202.md` |
| 设计基线 v1 | `_snapshot-20261130/01-设计文档-当前版/`（本地，不入库） |
| 引擎 API 契约 | `docs/engine-api-contract.md`、`docs/engine-adapter-contract-v0.md` |
| 插件运行时事实 | `docs/dsh-plugin-runtime-facts.md`、`docs/dsh-mnemon-contract.md` |
| 四库端点契约 | `docs/fourlib-endpoint-contract.md` |
| 内网限制与离线 | `docs/intranet-only-blockers.md`、`docs/intranet-offline-deps.md` |
| ARM64 构建 | `docs/arm64-build.md` |
| 桌面壳 | `docs/desktop-shell.md` |
| 新人上手 | `docs/DSH Agent新人上手指南.md` |
| 交付 runbook | `deploy/pipeline/手动交付三步-runbook.md` |

## 分支约定

| 分支 | 用途 |
|---|---|
| `main` | 开发主线，始终可部署 |
| `feat/<批次>-<主题>` | 每批增量，合回 `main` 后删 |
| `legacy-main-gitee` | Gitee 旧主线快照，只读 |
| `fix/*` | 紧急修复，从 `main` 拉出，修完即合 |

Phase0~2 的执行报告、CodeReview、交付包文档副本已于 2026-12-02 从版本库移除，本地 `delivery/`、根目录老报告仍保留在磁盘供追溯。
