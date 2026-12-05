# B30 / B31 最小集运行落地方案与 issue 草案（v1）

> 定位：把主线从"演示可用"转为"能运行的 Agent CLI / SDK 最小集产品"。B30 做到：用 Python 代码或命令行快速建一个 agent（服务账号 + 预设），预设里声明 dsh 插件，经 SDK / CLI 可改插件配置，agent 以服务常驻运行，API 可按 agent 调用。B31 做到：组织身份与角色分配、全局 LLM provider 配置、接通真模型。B32 预留 IM 交互。
> 运行形态：**dsh base + 薄网关**。网关经 DSH 官方 SDK 协议驱动常驻 base 进程，不再以一次性 runner 为主路径。
> 运行时版本：`dsh-v0.2.3-alpha.3`（master 头 `841f76d3c5`）。
> 本文件是**待派版本**。B30 的 15 条可直接派；B31 按条目重排，待 B30-I01 回执后再拆 issue。

---

## 0. 一句话结论

B29 的 62 条已全部合入 `batch/29`（`76ea941`），但它把 agent 的执行压在"每轮拉起一个一次性进程"的通道上，装不进预设与插件组合，做不出"agent 作为服务常驻"。B30 把执行形态换成 **base 常驻 + 网关经 SDK 协议驱动**，共 15 条、7.5 人日、5 波；B31 在其上做组织管理与全局模型配置并接真模型，共 5 人日；两批合计 12.5 人日。

---

## 1. 拍板记录（2026-12-05）

| 编号 | 事项 | 结论 | 影响 |
|---|---|---|---|
| D-4 | 解除 D-1（"管家只走 headless + patch，`agentPreset` 通道保持休眠"） | 解除。预设通道成为唯一主通道 | B29 的 D-1 作废；B29 已合代码不回退，通道默认值在 B30-I14 关闭 |
| D-5 | IM 交互 | 留到 B32 | B30 / B31 不出现任何 IM 代码 |
| D-6 | 平台须能全局改 LLM provider | 三层：全局 provider（管理员改）/ 预设只选 route 下的 model / 密钥只存变量名引用、不明文入库 | 落 B31-K02 |
| D-7 | 网关对接 base 的方式 | **SDK 协议**（JSON-RPC，按行分帧，走 stdio）。网关是 base 进程的父进程，两者同 Pod | 落 B30-I12 / I13；headless 一次性 runner 撤出主路径 |
| D-8 | MCP 服务挂在哪一层 | 用 dsh 原生 `mcp-client` / `mcp-manager`，不自研客户端。预设 `plugins[]` 里 package 为 `@deepseek-ai/dsh-mcp-client` 的条目，渲染进 profile patch 的 `mcp-manager.config.servers`，随进程启动固化；不写进 per-turn 合成的 patch。B29 的片段签名 / 派生令牌 / 工具交集链保留，但降级为"需要按人隔离时才启用" | 落 I09 渲染规则；与基线 BL-G05（外脑用原生 mcp-manager、不自研）一致 |
| — | 运行时版本 | alpha.3，不再按 rc.3 写 | B30-I01 先核差异 |

---

## 2. 目标形态

```
 用户 / 程序
   │  dsh CLI            dsh_sdk (Python)         HTTP /v1/*
   ▼                        ▼                         ▼
 ┌──────────────────────────────────────────────────────────────┐
 │ platform-core（前台，不含 agent 逻辑）                         │
 │  身份 · 服务账号 · 预设(presets + plugins[]) · 全局 provider · 组织 │
 └──────────────┬───────────────────────────────────────────────┘
                │ 会话打开 / turn / 事件订阅
                ▼
 ┌──────────────────────────────────────────────────────────────┐
 │ engine-bridge（薄网关 = base 的 SDK 宿主）                     │
 │  · 按预设渲染 profile + cordis.patch.yml（增量写）             │
 │  · 常驻拉起 `dsh --profile <名>` 子进程，一个进程服务多个会话    │
 │  · 多路复用会话、转发事件、进程崩溃重启                        │
 └──────────────┬───────────────────────────────────────────────┘
                │ SDK 协议（JSON-RPC over stdio，stdout 只放协议帧）
                ▼
 ┌──────────────────────────────────────────────────────────────┐
 │ dsh base（alpha.3，常驻）                                      │
 │  profile · agent preset · 插件树 · 团队/子智能体 · 模型适配器     │
 └───────────────────────────────────────────────────────────────┘
```

