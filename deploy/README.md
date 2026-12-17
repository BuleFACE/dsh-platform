# deploy/（dsh-platform 保留部分）

本目录在 S4 瘦身之后只保留与镜像构建、平台核心清单、引擎构建件、生产覆盖层直接相关的内容；
整栈 compose、依赖件清单、门户清单、发布清单、VM 同步脚本、镜像版本表已迁至独立仓
[`dsh-deploy`](https://github.com/BuleFACE/dsh-deploy)，以该仓为准。

## 本仓保留内容

| 路径 | 作用 |
|---|---|
| `docker/` | 各组件 Dockerfile（base-node / platform-core / engine-bridge / dsh-runtime / agentd 等）；构建上下文＝仓根 |
| `engine/` | 引擎镜像 Dockerfile、内网模型端点 patch 与引擎 Pod 凭据 Secret 模板（Phase-1 遗留） |
| `platform-core/` | platform-core 的 Namespace / ConfigMap / Secret / PVC / Deployment / 审计清理 CronJob 清单 |
| `overlays/prod/` | 生产覆盖层骨架：取值表、变量示例与渲染说明；只改配置不改代码 |

## 已迁出内容（见 dsh-deploy 仓）

- `compose/` 单机整栈编排与种子、initdb SQL、MCP 演示占位服务
- `deps/` PG / MinIO / Mongo / Namespace 依赖件清单
- `gitea/` 测试机 Gitea compose
- `k8s/` 平台侧 k8s/k3s 清单与渲染脚本
- `portal/` 门户 ConfigMap / Secret / Deployment 清单
- `releases/` 发布清单（`latest.yaml` 唯一真源，内容冻结）与历史批次清单
- `vm/` VM 同步器、回滚/更新脚本、systemd 单元、健康与状态库
- `pipeline/` 手工交付 runbook 与流水线草案

## 凭据与地址纪律（强制）

- **清单内不写凭据**：所有 token / 密码 / 连接串 / AK/SK 均为占位；真实值只经 Secret 注入，禁止提交入库。
- **清单内不写环境地址**：地址以 Service DNS 或占位表达，真实端点由部署层替换。
- **镜像禁止 `latest`**：占位 tag 上线前替换为固定版本；可复现构建、可追溯回滚。
- 部署顺序、依赖连接变量、探针与回滚方式以 `dsh-deploy` 仓清单为准。
