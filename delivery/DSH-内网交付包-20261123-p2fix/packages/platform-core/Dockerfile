# 骨架镜像：platform-core（NestJS 11，Node 24）
# Phase 0 用途：ARM64 构建链路验证 + 后续 k3s 部署
# 环境差异全部走构建参数：--build-arg NPM_REGISTRY=...（生产内网换成私有源即可，代码零改动）
# NODE_IMAGE 同理：内网/离线场景换成私有仓库里的 node 基础镜像（可传本地已有镜像以便离线构建）
ARG NODE_IMAGE=node:24-alpine
FROM ${NODE_IMAGE} AS deps
ARG NPM_REGISTRY=https://registry.npmmirror.com
# 无 GUI 的服务端镜像不需要 Electron 二进制，跳过其 postinstall 下载（否则容器内构建会长时间卡住）
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
WORKDIR /app
RUN corepack enable
# 容器内不使用本机 .npmrc（其中 store-dir 是 Windows 路径），改为按构建参数生成
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/shared/package.json packages/shared/
COPY packages/platform-core/package.json packages/platform-core/
RUN printf 'registry=%s\nstrict-peer-dependencies=false\nauto-install-peers=true\nnode-linker=hoisted\n' "$NPM_REGISTRY" > .npmrc \
 && pnpm config set store-dir /root/.pnpm-store \
 && pnpm install --frozen-lockfile --filter @dsh/platform-core... --prod=false

ARG NODE_IMAGE=node:24-alpine
FROM ${NODE_IMAGE} AS build
ARG NODE_IMAGE
WORKDIR /app
RUN corepack enable
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages ./packages
COPY --from=deps /app/.npmrc ./
COPY tsconfig.base.json package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/shared ./packages/shared
COPY packages/platform-core ./packages/platform-core
COPY config ./config
RUN pnpm --filter @dsh/shared build && pnpm --filter @dsh/platform-core build

# TODO(Phase 1)：生产镜像应只装 --prod 依赖，当前为简化版（含 devDeps）
ARG NODE_IMAGE=node:24-alpine
FROM ${NODE_IMAGE} AS runtime
ARG NODE_IMAGE
WORKDIR /app
ENV NODE_ENV=production
ENV DSH_ENV=prod
COPY --from=build /app/packages/platform-core/dist ./packages/platform-core/dist
COPY --from=build /app/packages/platform-core/package.json ./packages/platform-core/
COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/packages/shared/package.json ./packages/shared/
COPY --from=build /app/config ./config
COPY --from=deps /app/node_modules ./node_modules
# workspace 包（@dsh/shared）在 node_modules 里是软链，容器内需重建链接
RUN mkdir -p node_modules/@dsh && ln -s /app/packages/shared node_modules/@dsh/shared
EXPOSE 3100
CMD ["node", "packages/platform-core/dist/main.js"]