三条不变量：

1. 网关里不写 agent 逻辑。人设、技能、插件、子智能体都由 base 自己装载。
2. 预设只描述"这个 agent 是什么"，不描述"引擎怎么起"。渲染是单向的：预设 → profile patch。
3. 插件配置的唯一修改入口是平台（CLI `plugin set` / SDK），由平台落到引擎配置；不绕过平台直接改文件。

---

## 3. alpha.3 已核实事实

以下均取自 `D:\DoubaoRepo\_archive-DSHAgent-20261202\.src-probe\dsh-src-0.2.3-alpha.3`（用 `git show HEAD:<path>` 读）。

| 事实 | 出处 | 对本方案的意义 |
|---|---|---|
| `dsh --profile sdk` 启动 JSON-RPC 服务器；按会话开 session、排入提示词、流式回传事件与 agent 状态，含 subagent 完成事件 | `packages/sdk/README.zh.md` | 常驻服务形态是官方自带的，不需要自造 |
| 服务器插件 `@deepseek-ai/dsh-sdk-jsonrpc-server` 挂为 `jsonrpc` 插件；**stdout 只承载协议帧，不得组合 stdout logger** | `packages/sdk/server/README.zh.md` | 日志全部走 stderr；网关解析 stdout 时按行分帧 |
| 客户端（TS）以"具名 profile + 有序 patch"启动 dsh；Python SDK 同协议 | `packages/sdk/README.zh.md`、`python/README.zh.md` | 网关用 TS 客户端；平台 Python SDK 与官方同协议，可衔接 |
| 初始化时选 provider / model / reasoningEffort / maxTokens；恢复会话沿用初始化选定的模型路由 | `python/sdk/README.zh.md`、`packages/sdk/server/README.zh.md` | 模型是**进程级**选择 → 不同预设的 model 不同时需要不同进程（I01 待证） |
| 每次启动必须显式指定 Harness home；SDK 不会静默读 `~/.dsh` | `python/README.zh.md` | 每个 agent 一个 home 目录，归 I12 管理 |
| 支持 `session/resume`、审批请求转发、工作目录读写、原生 slash 命令 | 同上 | 续接会话、权限交互不需自研 |
| `agentPreset` 能力经普通 Cordis 配置声明；每个 agent 按所选修订看到自己的工具、提示词、技能 | `packages/preset/README.zh.md` | 预设 → profile patch 这条渲染路线成立 |
| 一次性 runner 对带预设会话仍直接抛错 | `packages/bundle/headless/src/index.ts:197` | headless 不能当主路径，D-7 成立 |
| Node 下限 `^24.22.3 || >=26.13.1` | 根 `package.json` | 镜像基础层须 ≥ 24.22.3 |

**未核实（全部压到 B30-I01）**：预设是进程级还是会话级；插件配置改动能否经 patch 在进程重启后生效、是否支持热生效；rc.3 → alpha.3 网关现用入口的差异清单；Python 运行时 wheel 是否有 ARM64 版；TS 客户端启动规格里 patch 的精确传法。

---

## 4. B30：Agent 运行最小集（15 条，7.5 人日，5 波）

### 4.1 清单

