# 引擎镜像 v1（Phase 1 · 任务6）：DSH headless 基线 + 引擎桥 + 默认 patch + 基础插件层
#
# 构建模式（与调度线镜像一致，已在测试环境验证）：
#   桥 TS 在本地 CI 编译为 dist，镜像内拷贝产物；运行时仅有一个外部依赖 `nats`
#   （DSH_EVENT_STORE=nats 时桥经 nats.js 发布 canonical 事件到 JetStream），由下方 deps
#   阶段用 npm 单独装出干净 node_modules 后拷入。nats 为纯 JS 包（无原生绑定），alpine 下
#   装出的产物可直接在基线镜像（linux）运行。基线镜像已自带 Node 24.22.1，运行阶段不另装 Node。
#
# 环境差异全部走构建参数，换内网仓库/基础镜像时代码零改动；Dockerfile 内不写任何仓库地址/镜像 tag 默认值：
#   DSH_BASE_IMAGE  DSH headless 基线镜像，必须由构建期 --build-arg 注入
#                   （格式 <HARBOR>/<NAMESPACE>/<image>:<tag>）。Phase0 已验证基线版本
#                   deepseek-harness:devtools-min-0.2.1-rc.3 仅作历史记录，内网构建时替换为
#                   内网 Harbor 中存放的同名/同版本基线镜像，禁止在本文件固化仓库地址。
#   NODE_IMAGE      deps 阶段用于 `npm install nats` 的 Node 镜像（仅装运行时依赖，产出 node_modules）。
#   NPM_REGISTRY    deps 阶段 npm 源；离线/内网构建经 --build-arg 切私有源。
#
# 构建三硬约束（沿用 Phase0 报告 §6.2，当前模式下的落点）：
#   1. 锁file 由本地编译期保证一致性；deps 阶段仅装 nats 一个运行时依赖，面小可控
#   2. 服务端镜像无 GUI：不引入 Electron 二进制
#   3. 桥运行时依赖仅 `nats`（纯 JS），deps 阶段用 npm 平铺安装，无 pnpm isolated 软链缺失问题

# 无默认值：未传 --build-arg DSH_BASE_IMAGE=<...> 时构建在 FROM 处直接失败（fail-fast）。
ARG DSH_BASE_IMAGE
ARG NODE_IMAGE=node:24-alpine
ARG NPM_REGISTRY=https://registry.npmmirror.com

# deps 阶段：仅安装桥的运行时依赖（nats），产出平铺、无 pnpm 软链的 node_modules。
FROM ${NODE_IMAGE} AS deps
ARG NPM_REGISTRY
WORKDIR /deps
COPY packages/engine-bridge/package.json ./package.json
RUN npm config set registry "${NPM_REGISTRY}" \
 && npm install --omit=dev --no-audit --no-fund \
 && npm cache clean --force

FROM ${DSH_BASE_IMAGE} AS runtime
ENV NODE_ENV=production \
    DSH_BRIDGE_PORT=8100 \
    DSH_PATCH_PATH=/opt/dsh/patch.yml \
    DSH_CWD=/root \
    BRIDGE_IDLE_TIMEOUT_MS=120000

WORKDIR /opt/dsh/bridge
# 桥编译产物（本地 tsc 产出，CommonJS）
COPY packages/engine-bridge/dist ./dist
COPY packages/engine-bridge/package.json ./package.json
# 运行时依赖 node_modules（含 nats）：DSH_EVENT_STORE=nats 时桥 require('nats') 必需，缺失即启动崩溃。
COPY --from=deps /deps/node_modules ./node_modules
# 默认 patch：doubao 路由 + 默认模型；key 不入镜像，仅经 apiKeyEnv 引用 DOUBAO_API_KEY
COPY deploy/engine/patch.yml /opt/dsh/patch.yml

# 基础插件层：v1 不增删插件，沿用 headless profile 出厂默认工具栈
# （read / write / str-replace / edit / grep / glob / bash 等，清单见 docs/engine-image-v1.md §4）；
# 插件增删方法见该文档 §4.2。

EXPOSE 8100
# 覆盖基线镜像默认的 web+proxy entrypoint，前台运行桥服务
ENTRYPOINT ["node", "dist/main.js"]
