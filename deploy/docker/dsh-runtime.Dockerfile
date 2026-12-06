# B30-I02 · dsh alpha.3 运行时镜像（非 root / Node ≥ 24.22.3 / 构建期从公开包源安装）
# 口径（草案 §4.3.0、§4.3 I02）：
#   - 运行时不再由部署期 hostPath 挂载 dsh 闭包（24 批旧做法见 engine-bridge.Dockerfile 注释）；
#     dsh 可执行包在镜像构建期从公开 npm 安装，云端 runner 即可构建，不依赖仓内闭包目录。
#   - 可执行包：@deepseek-ai/dsh@0.2.3-alpha.3（bin: dsh → lib/bin.js；
#     engines: node ^24.22.3 || >=26.13.1；publishConfig.access=public）。
#     包名/版本/bin 已经源码探针 apps/cli/package.json 与公开 registry 元数据双重核实。
#   - 与 engine-bridge.Dockerfile 的关系：本镜像只承载 dsh base 运行时；engine-bridge 镜像
#     仍不内置运行时闭包，两者由 compose / k8s 清单编排到同一 Pod，本 Dockerfile 不改动旧做法。
#   - 镜像名走 dsh- 前缀：流水线矩阵 image=dsh-runtime（仓库名 dsh-agent/dsh-runtime）。
# 纪律：镜像内不含凭据、.env 与 git 元数据；运行配置一律部署期经 env / Secret 注入。
ARG DSH_VERSION=0.2.3-alpha.3

FROM crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com/dsh-agent/base-node:24-bookworm-slim AS runtime
ARG DSH_VERSION
ENV NODE_ENV=production \
    NPM_CONFIG_CACHE=/tmp/npm-cache \
    DSH_HOME=/app/.dsh

# 构建期 Node 版本下限断言（对齐 dsh engines ^24.22.3 || >=26.13.1）；不满足直接构建失败，不静默放行。
RUN node -e "const v=process.versions.node.split('.').map(Number); const ok=(v[0]===24&&v[1]>=22)||v[0]>=26; if(!ok){console.error('Node 版本不满足 dsh engines:',process.versions.node);process.exit(1)}"

WORKDIR /app

# 从公开包源安装 alpha.3 的 dsh 可执行包；不挂载任何 hostPath 闭包，装完清掉 npm 缓存。
RUN mkdir -p /tmp/npm-cache "${DSH_HOME}" \
 && npm install -g "@deepseek-ai/dsh@${DSH_VERSION}" \
 && npm cache clean --force \
 && rm -rf /tmp/npm-cache

# B31-I02：runtime 阶段加装 git——C4 profile 物化 / C3 workspace checkout-checkin 均以 Pod 内 git 为前提；
# 2026-12-06 真机实测本镜像与 base-node 基镜像内 git 均 MISSING。单条 RUN 完成 update→install→清索引，
# root 身份执行（在 USER node 之前）；不引入凭据、不 COPY .env、不产生 .git 元数据。
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# 运行期可写目录（DSH_HOME 等）归非 root 用户 node；与同目录其他镜像的非 root 口径一致。
RUN chown -R node:node /app
USER node

ENTRYPOINT ["dsh"]
CMD ["--help"]
