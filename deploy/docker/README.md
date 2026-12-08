# deploy/docker 镜像构建说明（B27-I03）

本目录承载主仓业务镜像的 Dockerfile；云端构建流水线见 `.github/workflows/build.yml`。

## 1. 基镜像来源

| 项 | 值 |
|---|---|
| 仓库 | 阿里云个人版 ACR |
| registry | `crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com` |
| 命名空间 | `dsh-agent` |
| 基镜像 | `base-node:24-bookworm-slim` |
| 被谁引用 | `platform-core.Dockerfile`、`engine-bridge.Dockerfile`、`dsh-runtime.Dockerfile` 的 runtime 阶段 `FROM` |

- 根 `package.json` engines：`node >=24 <25`、`pnpm >=9`。基镜像标签虽写 `24-bookworm-slim`，镜像内实际 Node 版本以运行核验为准（见下节）。
- 基镜像为私有仓，拉取需 ACR 凭据。凭据存于仓库 Actions secrets：`ACR_REGISTRY` / `ACR_USERNAME` / `ACR_PASSWORD`；workflow 先登录再拉取/构建，文件内零硬编码。
- **B32 起基镜像改由流水线双臂构建**：`deploy/docker/base-node.Dockerfile` 以上游 `node:24-bookworm-slim` 为底，由 `build.yml` 的 `base` job 经 buildx 构建 `linux/amd64,linux/arm64` 双臂推送；历史上为仓外手工交付的 amd64 单臂产物。
- `portal.Dockerfile` 为仓库重组前遗留，门户镜像在独立仓构建，不在本流水线范围内。

## 2. 基镜像 Node 版本核验命令

在已登录 ACR 的机器上执行（`<registry>` 取 secret `ACR_REGISTRY`，即上表 registry）：

```bash
docker login <registry> -u <ACR_USERNAME> -p <ACR_PASSWORD>
docker run --rm <registry>/dsh-agent/base-node:24-bookworm-slim node -v
# 期望输出：v24.x.x（主版本必须为 24，对齐 engines >=24 <25）
```

云端流水线在 `base-probe` job 中自动执行同一核验：登录 ACR → 拉取基镜像 → `node -v` → 断言主版本为 24；不满足则 job 失败，并在日志以 `::error::` 给出明确报错。

## 3. dsh-runtime 运行时镜像（B30-I02）

| 项 | 值 |
|---|---|
| 镜像名 | `dsh-runtime`（`dsh-` 前缀；发布仓库名 `dsh-agent/dsh-runtime`，测试口径 `dsh-runtime-test`） |
| Dockerfile | `deploy/docker/dsh-runtime.Dockerfile` |
| 可执行包 | `@deepseek-ai/dsh@0.2.3-alpha.3`（公开 npm；bin `dsh` → `lib/bin.js`） |
| Node 下限 | engines `^24.22.3 \|\| >=26.13.1`；Dockerfile 构建期断言 Node ≥ 24.22.3，不满足直接构建失败 |
| 运行身份 | 非 root（`node` 用户） |
| 闭包来源 | 构建期从公开包源安装 dsh 可执行包；**不**使用部署期 hostPath 挂载的仓内闭包（24 批旧做法），云端 runner 即可构建 |

- 包名 / 版本 / bin 已经双重核实：源码探针 `apps/cli/package.json`（`name=@deepseek-ai/dsh`、`version=0.2.3-alpha.3`、`bin.dsh=lib/bin.js`）与公开 registry 该版本元数据一致；传递依赖 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-sdk-app` 等同版本在 registry 可得，tarball 内含 `lib/bin.js`。
- 本镜像只承载 dsh base 运行时；`engine-bridge.Dockerfile` 仍不内置运行时闭包，两者由 compose / k8s 清单编排到同一 Pod。
- 本机不构建镜像；真实构建、`-test` 推送与 `docker run --rm <镜像> dsh --version` 冒烟属批次级验收（由 GitHub Actions 流水线执行，见下节）。

## 4. 镜像内置 git（B31-I02）

2026-12-06 真机实测：`dsh-engine-bridge` / `dsh-runtime` / `dsh-platform-core` 容器内 `git --version` 全部 MISSING，基镜像 `base-node:24-bookworm-slim` 同样没有。B31 C3（workspace checkout/checkin）与 C4（profile 物化）链路均以 Pod 内 git 为前提，故在三个业务镜像的 **runtime 阶段**补齐。

| 项 | 口径 |
|---|---|
| 覆盖镜像 | `dsh-runtime`、`engine-bridge`、`platform-core`（build 阶段不装，git 不进最终镜像层） |
| 版本来源 | Debian bookworm 官方 apt 源（与 `24-bookworm-slim` 同发行版）；`apt-get install -y --no-install-recommends git ca-certificates`，版本以构建期 bookworm 仓库快照为准 |
| apt 层写法 | 单条 `RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*`；root 身份执行（在 `USER node` 之前） |
| 体积增量预估 | **+40~50MB/镜像**（git 及依赖、ca-certificates）；实测待构建后以 `docker images` / 分层对比留痕 |
| 离线构建影响 | 构建机需可达 Debian apt 源；纯离线环境需预置 apt 镜像源或本地包源，否则该层构建失败（见回执风险节） |

**为什么不由 base-node 带**：B32 起 `base-node:24-bookworm-slim` 虽由本仓流水线双臂构建，但基镜像仍刻意不烤 git/ca-certificates（只保留上游 node 运行时，减小基镜像体积与双臂维护面）；git 由三个业务镜像 runtime 阶段补齐。若后续要把 git 下沉到基镜像，改 `base-node.Dockerfile` 并在 `base` job 重建即可。

**纪律重申**：apt 层不引入任何凭据、不 COPY `.env`、不产生 `.git` 元数据；运行配置仍一律部署期经 env / Secret 注入。

## 5. 推送策略（B27-I03 追加范围；B30-I02 补测试镜像口径）

- 触发：push 到 `main` 或 `feat/**`；另支持 `workflow_dispatch` 手动触发。
- 仅 `main` 分支构建后推送 ACR（tag `v<github.run_number>`）；`feat/**` 及其他 ref 只构建核验，**不推送**。该既有口径未改。
- 不推送的原因：功能分支镜像若与主干共用 `v<run_number>` 命名空间，一是每次推送烧构建额度，二是污染 ACR 版本序列，三是自动更新放开后同步器按 `created` 排序，会把未验收的功能分支镜像当成最新版部署上机。
- B30-I02 测试镜像口径：`workflow_dispatch` 提供 `push_test_image` 输入项；勾选后推送到**独立测试仓库名** `<镜像名>-test`，tag 为 `b30-<提交号前 7 位>`；发布仓库名与 `v<run_number>` 口径不变。隔离原因：同步器在清单缺失时按"最新创建"自动发现，测试镜像若落在发布仓库名下，会被误选为升级目标。
- 凭据缺失或登录失败时，守卫步骤直接 `::error::` 退出，不静默超时。
- **B32 多架构**：`platform-core` / `engine-bridge` 构建 `linux/amd64,linux/arm64` 双臂；`dsh-runtime` 暂只构 `linux/amd64`（R1 未批、运行时闭包为 x64 构建，arm64 未验）。多架构在 amd64 runner 上经 QEMU 模拟 arm64；镜像一律走本流水线构建，不在测试机本地 build。

## 6. 回滚

workflow 改动可 `git revert` 对应提交，回到单源版本。各 Dockerfile 的 `FROM` 行不在本 issue 范围内（换源属另一议题）。
