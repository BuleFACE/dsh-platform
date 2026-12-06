# deploy/compose · B30 最小集单机编排

一条 `docker compose up` 起最小集：**platform-core + engine-bridge + dsh-runtime（base 运行时）+ mongo / nats / postgres**。

> 本条（B30-I03）只产出编排文件；镜像不在本地构建，全部取自 `-test` 仓库名（口径见下文「镜像口径对照」）。

## 1. 拓扑

```
                    ┌─────────────────────┐
   :3100  HTTP ───▶ │ platform-core       │  身份 / 服务账号 / 预设 / 组织 / 全局 provider
                    └──────────┬──────────┘
                               │ 会话打开 / turn / 事件（HTTP）
                    ┌──────────▼──────────┐
                    │ engine-bridge        │  薄网关 = base 的 SDK 宿主（:8100）
                    └──────────┬───────────┘
                               │ SDK 协议（JSON-RPC over stdio，子进程）
                    ┌──────────▼──────────┐
                    │ dsh-runtime          │  alpha.3 base 运行时闭包（共享卷对桥可见）
                    └─────────────────────┘

  依赖：mongo:27017 · nats:4222 (JetStream) · postgres:5432
```

## 2. 前置条件

- Docker Engine + Compose v2（`docker compose` 子命令）。
- 本机（开发机）未安装 docker / kubectl，属既知事实；本编排的真实起栈验收推到测试 VM 阶段执行。
- 凭据与仓库地址经 `.env` 注入：复制 `compose.env.example` 为 `.env` 后填值（`.env` 不入库）。

## 3. 起停

```powershell
# 在本目录（deploy/compose/）下
docker compose up -d        # 起栈（后台）
docker compose ps           # 看状态
docker compose logs -f      # 跟踪日志
docker compose down         # 停栈（保留数据卷）
docker compose down -v      # 停栈并删数据卷（联调重置用）
```

## 4. 服务清单

| 服务 | 镜像 | 容器端口 | 宿主端口 | depends_on | env 来源（变量名，值不入库） |
|---|---|---|---|---|---|
| mongo | `${MONGO_IMAGE:-mongo:7}` | 27017 | 27017 | — | `MONGO_ROOT_USERNAME`、`MONGO_ROOT_PASSWORD` |
| nats | `${NATS_IMAGE:-nats:2.10-alpine}` | 4222 | 4222 | — | （无业务 env） |
| postgres | `${POSTGRES_IMAGE:-postgres:16-alpine}` | 5432 | 5432 | — | `POSTGRES_USER`、`POSTGRES_PASSWORD`、`POSTGRES_DB` |
| dsh-runtime | `${IMAGE_REGISTRY}/dsh-agent/dsh-runtime-test:${IMAGE_TAG:-b30-76ea941}` | — | — | — | `DSH_RUNTIME_SRC`（闭包源路径，缺省 `/usr/local/lib/node_modules/@deepseek-ai/dsh`） |
| bootstrap | 同 platform-core 镜像 | — | — | postgres(healthy) | `DSH__SESSION__PG__URL`、`BOOTSTRAP_ORG`、`BOOTSTRAP_CLIENT_ID`、`BOOTSTRAP_CLIENT_SECRET`、`BOOTSTRAP_DISPLAY_NAME` |
| engine-bridge | `${IMAGE_REGISTRY}/dsh-agent/engine-bridge-test:${IMAGE_TAG:-b30-76ea941}` | 8100 | 8100 | nats、dsh-runtime | `DSH_BRIDGE_HOST`、`DSH_BRIDGE_PORT`、`DSH_EVENT_STORE`、`NATS_URL`、`DSH_INTERNAL_TOKEN`、`DSH_RUNTIME_DIR`、`DSH_BIN`、`DSH_BIN_ARGS`、`DSH_PRESET_ENABLED`、`DSH_PRESET_PROFILE`、`DSH_PRESET_HOME`、`DSH_WORKSPACE_ROOT`、`DSH_BRIDGE_PASSTHROUGH_ENV`、`DEEPSEEK_API_KEY`、`DEEPSEEK_BASE_URL`、`DSH_ARCHIVE_PLATFORM_URL`、`DSH_ARCHIVE_INTERNAL_TOKEN` |
| platform-core | `${IMAGE_REGISTRY}/dsh-agent/platform-core-test:${IMAGE_TAG:-b30-76ea941}` | 3100 | 3100 | mongo(healthy)、postgres(healthy)、nats、engine-bridge、bootstrap(completed) | 非敏感：`DSH__APP__ENV`、`DSH__SERVER__HOST`、`DSH__SERVER__PORT`、`DSH__LOGGING__LEVEL`、`DSH__ENGINE__ADAPTER`、`DSH__ENGINE__RESOLVER`、`DSH__ENGINE__BASEURL`、`DSH__ENGINE__TIMEOUTMS`、`DSH__STORAGE__MONGO__URI`、`DSH__STORAGE__MONGO__DBNAME`、`BUTLER_NATS_URL`、`DSH__EVENTS__NATS__URL`、`DSH__IDENTITY__CLIENTSCOPES`；凭据：`DSH__FACADE__APIKEY`、`DSH__MCP__FRAGMENT__HMACSECRET`、`DSH__ARCHIVE__INTERNALTOKEN`、`DSH__AUDIT__INGESTTOKEN`、`DSH__AUDIT__ADMINTOKEN`、`DSH__ENGINE__SCHEDULERTOKEN`、`DSH__FOURLIB__PG__URL`、`DSH__AUDIT__PG__URL`、`DSH__SESSION__PG__URL`、`DSH__IDENTITY__PG__URL`、`DSH__IDENTITY__ES256_PRIVATEKEY`、`DSH__IDENTITY__ES256_PUBLICKEY`、`DSH__AUTH__PORTALJWTSECRET`、`DSH__ORG__PG__URL`、`DSH__ORG__TOKEN`、`DSH__EVENTS__TOKEN`、`DSH_TICKER_TOKEN`、`DSH_MCP_SERVICE_TOKEN` |
| mcp-demo | `${DEMO_MCP_IMAGE:-node:22-alpine}` | 8300 | `127.0.0.1:8300`（仅回环，不对局域网 / 公网监听） | — | `DEMO_MCP_HOST`、`DEMO_MCP_PORT` |

