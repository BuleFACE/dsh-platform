# 引擎镜像 v1（Phase 1 · 任务6）：DSH headless 基线 + 引擎桥 + 默认 patch + 基础插件层
#
# 构建模式（与调度线镜像一致，已在测试 VM 验证）：
#   桥 TS 在本地 CI 编译为 dist（零运行时外部依赖），镜像内只拷贝产物，不在容器内做 pnpm install/tsc，
#   避免构建期拉取工具链与 npm 源；基线镜像已自带 Node 24.22.1，无需 multi-stage 拷 Node。
#
# 环境差异全部走构建参数，换内网仓库/基础镜像时代码零改动：
#   DSH_BASE_IMAGE  DSH headless 基线镜像（默认 Phase0 已验证的 devtools-min-0.2.1-rc.3）
#   NODE_IMAGE      预留参数位：当前桥零依赖、运行阶段不另装 Node；未来需在镜像内装依赖时启用
#   NPM_REGISTRY    预留参数位：当前构建期不访问 npm 源；未来启用构建阶段时切换内网私有源
#
# 构建三硬约束（沿用 Phase0 报告 §6.2，当前模式下的落点）：
#   1. 锁file 由本地编译期保证一致性；镜像内无 install 步骤，不存在 frozen-lockfile 失败面
#   2. 服务端镜像无 GUI：不引入 Electron 二进制
#   3. 桥零外部运行时依赖，无 pnpm isolated 软链缺失问题

ARG DSH_BASE_IMAGE=192.168.66.10:30002/myapps/deepseek-harness:devtools-min-0.2.1-rc.3
ARG NODE_IMAGE=node:24-alpine
ARG NPM_REGISTRY=https://registry.npmmirror.com

FROM ${DSH_BASE_IMAGE} AS runtime
ENV NODE_ENV=production \
    DSH_BRIDGE_PORT=8100 \
    DSH_PATCH_PATH=/opt/dsh/patch.yml \
    DSH_CWD=/root \
    BRIDGE_IDLE_TIMEOUT_MS=120000

WORKDIR /opt/dsh/bridge
# 桥编译产物（本地 tsc 产出，CommonJS，仅依赖 node 内置模块）
COPY packages/engine-bridge/dist ./dist
COPY packages/engine-bridge/package.json ./package.json
# 默认 patch：doubao 路由 + 默认模型；key 不入镜像，仅经 apiKeyEnv 引用 DOUBAO_API_KEY
COPY deploy/engine/patch.yml /opt/dsh/patch.yml

# 基础插件层：v1 不增删插件，沿用 headless profile 出厂默认工具栈
# （read / write / str-replace / edit / grep / glob / bash 等，清单见 docs/engine-image-v1.md §4）；
# 插件增删方法见该文档 §4.2。

EXPOSE 8100
# 覆盖基线镜像默认的 web+proxy entrypoint，前台运行桥服务
ENTRYPOINT ["node", "dist/main.js"]
