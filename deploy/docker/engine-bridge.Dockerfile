# 23 批 · engine-bridge x64 镜像（多阶段 / 非 root / 内含 runtime/dsh 闭包供预设与 headless 通道）
# 纪律：镜像内仅占位运行配置；真实凭据一律部署期经 env/Secret 注入。
FROM docker.m.daocloud.io/library/node:24-bookworm-slim AS build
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

FROM docker.m.daocloud.io/library/node:24-bookworm-slim AS runtime
ENV NODE_ENV=production \
    DSH_RUNTIME_DIR=/app/runtime/dsh
WORKDIR /app
COPY --from=build --chown=node:node /out ./
COPY --chown=node:node runtime/dsh ./runtime/dsh
USER node
# 24 批裁决：ENV_CLEAN 断言烤进构建期
RUN test ! -e /app/.env && echo ENV_CLEAN_BAKED
EXPOSE 8100
CMD ["node", "dist/main.js"]