| 编号 | 名称 | 人日 | 依赖 | 波次 | 目录线（白名单） |
|---|---|---|---|---|---|
| I01 | alpha.3 SDK 差异核查 | 0.5 | — | 1 | `docs/reviews/B30-I01-回执.md` |
| I02 | dsh alpha.3 运行时镜像与流水线接入 | 0.5 | — | 1 | `deploy/docker/dsh-runtime.Dockerfile`、`.github/workflows/build.yml`、`deploy/docker/README.md` |
| I03 | compose 单机编排 | 0.5 | — | 1 | `deploy/compose/**` |
| I04 | k8s 清单升 B29 并补 `/v1` 入口 | 0.5 | — | 1 | `deploy/platform-core/**`、`deploy/k8s/**` |
| I05 | 门面按 `metadata.agentPreset` 选预设 | 0.5 | — | 2 | `packages/platform-core/src/facade/facade.controller.ts`（含 test） |
| I06 | 预设 manifest 增 `plugins[]` | 0.5 | — | 2 | `packages/platform-core/src/org/preset-{composer,controller,repository}.ts`（含 test）、`docs/contracts/b30-api-v1.md` |
| I07 | 服务账号 CLI | 0.5 | — | 2 | `clients/python/dsh-cli/dsh_cli/agents.py`（含 test） |
| I08 | SDK `AgentsClient` | 0.5 | — | 2 | `clients/python/dsh-sdk/dsh_sdk/agents.py`、`dsh_sdk/__init__.py`（含 test） |
| I09 | 预设渲染器：manifest → profile patch 内容 | 0.5 | I01, I06 | 3 | `packages/engine-bridge/src/profile-render.ts`（新，含 test） |
| I10 | 插件配置落盘与生效 | 0.5 | I09, I12 | 4 | `packages/engine-bridge/src/profile-store.ts`（新，含 test） |
| I11 | CLI `plugin ls/get/set` | 0.5 | I06 | 3 | `clients/python/dsh-cli/dsh_cli/plugin.py`（新，含 test）、`dsh_cli/__main__.py` |
| I12 | SDK 宿主：常驻 base 进程管理 | 0.5 | I01 | 3 | `packages/engine-bridge/src/sdk-host.ts`（新，含 test） |
| I13 | 会话多路复用与事件桥 | 0.5 | I09, I12 | 4 | `packages/engine-bridge/src/http-server.ts`、`src/runner.ts`、`src/main.ts`（含 test） |
| I14 | headless 撤出主路径 | 0.5 | I13 | 5 | `packages/engine-bridge/src/config.ts`、`src/preset.ts`（含 test） |
| I15 | 端到端验收脚本 | 0.5 | I02, I03, I10, I13, I14 | 5 | `scripts/b30/e2e/**`、`docs/reviews/B30-I15-回执.md` |

波次并发均为 4（第 2 波后各波补位）。与上一版清单的对应：I01=J00、I02=J01、I03=J02、I04=J03、I05=J04、I06=J05、I09+I10=J06、I11=J07、I07=J08、I08=J09、I15=J11；`dsh agent init`（原 J10）并入 I07（`dsh agent create --from <模板>`）；I12 / I13 / I14 为 D-7 新增。

### 4.2 通用约束（每条 issue 都适用）

- 分支 `issue/30-Ixx` 自 `batch/30` 切；工作树 `D:\DoubaoRepo\wt-b30-Ixx`；PR 指向 `batch/30`。`batch/30` 自 `batch/29`（`76ea941`）切，不动 `main`，不打 tag。
- 只动白名单文件；需要动白名单外的文件即停，写进回执"阻塞"栏。
- 改 `cordis.patch.yml` 类文件：先取现有内容，在其上增量改，禁止整文件覆盖。
- 镜像一律由 GitHub Actions（`.github/workflows/build.yml`）构建，不在本地、不在测试 VM 上构建。PR 阶段不触发构建。测试 VM 只负责拉取，拉取前先 `df`，可用 < 30G 即停。
- 不碰生产 `192.168.11.50 / 192.168.11.47`。凭据值不得出现在任何输出、日志、回执里。
- 回执统一写到 `docs/reviews/B30-Ixx-回执.md`，必含：改了什么 / 验收实测输出 / 注意事项 / 阻塞。
- 公共验收命令：`pnpm --filter @dsh/platform-core test`、`pnpm --filter @dsh/engine-bridge test`、`python -m pytest clients/python -q`、CI 的 lint / typecheck / test 三项全绿。

### 4.3 逐条 issue 草案

