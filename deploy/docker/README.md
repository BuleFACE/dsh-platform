# deploy/docker 镜像构建说明（B27-I03）

本目录承载主仓业务镜像的 Dockerfile；云端构建流水线见 `.github/workflows/build.yml`。

## 1. 基镜像来源

| 项 | 值 |
|---|---|
| 仓库 | 阿里云个人版 ACR |
| registry | `crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com` |
| 命名空间 | `dsh-agent` |
| 基镜像 | `base-node:24-bookworm-slim` |
| 被谁引用 | `platform-core.Dockerfile`、`engine-bridge.Dockerfile` 的 build / runtime 阶段 `FROM` |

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

## 3. 推送策略（B27-I03 追加范围）

- 触发：push 到 `main` 或 `feat/**`；另支持 `workflow_dispatch` 手动触发。
- 仅 `main` 分支构建后推送 ACR（tag `v<github.run_number>`）；`feat/**` 及其他 ref 只构建核验，**不推送**。
- 不推送的原因：功能分支镜像若与主干共用 `v<run_number>` 命名空间，一是每次推送烧构建额度，二是污染 ACR 版本序列，三是自动更新放开后同步器按 `created` 排序，会把未验收的功能分支镜像当成最新版部署上机。
- 凭据缺失或登录失败时，守卫步骤直接 `::error::` 退出，不静默超时。

## 4. 回滚

workflow 改动可 `git revert` 对应提交，回到单源版本。两个 Dockerfile 的 `FROM` 行不在本 issue 范围内（换源属另一议题）。
