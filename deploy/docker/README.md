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

## 4. 推送策略（B27-I03 追加范围；B30-I02 补测试镜像口径）

- 触发：push 到 `main` 或 `feat/**`；另支持 `workflow_dispatch` 手动触发。
- 仅 `main` 分支构建后推送 ACR（tag `v<github.run_number>`）；`feat/**` 及其他 ref 只构建核验，**不推送**。该既有口径未改。
- 不推送的原因：功能分支镜像若与主干共用 `v<run_number>` 命名空间，一是每次推送烧构建额度，二是污染 ACR 版本序列，三是自动更新放开后同步器按 `created` 排序，会把未验收的功能分支镜像当成最新版部署上机。
- B30-I02 测试镜像口径：`workflow_dispatch` 提供 `push_test_image` 输入项；勾选后推送到**独立测试仓库名** `<镜像名>-test`，tag 为 `b30-<提交号前 7 位>`；发布仓库名与 `v<run_number>` 口径不变。隔离原因：同步器在清单缺失时按"最新创建"自动发现，测试镜像若落在发布仓库名下，会被误选为升级目标。
- 凭据缺失或登录失败时，守卫步骤直接 `::error::` 退出，不静默超时。

## 5. 回滚

workflow 改动可 `git revert` 对应提交，回到单源版本。各 Dockerfile 的 `FROM` 行不在本 issue 范围内（换源属另一议题）。