**I01 alpha.3 SDK 差异核查（0.5）**
- 目标：只读核查，写一份能直接支撑 I09 / I12 的回执。必答六问：①`dsh --profile sdk` 的启动参数、home 约定、patch 传法；②预设是进程级还是会话级（给出源码行号）；③插件配置经 patch 改后，是重启生效还是热生效；④rc.3 → alpha.3 间 `packages/engine-bridge` 现用入口（`profile-boot`、`agents.create/resume`、`agentPresets.mount`、`projectJsonRun`）的差异；⑤`packages/boot/plugin-manager` 提供哪些"当前 profile 插件操作"；⑥Python 运行时 wheel 的平台矩阵（有无 ARM64）。
- 验收：回执每一问都有 `git show` 命令与输出摘录；第 ② 问给出明确结论并说明进程池粒度。
- 停止条件：若结论是 SDK 协议不能承载预设，立即停，不出方案，报首席架构师。

### 4.3.0 镜像构建口径（I02–I04、I15 共用）

现状（实查 `build.yml`，26 批起启用）：push 到 `main` 或 `feat/**` 触发，矩阵只有 `platform-core`、`engine-bridge` 两个镜像；**仅 `main` 推送阿里云镜像仓库**，其余分支只构建核验不推送；tag 为 `v<运行序号>`；只出 amd64。测试 VM 上的同步器按 `deploy/releases/latest.yaml` 取版本，清单缺失时回落到"仓库里最新创建的镜像"。

B30 起的口径：

| 环节 | 做法 |
|---|---|
| issue 开 PR | 不构建（不变） |
| issue 合入 `batch/30` 后 | 对批次头提交手动触发一次构建（`workflow_dispatch`），三个镜像一起构建核验，不推送 |
| 要上测试 VM 验收时 | 同一次手动构建追加推送，但推到**独立的测试仓库名** `<镜像名>-test`，tag 为 `b30-<提交号前 7 位>`；发布仓库名不变 |
| 测试 VM | 只拉取 `<镜像名>-test:b30-<sha>`，先 `df`；不构建、不打 tag、不 push |
| `main` 合入后 | 维持原策略：`v<运行序号>` 推送发布仓库，由发布清单与同步器接管 |

为什么隔离到 `-test` 仓库名：同步器在清单缺失时会按"最新创建"自动发现，测试镜像若落在发布仓库名下，会被误选为升级目标。

`build.yml` 需要改三处：矩阵加 `dsh-runtime`；`workflow_dispatch` 增加"是否推送测试镜像"的输入项；推送目标按输入项切到 `-test` 仓库名。改动归 I02。

**I02 dsh alpha.3 运行时镜像 Dockerfile 与流水线接入（0.5）**
- 目标：新增 `deploy/docker/dsh-runtime.Dockerfile`，产出含 alpha.3 base 的镜像（`dsh-` 前缀命名），非 root，Node ≥ 24.22.3。运行时不走 hostPath 挂载闭包的老路，改为构建期从公开包源安装 alpha.3 的 dsh 可执行包，这样云端 runner 也能构建。同时按 4.2.1 改 `build.yml`。现有 `engine-bridge.Dockerfile` 不内置运行时闭包的做法保持不变。
- 验收：在 `batch/30` 上手动触发 Actions，三个镜像构建任务全部成功（核验日志为证）；测试镜像推到 `-test` 仓库名后，测试 VM 拉取成功，`docker run --rm <镜像> dsh --version` 输出 alpha.3、`node --version` ≥ 24.22.3。
- 注意：alpha.3 的 dsh 可执行包在包源上的确切名称与版本号未核实，先核实再写 Dockerfile；核实不到即停，写进回执"阻塞"栏。

**I03 compose 单机编排（0.5）**
- 目标：`deploy/compose/` 下起 platform-core + engine-bridge + base 运行时 + mongo / nats / postgres，一条 `docker compose up` 可用；镜像全部取自 `-test` 仓库名，本地不构建。
- 验收：本机 compose 起栈后 `GET /health` 200；`POST /v1/agents` 返回 201；输出不含任何密钥。

