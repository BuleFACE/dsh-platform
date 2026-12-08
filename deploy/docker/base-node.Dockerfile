# B32 · base-node 基镜像（上游 node:24-bookworm-slim，linux/amd64 + linux/arm64 双臂）
# 口径：
#   - 本仓不在基镜像里烤系统包；git / ca-certificates 等由各业务镜像 runtime 阶段补齐
#     （见 platform-core.Dockerfile / engine-bridge.Dockerfile 的 B31-I02 步骤）。
#   - 上游 node:24-bookworm-slim 已含 linux/amd64 与 linux/arm64/v8（2026-12-09 经
#     `docker buildx imagetools inspect docker.io/library/node:24-bookworm-slim` 实证），
#     本 Dockerfile 不叠加额外层，双臂一致性由上游保证。
#   - 构建：由 .github/workflows/build.yml 的 base job 以 buildx 双臂构建并推送 ACR；
#     历史上 base-node 为仓外手工交付的 amd64 单臂产物，B32 起改由流水线双臂重建。
FROM docker.io/library/node:24-bookworm-slim
