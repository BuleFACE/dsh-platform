# 23 批 · engine-bridge x64 镜像（多阶段 / 非 root）
# 25 批 2-3：基础镜像切 ACR 自存 base-node（私有仓拉取鉴权验证见 25 报告；DaoCloud 退役）。
# 24 批 r10：runtime/dsh 闭包不内置镜像——主仓 git 不跟踪该闭包（云端 checkout 无此目录），
#   闭包由部署期 hostPath 挂载（见 24c 清单 deploy/k8s/24-engine-real.yaml dsh-runtime 卷）。
# 纪律：镜像内仅占位运行配置；真实凭据一律部署期经 env/Secret 注入。
FROM crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com/dsh-agent/base-node:24-bookworm-slim AS build
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/engine-bridge/package.json packages/engine-bridge/
RUN npm install -g pnpm@9 \
 && pnpm install --frozen-lockfile --filter @dsh/engine-bridge...
COPY packages/shared packages/shared
COPY packages/engine-bridge packages/engine-bridge
RUN pnpm --filter @dsh/shared... run build \
 && pnpm --filter @dsh/engine-bridge run build \
 && pnpm --filter @dsh/engine-bridge deploy --prod /out

FROM crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com/dsh-agent/base-node:24-bookworm-slim AS runtime
ARG GIT_SHA
ENV NODE_ENV=production \
    DSH_RUNTIME_DIR=/app/runtime/dsh
ENV GIT_SHA=$GIT_SHA
WORKDIR /app
COPY --from=build --chown=node:node /out ./
# B31-I02：runtime 阶段加装 git——C4 profile 物化 / C3 workspace checkout-checkin 均以 Pod 内 git 为前提；
# 2026-12-06 真机实测本镜像与 base-node 基镜像内 git 均 MISSING。单条 RUN 完成 update→install→清索引，
# root 身份执行（在 USER node 之前）；不引入凭据、不 COPY .env、不产生 .git 元数据。
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
USER node
# 24 批裁决：ENV_CLEAN 断言烤进构建期
RUN test ! -e /app/.env && echo ENV_CLEAN_BAKED
EXPOSE 8100
CMD ["node", "dist/main.js"]