**I04 k8s 清单升 B29 并补 `/v1` 入口（0.5）**
- 目标：`deploy/platform-core/04-platform-core.yaml` 与 B29 合入内容对齐（I60fix 的 9 个 `secretKeyRef` 已在）；给 platform-core 加 ClusterIP 之外的 `/v1` 入口（NodePort 或 Ingress，二选一，回执写理由）。`deploy/releases/latest.yaml` 不动。
- 验收：`kubectl apply --dry-run=client` 通过；测试 VM 的 `dsh23` 改用 `-test` 镜像后 `GET /v1/presets` 不再 404。`dsh23` 的发布清单（`deploy/releases/latest.yaml`）不动。

**I05 门面按 `metadata.agentPreset` 选预设（0.5）**
- 目标：`/v1/chat/completions` 请求体 `metadata.agentPreset` 有值时，取该预设合成结果（systemPrompt / model / plugins）随会话打开请求下发；无值时行为逐字不变。
- 验收：单测覆盖"有预设 / 无预设 / 预设不存在"三例；platform-core 全量测试通过。

**I06 预设 manifest 增 `plugins[]`（0.5）**
- 目标：manifest 增 `plugins[]`，元素为 `{name, package, config}`；`config` 的值允许引用密钥变量名（`${VAR}`），不允许明文密钥。`preset-composer` 的合成结果带上 `plugins[]`。契约文档新建 `docs/contracts/b30-api-v1.md`，写清字段、校验规则、与 B29 的差异。
- 验收：带 `plugins[]` 的预设可发布、可读回；含明文 `apiKey` 字样的 `config` 被拒（单测）。

**I07 服务账号 CLI（0.5）**
- 目标：`dsh agent create --org --name --responsible --preset [--from <模板名>]`、`dsh agent ls`、`dsh agent show`。`--from` 用平台内置模板生成预设草稿（至少一个带 `plugins[]` 的模板），等价于原"agent init"。
- 验收：全新环境一条命令建出服务账号 + 预设，`show` 能回显 `plugins[]`；不打印 secret 两次（只创建时返回一次）。

**I08 SDK `AgentsClient`（0.5）**
- 目标：`dsh_sdk.AgentsClient`：`create / list / get`；`Agent.run(text, on_event=)` 打开一个会话并跑一轮，事件按 B29 的 NDJSON 契约回调，`asyncio` 版可选。
- 验收：单测 + 对 fake 平台的集成测试通过；纯标准库，零 wheels。

**I09 预设渲染器（0.5）**
- 目标：纯函数 `renderProfilePatch(preset, orgConfig, globalProviderRoutes) -> {profileName, patchYamlText}`。输出包含：agent preset 声明、`plugins[]` 对应的插件配置、model 映射到 route 下的模型名。不做任何读写盘。
- `profileName` 必须能区分（预设 × 模型路由）：`<预设名>@<route>`，同预设不同 route 不得同名（I01 裁决：一进程一组合）。
- `plugins[]` 分两类渲染：① `package` 为 `@deepseek-ai/dsh-mcp-client` 的条目（D-8），渲染进 profile patch 的 `mcp-manager.config.servers.<name>` 段，字段取 `transport / url / headers / toolCallTimeoutMs / failOnStartupError`，`headers` 支持但演示期留空；② 其余插件渲染为独立插件行（`- id / name / config`）。
- 验收：快照测试覆盖"无插件 / 带插件 / 含密钥变量引用 / 带一个 mcp 条目"四例；带 mcp 条目时断言输出落在 `mcp-manager.servers` 段而非顶层插件行；同预设两个 route 的 `profileName` 不同名；输出经 alpha.3 的配置校验（按 I01 回执给出的命令）通过。

**I10 插件配置落盘与生效（0.5）**
- 目标：`ProfileStore`：把 I09 的渲染结果增量写到该预设的 `cordis.patch.yml`（保留文件里已有、本次未涉及的内容），记录版本；`plugin set` 之后按 I01 回执的结论选择"重启该进程"或"热生效"。
- 验收：已有额外内容的 patch 文件经写入后，额外内容仍在（单测）；`plugin set` 后新 turn 用上新配置（端到端，可先用回声 provider）。

