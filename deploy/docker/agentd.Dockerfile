# B33-I11-r2 · agentd 镜像（多阶段 / 与 platform-core 同一 base 与 Node 主版本 24 / 非 root）
# 构建上下文＝主仓根快照；镜像内不含凭据、.tmp、冻结目录与 git 元数据（见根 .dockerignore）。
#
# 布局硬约束（真机踩过，不可挪）：
#   dist 必须落在容器内 `/app/packages/agentd/dist`。`packages/agentd/src/envelope.ts#repoRoot()`
#   由 `__dirname` 上溯三级推仓根：放成 `/app/packages/agentd/dist` 才命中 `/app/docs/design/schemas`；
#   放到 `/app/agentd` 会去找只读的 `/docs/...` 直接 ENOENT，容器根只读无法事后补救。
FROM crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com/dsh-agent/base-node:24-bookworm-slim AS build
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/agentd/package.json packages/agentd/
RUN npm install -g pnpm@9 \
 && pnpm install --frozen-lockfile --filter @deepseek-ai/dsh-agentd...
COPY packages/agentd packages/agentd
RUN pnpm --filter @deepseek-ai/dsh-agentd run build

FROM crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com/dsh-agent/base-node:24-bookworm-slim AS runtime
ARG GIT_SHA
ENV NODE_ENV=production
ENV GIT_SHA=$GIT_SHA
WORKDIR /app
# 生产依赖：agentd 运行期至少 `nats`（pnpm 隔离布局——根 `node_modules/.pnpm` + 包级 `node_modules` 符号链接同拷）。
COPY --from=build --chown=node:node /repo/node_modules ./node_modules
COPY --from=build --chown=node:node /repo/packages/agentd/node_modules ./packages/agentd/node_modules
COPY --from=build --chown=node:node /repo/packages/agentd/dist ./packages/agentd/dist
# 运行期信封校验器读冻结 schema（契约 §7.1.2 / I11 必过项）；路径与 `repoRoot()` 上溯三级对齐。
COPY --chown=node:node docs/design/schemas ./docs/design/schemas
RUN mkdir -p /app/.archive-store && chown -R node:node /app
USER node
# 出站消费者：无端口暴露；命令从 DSH_COMMANDS 流拉取，结果写 dsh_command_state / dsh_session_headers 只读。
CMD ["node", "packages/agentd/dist/main.js"]
