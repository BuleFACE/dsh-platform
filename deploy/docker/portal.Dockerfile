# 23 批 · portal（LibreChat api + 已构建 client）x64 镜像
# 多阶段：stage1 npm ci + build:packages + build:client + prune；stage2 非 root 运行 api/server/index.js。
# B-lite 页面（/dsh-admin、/api/dsh-chat）为服务端路由，随 api 源码入镜像；不重建 React 之外的东西。
FROM docker.m.daocloud.io/library/node:24-bookworm-slim AS build
WORKDIR /repo
# 修复（23 批）：npm workspaces 的 ci 必须先有全部 workspace package.json → 先整树 COPY 再 npm ci
# （.dockerignore 已排除 node_modules/dist/.env，上下文干净）
COPY packages/portal/librechat/ ./
# 修复（23 批第二轮）：api/package.json 的 xlsx 依赖是 file:../../../../vendor/sheetjs-ce-0.20.3.tgz，
# 在主仓布局下解析到「主仓根 /vendor」；容器内 WORKDIR=/repo 时该相对路径落到 /vendor → 用 librechat 自带 vendor 副本补齐
RUN mkdir -p /vendor && cp vendor/sheetjs-ce-0.20.3.tgz /vendor/sheetjs-ce-0.20.3.tgz
RUN npm ci --no-audit --no-fund
RUN npm run build:packages \
 && npm run build:client \
 && npm prune --omit=dev --no-audit --no-fund

FROM docker.m.daocloud.io/library/node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
# 修复（23 批第三轮）：COPY --from=build 的源路径以「该阶段根 /」解析，不看 WORKDIR → 必须写绝对路径 /repo/...
COPY --from=build --chown=node:node /repo/node_modules ./node_modules
COPY --from=build --chown=node:node /repo/api ./api
COPY --from=build --chown=node:node /repo/client/dist ./client/dist
COPY --from=build --chown=node:node /repo/packages ./packages
COPY --from=build --chown=node:node /repo/config ./config
COPY --from=build --chown=node:node /repo/vendor ./vendor
COPY --from=build --chown=node:node /repo/package.json ./package.json
COPY --from=build --chown=node:node /repo/librechat.yaml ./librechat.yaml
# 修复（23 批第四轮）：WORKDIR /app 为 root 属主，winston daily-rotate 启动即 mkdir /app/logs → EACCES 崩溃；
# 预建可写目录并整体 chown（logs=winston，images=LibreChat 本地文件输出缺省路径）
RUN mkdir -p /app/logs /app/images && chown -R node:node /app
# 24 批裁决：ENV_CLEAN 断言烤进构建期（.env 若入层即构建失败）
RUN test ! -e /app/.env && test ! -e /app/config/.env && echo ENV_CLEAN_BAKED
USER node
EXPOSE 3080
# 运行配置全 env：PORT/HOST/DSH_PLATFORM_BASEURL/DSH_PLATFORM_INTERNAL_TOKEN/DSH_C7_INTERNAL_TOKEN/DSH_PLATFORM_ADMIN_TOKEN/MONGO_URI 等
CMD ["node", "api/server/index.js"]