**I11 CLI `plugin ls/get/set`（0.5）**
- 目标：`dsh plugin ls <预设>`、`dsh plugin get <预设> <插件>`、`dsh plugin set <预设> <插件> <json 或 key=value…>`。`set` 走平台 API，不直接改引擎文件；值含密钥时只接受变量名引用。
- 验收：三命令对 fake 平台测试通过；`set` 后 `get` 回显一致。

**I12 SDK 宿主：常驻 base 进程管理（0.5）**
- 目标：`SdkHost`：按 `(profile, 模型路由)` 维护常驻子进程池；启动规格含 profile、有序 patch、home、cwd；负责心跳、崩溃重启（退避）、优雅 `shutdown`；stderr 进日志，stdout 只交给协议解析。
- 验收：单测覆盖"启动 / 复用 / 崩溃重启 / shutdown"；对 alpha.3 真实二进制做一次"启动 → initialize → shutdown"的冒烟（记录于回执）。

**I13 会话多路复用与事件桥（0.5）**
- 目标：网关的会话打开 / turn / 事件订阅改走 `SdkHost`；对外事件契约与现有 NDJSON 逐字同构（status / thinking / text / tool_call / tool_result / final）；子智能体完成事件透传为新行类型。
- 验收：`packages/engine-bridge` 现有测试在替换后通过；契约快照测试无 diff。

**I14 headless 撤出主路径（0.5）**
- 目标：无预设会话默认也走 SDK 宿主；headless 路径以开关 `DSH_LEGACY_HEADLESS=1` 保留为回退，默认关闭。
- 验收：默认配置下不带预设的会话不再出现 `--profile headless` 的 spawn（单测断言 argv）；开关打开时旧行为可用。

**I15 端到端验收（0.5）**
- 目标：脚本串起：compose 起栈 → `dsh agent create` → `dsh plugin set` → SDK `Agent.create().run()` → 事件流可见 → 续接第二轮。
- 验收：全程无密钥输出；预期失败用例单独标注；回执含逐步输出摘录。本轮用回声 provider，不接真模型。

### 4.4 B30 的停止条件

- I01 判定 SDK 协议不能承载预设。
- 任一 issue 需要改白名单外的文件，或需要新增 issue。
- 同一 PR CI 红两次修不好。
- 累计滑期 ≥ 1 人日。

---

## 5. B31：组织管理 + 全局模型配置 + 真模型（5 人日）

按条目重排如下；每条拆成 ≤ 0.5 人日的 issue 待 B30-I01 回执后进行，因为进程粒度会影响 K03 的拆法。

| 编号 | 条目 | 人日 | 内容 | 依赖 |
|---|---|---|---|---|
| K01 | 组织管理与鉴权收紧 | 1.5 | 组织 CRUD、成员、角色；给用户账号和服务账号分配组织身份与角色；`AUTH_MODE` 从 `shadow` 切 `enforce`（旧 facade key 路径下线） | B30-I07 / I08 |
| K02 | 全局 LLM provider | 1.0 | 管理接口 + `dsh provider ls/set` + SDK `ProviderClient`；渲染进引擎 profile 的 `providers` 段（route、baseURL、models、`apiKeyEnv`）；密钥只存 Secret 与变量名引用（D-6） | B30-I09 / I10 / I11 |
| K03 | 宿主接通真模型 | 1.5 | alpha.3 运行时进镜像与 compose / k8s 清单；网关启动规格带模型路由；env 白名单放行 `apiKeyEnv` 指向的变量 | B30-I12 / I13 / I14，K02 |
| K04 | 模型联调 | 1.0 | 本地用 OpenAI 兼容端点联调；内网千问只出配置清单，不在本地连 | K03 |

不变量：预设里只能选 route 下已有的 model，不能改 provider；`GET` 任何 provider 配置都不回显密钥值。

