# 23 批 · platform-core x64 镜像（多阶段 / node:24-bookworm-slim / 非 root / 配置全 env）
# 构建上下文＝主仓根快照；镜像内不含凭据、.tmp、冻结目录与 git 元数据（见根 .dockerignore）。
FROM crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com/dsh-agent/base-node:24-bookworm-slim AS build
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/platform-core/package.json packages/platform-core/
RUN npm install -g pnpm@9 \
 && pnpm install --frozen-lockfile --filter @dsh/platform-core...
COPY packages/shared packages/shared
COPY packages/platform-core packages/platform-core
RUN pnpm --filter @dsh/shared... run build \
 && pnpm --filter @dsh/platform-core run build \
 && pnpm --filter @dsh/platform-core deploy --prod /out

FROM crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com/dsh-agent/base-node:24-bookworm-slim AS runtime
ARG GIT_SHA
ENV NODE_ENV=production
ENV GIT_SHA=$GIT_SHA
WORKDIR /app
COPY --from=build --chown=node:node /out ./
COPY --chown=node:node deploy/docker/ensure-nats-stream.mjs ./ensure-nats-stream.mjs
# B33-I08-r2：运行期信封校验器需读冻结 schema（契约 §7.1.2 / I11 必过项）。
# 镜像内路径与 schema-validator.ts 的逐级上溯查找对齐：/app/docs/design/schemas/；
# 运行期读不到 schema 即线上 500，不许以「构建时应该带了」结案。
COPY --chown=node:node docs/design/schemas ./docs/design/schemas
# 配置目录＝仓库根 config/ 中**仅 yaml 骨架**（base+local overlay；loader 默认按仓库层级解析，容器内层级不同，故显式 DSH_CONFIG_DIR）
# 安全修复(23批)：config/*.env 侧车文件含本地真实凭据（untracked），严禁进镜像 → 只拷 yaml，值全走 env/Secret
COPY --chown=node:node config/base.yaml config/local.yaml /app-config/
ENV DSH_CONFIG_DIR=/app-config
# 24 批裁决：ENV_CLEAN 断言烤进构建期（侧车凭据 env 若入层即构建失败）
RUN test ! -e /app-config/admin.local.env && test ! -e /app-config/engine.local.env && test ! -e /app/.env && echo ENV_CLEAN_BAKED
# 运行期可写目录（.archive-store 等默认落在 cwd=/app），非 root 需预先授权整个 /app
RUN mkdir -p /app/.archive-store && chown -R node:node /app
# B31-I02：runtime 阶段加装 git——C4 profile 物化 / C3 workspace checkout-checkin 均以 Pod 内 git 为前提；
# 2026-12-06 真机实测本镜像与 base-node 基镜像内 git 均 MISSING。单条 RUN 完成 update→install→清索引，
# root 身份执行（在 USER node 之前）；不引入凭据、不 COPY .env、不产生 .git 元数据。
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
USER node
EXPOSE 3100
# 所有运行配置经 DSH__* 环境变量注入（见 deploy/k8s/23-available-set.yaml）；镜像不含任何凭据
CMD ["node", "dist/main.js"]