> **mcp-demo 是演示占位，不是 MCP 本体**（B30-I20）：不做鉴权 / 审计 / 工具授权，仅给 e2e 06
> 步与手工演示提供一个能连上、能列工具的真端点；服务代码与说明见 `./mcp-demo/README.md`。

## 5. 变量

完整变量名与格式占位见 [`compose.env.example`](./compose.env.example)。要点：

- `IMAGE_REGISTRY`：ACR 仓库地址（不含路径），由部署环境注入，不入库。
- `IMAGE_TAG`：测试镜像 tag，缺省 `b30-76ea941`（基线 sha `76ea941` 前 7 位）。
- 所有连接串 / 令牌 / 密钥只以 `${VAR}` 引用出现在编排文件中；本仓库不含真实值。
- PG 连接串格式：`postgres://<user>:<password>@postgres:5432/<db>`；四库库 `dsh_fourlib`、审计库 `dsh_audit` 由 `initdb/01-create-databases.sql` 首启创建。

## 6. 镜像口径对照（草案 §4.3.0）

| 环节 | §4.3.0 口径 | 本编排落实 |
|---|---|---|
| issue 开 PR | 不构建镜像 | 本文件不含任何 build 指令；`docker compose up` 只拉镜像 |
| 测试镜像仓库名 | 独立 `<镜像名>-test`，与发布仓库隔离 | 三枚自建镜像均为 `<image>-test`：`platform-core-test`、`engine-bridge-test`、`dsh-runtime-test` |
| 测试镜像 tag | `b30-<提交号前 7 位>` | 缺省 `b30-76ea941`，可经 `IMAGE_TAG` 覆盖 |
| 测试侧使用 | 只拉取；不构建、不打 tag、不 push | 编排仅声明 `image:`，无 build context / 无推送动作 |
| 上游依赖镜像 | — | mongo / nats / postgres 为上游基础镜像，tag 经变量覆盖，不由本仓构建 |

> 镜像矩阵新增 `dsh-runtime` 与 `build.yml` 的接入归 I02；本编排按三枚自建镜像口径先行声明。

## 7. 待验收（推测试 VM 阶段执行）

本机无 docker，下列两条真实起栈验收在测试 VM 环境补做：

- `GET /healthz` → 200（注：源码健康路由为 `/healthz`，platform-core 与 engine-bridge 均是；派单口径中的 `/health` 即此路由）。
- `POST /v1/agents` → 201（`platform-core` 身份面；请求需带平台令牌，令牌值不入日志 / 回执）。
- 起栈后 `docker compose ps` 六服务均为 running；日志不含任何密钥明文。

## 8. 边界与已知偏差

- 白名单仅 `deploy/compose/**`；未改 `deploy/platform-core/**`、`deploy/releases/latest.yaml` 或任何 k8s 清单。
- **B30-I17 起 `dsh-runtime` 有明确形态**：卷空则从镜像内 `/usr/local/lib/node_modules/@deepseek-ai/dsh`
  幂等 `cp -a` 到 `/app/runtime/dsh`，填完 `sleep infinity` 常驻（供给容器）；卷非空跳过拷贝。
  填完仍缺 `lib/profile-boot.js` 就非零退出，**不静默常驻**。镜像本身未改（I02 产物不动）。
- **B30-I17 起 `engine-bridge` 的引擎命令改为 `DSH_BIN=node` + `DSH_BIN_ARGS=/app/runtime/dsh/lib/bin.js`**：
  桥容器里没有 `dsh` 可执行文件（闭包只在 `runtime-bundle` 卷里，入口是 `package.json` 的
  `bin.dsh = lib/bin.js`）。此前 `DSH_BIN=dsh` 直接 spawn ENOENT → turn 恒 `INITIALIZE_FAILED`。
- **B30-I17 起补 `bootstrap` 一次性服务**：SQL 目录挂到 `/sql/*`（`/bootstrap` 是只读绑定，嵌套挂载点建不出来），
  按相对路径递归执行既有 `.sql`（跳过 `.down.sql`）+ 幂等种一个服务主体（凭据只存 scrypt 哈希）。
  最小集此前**没有建表步骤**，平台端点一打库就 503。
- 单机编排中 engine-bridge 走 `DSH__ENGINE__RESOLVER=static` 直连桥地址，不经调度器；调度器（warmpool）不在本最小集内。
- NATS JetStream 流（`DSH_SESSIONS` / `ORG_EVENTS`）的初始化脚本在 k8s 侧由 init 容器承担；compose 形态下的流初始化方式待 I15 端到端验收脚本一并补齐。
- `initdb/01-create-databases.sql` 只在**空数据目录**首启执行；已有卷不会重跑——所以建表放在每次 `up` 都会跑的
  `bootstrap` 里（迁移全 `IF NOT EXISTS`），不要指望 `initdb` 补表。