---

## 6. 遗留项（不属 B30 / B31，需另行裁定）

- `issue/29-I63`（`09030d5`，dsh23 部署 PG16 并注入连接串）：**已裁定补合**——以 `batch/29` 为 base 补 PR，登记进 B29 台账；若 `batch/29` 已并入 `main`，同一 PR 再向 `main` 补一次，确保重建测试环境时可复现。
- 契约 `b29-api-v1.md` 的 B4 `event emit` 应写 `200|201`，未改。
- `wt-top` 的文档提交未 push。
- B29 四项真机门（管家会话 allocate/reap、portal `/api/user`、NATS 建流容量、arm64 前置）未跑；其中 arm64 前置与 B30-I01 第 ⑥ 问合并处理。

---

## 7. 选型依据

| 方案 | 做法 | 结论 | 理由 |
|---|---|---|---|
| A | 维持现状：每轮 spawn 一次性进程，自研薄驱动装预设 | 不选 | 一次性 runner 官方不组合预设；自研驱动按 rc.3 写、未接真模型；无常驻，起不了"服务" |
| B | 网关作 base 的 SDK 宿主，经官方 JSON-RPC 协议驱动常驻进程 | **选** | 官方维护；Python SDK 同协议；预设、插件、子智能体由引擎自己装载；事件与续接现成 |
| C | ACP 自动化协议 | 暂不选 | 面向自动化客户端；能否承载预设未核，列入 I01 第 ⑤ 问一并看 |

---

## 8. 风险清单

1. 预设若为进程级，则每个 `(预设, 模型路由)` 一个常驻进程，内存随预设数线性增长。缓解：I12 做进程池上限与空闲回收；I01 给出结论后决定是否在 B31 加"预设归并"约束。
2. SDK 协议跨版本变动的风险由 I01 兜底；alpha.3 之后升级须重跑 I01 的六问。
3. 网关与 base 同 Pod，网关崩溃会带走 base 进程；会话状态依赖 base 自身的持久化，续接经 `session/resume`。
4. 平台 Python SDK 是薄 HTTP 客户端，不打包官方运行时 wheel（体积与 ARM64 可得性未知）；"SDK 直连本地引擎"留到 B32 评估。
5. B30 验收用回声 provider，真模型行为（超时、长轮次、子智能体）到 B31-K04 才暴露。
6. `AUTH_MODE=enforce` 会切断 30180 门户的旧 key 路径，K01 须与门户切换同窗口执行。
7. 测试镜像走云端构建并推到 `-test` 仓库名，会占用阿里云镜像仓库额度与存储；每批只保留当批的测试 tag，上一批的在批次收口时清理。
8. `build.yml` 目前只出 amd64。生产是鲲鹏 ARM64，arm64 镜像怎么出（云端跨架构构建，或内网 ARM64 机器构建）在 B31-K03 定，B30 不处理。
9. alpha.3 的 dsh 可执行包能否在构建期从公开包源装到，尚未核实；装不到则云端构建走不通，I02 会停下上报。
10. `mcp-manager` 的 `failOnStartupError` 默认 false：MCP 服务地址错 / 连不上时进程照常启动、只是没有工具，表现为"agent 说它不会"，而不是报错。缓解：I15 的端到端脚本加一步 probe（列出工具数与名字）；演示上台前必须看到工具清单。
11. MCP 服务进 profile（D-8）后，同一常驻进程内所有会话共用这一组服务，做不到按用户差异化授权。缓解：需要按人隔离时回退到 B29 的绑定链（保留未删）；B30/B31 不做。

---

## 9. 下一步

1. 本文件经确认后，建 `batch/30`，派第 1 波 I01–I04（4 条并行）。PR 阶段不构建；合入后对批次头手动触发一次 Actions 构建，测试镜像推到 `-test` 仓库名，测试 VM 只拉取（拉取前查磁盘），`dsh23` 改用测试镜像。
2. I01 回执回收后复核 I09 / I12 的口径，再派第 2 波。
3. B31 在 B30 第 3 波派出时拆 issue。
