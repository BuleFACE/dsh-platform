# 调度器镜像（Node 22；dist 由本地 CI 编译，容器内只装 prod 依赖）。
# 环境差异全部走构建参数：NODE_IMAGE（内网/离线换成私有仓库同名基础镜像）、NPM_REGISTRY。
ARG NODE_IMAGE=node:22-alpine
FROM ${NODE_IMAGE} AS deps
ARG NPM_REGISTRY=https://registry.npmmirror.com
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/scheduler/package.json packages/scheduler/
RUN printf 'registry=%s\nstrict-peer-dependencies=false\nauto-install-peers=true\nnode-linker=hoisted\n' "$NPM_REGISTRY" > .npmrc \
 && pnpm install --filter @dsh/scheduler --prod

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV DSH_ENV=test
COPY --from=deps /app/node_modules ./node_modules
COPY packages/scheduler/dist ./packages/scheduler/dist
COPY packages/scheduler/package.json ./packages/scheduler/
COPY config ./config
EXPOSE 8200
CMD ["node", "packages/scheduler/dist/main.js"]
