# C — MCPHub 部署依赖、硬依赖与 ARM64 / 离线可行性研究记录

- 调研日期：2026-11-28
- 研究对象：开源 MCP 网关 / 控制平面 MCPHub（GitHub `samanhappy/mcphub`，npm `@samanhappy/mcphub`，调研基线版本 1.2.5，Apache-2.0）
- 取证渠道：官方文档站 `docs.mcphub.app`、GitHub 仓库（main 分支源码 / 文档 / CI workflow / K8s 示例）、npm registry 元数据、GitHub Issues API。**未连接我方内网，未改动本地已有文件。**
- 不可达声明：Docker Hub（`hub.docker.com`、`registry-1.docker.io`、`auth.docker.io`）在本机与可联网测试 VM（192.168.66.10）上均连接超时，无法直接读取已发布镜像的 manifest 列表、tag 清单与各架构 digest。本文关于镜像架构的判断，基于仓库内 CI 构建配置、Dockerfile、lockfile 与测试文档原文，**未对已推送镜像做拉取验证**；凡属此限制下无法直接确认之处，均已标注「未直接验证 / 推测」。

---

## 0. 一句话结论（先答二选一）

**纯文件模式即可支撑「基础网关 + 本地账号密码鉴权 + 分组路由 + Bearer Key」，不需要为 MCPHub 新增一套 PostgreSQL；PG 属于可选项，只在需要 SSO 登录（Better Auth / OIDC）、多副本横向扩展、智能路由向量检索、活动审计记录时才成为必需。**

对应我方基准（ARM64 鲲鹏 920 + 麒麟 V10 + k3s v1.30，物理隔离，只允许 NATS 作为新组件唯一有状态件）：**单 Pod 文件模式路线可以接受，不新增有状态组件；但 SSO、多副本、智能路由三项能力在我方环境内不可用（或需复用内网既有 PG 才能开启）。** ARM64 方面：官方 CI 按 `linux/amd64,linux/arm64` 双平台构建，Dockerfile 基础镜像为多架构官方镜像，lockfile 含 linux-arm64 预编译依赖；**arm64 已发布产物未能通过 manifest 直接核实，属"高概率支持、需离线实测导入后运行验证"。**

---

## 1. 存储与硬依赖

### 1.1 是否强依赖 PostgreSQL？——否，PG 是可选模式

源码中数据库模式由 `USE_DB` 显式控制，否则按 `DB_URL` 是否存在自动检测；未设置时走 JSON 文件 DAO 工厂。

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/src/dao/DaoFactory.ts`（原文节选）：

```ts
export async function initializeDaoFactory(): Promise<void> {
  // If USE_DB is explicitly set, use its value; otherwise, auto-detect based on DB_URL presence
  const useDatabase =
    process.env.USE_DB !== undefined ? process.env.USE_DB === 'true' : !!process.env.DB_URL;
  if (useDatabase) {
    logger.log('Using database-backed DAO implementations');
    const { DatabaseDaoFactory } = await import('./DatabaseDaoFactory.js');
    setDaoFactory(DatabaseDaoFactory.getInstance());
  } else {
    logger.log('Using file-based DAO implementations');
    setDaoFactory(JsonFileDaoFactory.getInstance());
  }
}
```

启动入口同样按此判断，仅在数据库模式下才初始化 DB 连接，失败则退出；文件模式不发起 PG 连接。

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/src/index.ts`（原文节选）：

```ts
const useDatabase =
  process.env.USE_DB !== undefined ? process.env.USE_DB === 'true' : !!process.env.DB_URL;
if (useDatabase) {
  logger.log('Database mode enabled, initializing...');
  const dbInitialized = await initializeDatabaseMode();
  if (!dbInitialized) {
    logger.error('Failed to initialize database mode');
    process.exit(1);
  }
}
```

官方文档将 PG 定位为 `mcp_settings.json` 的**替代方案**，不是前置条件：

[证据] `https://docs.mcphub.app/zh/configuration/database-configuration`（仓库原文 `docs/zh/configuration/database-configuration.mdx`）：

> 「MCPHub 支持将配置数据存储在 PostgreSQL 数据库中，作为 `mcp_settings.json` 文件配置的替代方案。」
> 「您只需设置 `DB_URL` 即可启用数据库模式。MCPHub 会自动检测 `DB_URL` 是否存在并启用数据库模式。如果需要在设置了 `DB_URL` 的情况下禁用数据库模式，可以显式设置 `USE_DB=false`。」

文档安装先决条件也把 PG + pgvector 列为智能路由的**可选**要求，而非网关本体要求：

[证据] `https://docs.mcphub.app/zh/installation`（仓库原文 `docs/zh/installation.mdx`）：

> 「先决条件：Node.js 22+（用于本地开发）；Docker（推荐用于生产环境）；pnpm（用于本地开发）。智能路由的可选要求：PostgreSQL 带 pgvector 扩展；LLM 提供商（OpenAI 或兼容）API 密钥。」

**结论：文件模式（不设 `DB_URL`、不设 `USE_DB=true`）是官方一等部署形态**，文档快速开始即为单容器 + 挂载 `./data`：

[证据] `https://docs.mcphub.app/zh/configuration/docker-setup`（仓库原文 `docs/zh/configuration/docker-setup.mdx`）：

```bash
docker pull samanhappy/mcphub:latest
docker run -d --name mcphub -p 3000:3000 -v ./data:/app/data samanhappy/mcphub:latest
```

### 1.2 PG + pgvector 是给哪些功能用的？可否关闭而不影响基础网关与鉴权？

**用途 A：智能路由（`/mcp/$smart` 向量语义检索）。** 工具名/描述被转成向量嵌入，存入 PG 的 `vector_embeddings` 表（pgvector 扩展），查询时做余弦相似度检索。

[证据] `https://docs.mcphub.app/zh/features/smart-routing`（仓库原文 `docs/zh/features/smart-routing.mdx`）：

> 「前置条件——必需组件：1. 带有 pgvector 的 PostgreSQL：用于嵌入存储的向量数据库；2. 嵌入服务：OpenAI API 或兼容服务；3. 环境配置：正确的配置变量。」
> 「将工具信息转换为向量嵌入；使用 pgvector 将嵌入存储在 PostgreSQL 中。」

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/src/db/connection.ts`（原文节选）：

```ts
const createRequiredExtensions = async (dataSource: DataSource): Promise<void> => {
  await dataSource.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp";');
  await dataSource.query('CREATE EXTENSION IF NOT EXISTS vector;');
};
```

[证据] 数据库文档「数据库架构」表清单（`docs/zh/configuration/database-configuration.mdx`）：

> 「`vector_embeddings` - 向量搜索数据（用于智能路由）」

**用途 B：数据库模式下的全部持久化（用户、服务器、分组、系统配置、Bearer Key、OAuth 客户端/令牌、凭据绑定、通行密钥等）。** 不启用 DB 模式时，这些写入 JSON 文件及其伴随文件。

**可否关闭：可以。** 智能路由总开关默认关闭；不配置 `DB_URL` 即不启用 DB 模式，基础网关、本地密码登录、分组路由、Bearer Key 鉴权仍在文件模式下运行。

[证据] `https://docs.mcphub.app/zh/configuration/environment-variables`（仓库原文 `docs/zh/configuration/environment-variables.mdx`）：

> 「`SMART_ROUTING_ENABLED` | 默认 `false` | 智能路由的规范总开关。」
> 「启用智能路由至少需要配置 `DB_URL`、OpenAI 兼容嵌入服务和开关变量。」

注意：智能路由除 PG 外还依赖**外部嵌入 API**（OpenAI / Azure OpenAI / 兼容服务），属于运行期出站调用；物理隔离环境内若无兼容嵌入服务，该功能即使接了 PG 也不可用。

### 1.3 是否还需要 Redis、对象存储或其它中间件？

**Redis：不需要。** 源码中 Redis 客户端仅服务于 hosted（托管 SaaS 数据平面）模式下的节点间事件订阅；自托管单实例 / 多副本均不启用。

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/hostedEventSubscriber.ts`（原文节选）：

```ts
function redisUrl(): string | null {
  return process.env.HUB_EVENT_REDIS_URL || null;
}
function shouldSubscribeToRedisEvents(): boolean {
  if (!isHostedModeEnabled()) return false;
  if ((process.env.HUB_EVENT_TRANSPORT || '').toLowerCase() === 'webhook') return false;
  return Boolean(redisUrl());
}
```

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/hostedMode.ts`：

```ts
export function isHostedModeEnabled(): boolean {
  return process.env.HUB_MODE === 'hosted';
}
```

> 说明：仓库根 `docker-compose.db.yml` 与文档「生产配置」compose 示例里出现了 `redis:7-alpine` 与 `REDIS_URL`，但源码门禁表明自托管模式不连接 Redis；该示例属于面向 hosted/复杂拓扑的参考编排，**不是自托管必需拓扑**。[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/docker-compose.db.yml`；`docs/zh/configuration/docker-setup.mdx` 第 259、299-310 行。

**对象存储（S3/MinIO）：不需要，产品未提供该后端。** 文件暂存（file staging）内容落本地目录，文档明确说明暂不提供 S3/MinIO。

[证据] `https://docs.mcphub.app/zh/features/file-staging`（仓库原文 `docs/zh/features/file-staging.mdx`）：

> 「暂存目前不提供 S3/MinIO 或多节点存储、响应路径自动识别或自动注入 `downloadUrl`、MCP Apps 文件 API、已签发引用的撤销路径、非 SSH 适配器，以及操作系统级隔离。」

**其它中间件：未发现。** 依赖清单中无消息队列、无独立缓存服务；多副本模式共享的是 PostgreSQL，不引入新总线。

[证据] `https://docs.mcphub.app/zh/configuration/replicas`（仓库原文 `docs/configuration/replicas.mdx`）：

> 「Replica mode is opt-in (`MCPHUB_REPLICA_MODE=true`). Identical MCPHub instances share PostgreSQL behind a load balancer.」
> 「This version does not include cross-region disaster recovery, seamless session migration, exactly-once tool execution, a separate control-plane service, or shared stdio/filesystem state.」

**典型单体部署描述（源码 + 文档口径）：一个应用进程 + 可选 PG；无 Redis、无对象存储。** 文件模式下持久化内容为容器内 `/app/data` 目录（配置 JSON、`.credentials.json`、`.credentials.key`、`.passkeys.json`、暂存内容），需要持久化时挂载该目录。

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/entrypoint.sh`（原文节选）：

```bash
if [ -z "$MCPHUB_SETTING_PATH" ]; then
  if [ -f /app/mcp_settings.json ]; then
    export MCPHUB_SETTING_PATH=/app/mcp_settings.json
  else
    export MCPHUB_SETTING_PATH=/app/data/mcp_settings.json
  fi
fi
```

### 1.4 文件模式下缺失 / 降级的能力清单（逐项核对源码 DAO 工厂）

`JsonFileDaoFactory` 覆盖的存储对象（文件模式可用）：用户、服务器、分组、系统配置、用户配置、OAuth 客户端、OAuth 令牌、Bearer Key、内置 Prompt、内置资源、OAuth 授权审批、通行密钥、能力快照、凭据绑定。

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/src/dao/DaoFactory.ts`：`JsonFileDaoFactory` 各 `getXxxDao()` 实现；文件模式密码哈希使用纯 JS 的 `bcryptjs`（不触发原生编译）。
[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/src/models/User.ts`：`import bcrypt from 'bcryptjs';`（文件模式路径）；DB 模式路径 `src/dao/UserDaoDbImpl.ts`：`import bcrypt from 'bcrypt';`（原生模块，见 2.3 节风险）。

文件模式缺失或降级的能力：

| 能力 | 文件模式状态 | 证据 |
| --- | --- | --- |
| 本地用户名/密码登录、JWT、Bearer Key、分组可见性/共享 | 可用 | `DaoFactory.ts`；`docs/zh/features/authentication.mdx` |
| 通行密钥（Passkey） | 可用，存 `<设置文件>.passkeys.json`，不写入 `mcp_settings.json` | `docs/zh/features/authentication.mdx`：「文件模式将通行密钥保存在 `<设置文件>.passkeys.json` 中（仅所有者可读写）」 |
| Better Auth SSO（GitHub / Google / 本地 OIDC） | **不可用**：会话存储依赖 PG，纯文件模式不支持 | `docs/zh/features/authentication.mdx`：「配置 `DB_URL`（Better Auth 当前依赖 PostgreSQL，会话不支持纯文件模式）」；`docs/zh/configuration/environment-variables.mdx`：「MCPHub 里的 Better Auth 目前依赖 PostgreSQL 会话存储，因此需要配置 `DB_URL`；纯文件模式不支持 Better Auth 登录。」 |
| 智能路由 / 向量检索（`$smart`） | **不可用**：需 PG+pgvector+嵌入服务 | 1.2 节 |
| 活动记录 / 审计日志（Activity） | 仅 DB 模式可用；`ActivityDao` 在接口中标注 optional | `DaoFactory.ts`：`getActivityDao?(): ActivityDao; // Optional - only available in database mode`；`isActivityLoggingEnabled()` |
| 多副本（Replica）模式 | 不可用；该模式强制要求 PG、共享持久密钥、`DB_SYNCHRONIZE=false` | `docs/zh/configuration/environment-variables.mdx`：「`MCPHUB_REPLICA_MODE` …要求 PostgreSQL、共享持久密钥和 `DB_SYNCHRONIZE=false`。」 |
| 转发认证（Forward Auth，信任上游网关 JWKS 签发的 JWT） | 可用，按请求读取配置，无需 DB | `docs/zh/features/authentication.mdx`「转发认证」；`src/services/forwardAuthService.ts` |
| 个人上游 OAuth 凭据绑定 | 可用，文件伴随 `.credentials.json` / `.credentials.key` | `docs/zh/configuration/database-configuration.mdx`「个人凭据绑定」 |

> 备注：文档「基于环境变量的认证」一节出现 `AUTH_USERNAME` / `AUTH_PASSWORD` 两个变量名，但在 `src/` 源码中未检索到对应读取处（仅文档片段出现）。**按「不得编造配置项」口径，不将其列入可用环境变量清单**；文档未说明其与现行 JWT/Bearer 体系的关系，判为遗留或未落地说明。

---

## 2. Docker 镜像与 ARM64

### 2.1 官方镜像与 tag（含不可达说明）

- 镜像仓库：Docker Hub `samanhappy/mcphub`；文档快速开始命令 `docker pull samanhappy/mcphub:latest`。
- **实际 tag 清单：本次未能读取。** Docker Hub API / registry v2 在本机与测试 VM 均超时；网页端为 JS 渲染，抓取只返回空壳。以下 tag 命名规则来自 CI workflow 的 metadata 配置与文档引用，**不是从 tag 页面逐条核对的结果**：

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/.github/workflows/build.yml`（原文节选，tags 生成规则）：

```yaml
tags: |
  type=raw,value=edge${{ matrix.variant == 'full' && '-full' || '' }},enable=...
  type=semver,pattern={{version}}${{ matrix.variant == 'full' && '-full' || '' }},enable=...
  type=raw,value=latest${{ matrix.variant == 'full' && '-full' || '' }},enable=...
```

- 即：按 CI 配置会产生语义化版本 tag（如 `1.2.5`）、`latest`、`edge`，以及 full 变体对应的 `-full` 后缀 tag。文档引用过 `latest-full`：

[证据] `docs/zh/configuration/docker-setup.mdx`：「如果需要为 Rust MCP server 使用 Cargo 和稳定版 Rust 工具链，请使用 `latest-full` 镜像。」

- 两个变体：`base`（默认，`INSTALL_EXT=false`）与 `full`（`INSTALL_EXT=true`，额外装 Rust/Cargo、Docker Engine；Playwright 的 Chrome/Firefox 仅在 amd64 安装）。

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/.github/workflows/build.yml`：

```yaml
matrix:
  variant: ${{ startsWith(github.ref, 'refs/tags/') && fromJSON('["base", "full"]') || fromJSON('["base"]') }}
...
build-args: |
  INSTALL_EXT=${{ matrix.variant == 'full' && 'true' || 'false' }}
```

### 2.2 多架构（arm64）证据链

**证据 1 — CI 构建声明双平台。** buildx 步骤明确指定 `platforms: linux/amd64,linux/arm64`。

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/.github/workflows/build.yml`（原文第 64-76 行）：

```yaml
- name: Build and Push Docker Image
  uses: docker/build-push-action@v5
  with:
    context: .
    push: ${{ github.event_name != 'pull_request' }}
    tags: ${{ steps.meta.outputs.tags }}
    cache-from: type=gha,scope=${{ matrix.variant }}
    cache-to: type=gha,mode=max,scope=${{ matrix.variant }}
    platforms: linux/amd64,linux/arm64
    build-args: |
      INSTALL_EXT=${{ matrix.variant == 'full' && 'true' || 'false' }}
```

**证据 2 — Dockerfile 基础镜像为官方多架构镜像，未硬编码 amd64。**

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/Dockerfile`（原文节选）：

```dockerfile
FROM python:3.13-slim-trixie AS base
COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /bin/
...
RUN apt-get update && apt-get install -y curl gnupg git build-essential procps \
  && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
  && apt-get install -y nodejs ...
```

- `python:3.13-slim-trixie` 为 Docker Hub 官方镜像，官方仓本身发布 amd64/arm64 等多架构清单（这是对基础镜像惯例的说明；mcphub 自身镜像清单未直接读取，见本节末限制）。
- 节点运行时通过 NodeSource apt 源安装；NodeSource 的 Debian 包同时提供 arm64 架构（常识性判断，**未在本次离线环境内验证安装过程**）。

**证据 3 — 非 amd64 架构下浏览器二进制被显式跳过，不下载 amd64 专用 Playwright 包。**

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/Dockerfile`（原文第 23-30 行）：

```dockerfile
ARG INSTALL_EXT=false
RUN if [ "$INSTALL_EXT" = "true" ]; then \
  ARCH=$(uname -m); \
  if [ "$ARCH" = "x86_64" ]; then \
  npx -y playwright install --with-deps chrome firefox; \
  else \
  echo "Skipping Chrome and Firefox installation on non-amd64 architecture: $ARCH"; \
  fi; \
```

**证据 4 — 仓库内置测试文档把 ARM64 列为受支持构建目标。**

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/.github/DOCKER_CLI_TEST.md`（「Test 6: Architecture Support」原文）：

```bash
# On AMD64/x86_64
docker build --build-arg INSTALL_EXT=true --platform linux/amd64 -t mcphub:extended-amd64 .
# On ARM64
docker build --build-arg INSTALL_EXT=true --platform linux/arm64 -t mcphub:extended-arm64 .
```

> 「Expected Result: Both builds should succeed. AMD64 includes Chrome + Firefox for Playwright, Docker Engine, and rustup-managed Rust/Cargo. ARM64 includes Docker Engine and rustup-managed Rust/Cargo only (browser installation is skipped).」

**证据 5 — lockfile 内含 linux-arm64 平台的预编译可选依赖包。** 以下平台包在 `pnpm-lock.yaml` 中可见并标注 `cpu: [arm64]`：`@esbuild/linux-arm64`、`@rollup/rollup-linux-arm64-gnu` / `-musl`、`@swc/core-linux-arm64-gnu` / `-musl`。

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/pnpm-lock.yaml`（节选行号）：

```yaml
'@esbuild/linux-arm64@0.27.2':
  cpu: [arm64]
'@rollup/rollup-linux-arm64-gnu@4.59.0':
  cpu: [arm64]
'@swc/core-linux-arm64-gnu@1.15.32':
  cpu: [arm64]
```

**未直接验证的部分（如实说明）：**
- 未能访问 Docker Hub registry v2 读取 `latest` / `1.2.5` 的 manifest list，**没有看到各架构的 digest、layer 与 `os/architecture` 字段**；因此「已推送镜像里确实包含 arm64 条目」这一点，是依据 CI 的 `platforms` 声明与上述仓库内证据推断，而非 manifest 实证。
- CI 的测试工作流（`ci.yml`）只在 `ubuntu-latest` 上跑 Node 22/24 单架构测试，**没有 arm64 runner 做运行期验证**；arm64 镜像由 buildx 跨架构（QEMU 或原生）构建。

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/.github/workflows/ci.yml`：`runs-on: ubuntu-latest`；`node-version: [22.x, 24.x]`。

### 2.3 若无官方 arm64，自行构建的可行性与硬编码风险点

**可自行构建。** Dockerfile 为单阶段标准 Node 镜像，文档给出从源码构建命令：

[证据] `docs/zh/configuration/docker-setup.mdx`：

```bash
git clone https://github.com/samanhappy/mcphub.git
cd mcphub
docker build -t mcphub:local .
```

**需要在 arm64 上重点核验的原生依赖（源码 / lockfile 可见，运行期行为未在 arm64 实测）：**

| 依赖 | 性质 | arm64 关注点 |
| --- | --- | --- |
| `esbuild` 0.27.2 / `@swc/core` 1.15.32 / `rollup` 4.59.0 | 预编译平台包，lockfile 含 linux-arm64 | 构建期工具链；arm64 预编译包在 lockfile 中可见（证据 5）。 |
| `better-sqlite3` 12.11.1 | 原生 Node 插件，经 `prebuild-install` 拉取/编译；TypeORM 的可选驱动 peer 依赖 | **`src/` 源码未直接 import better-sqlite3**；`src/db/connection.ts` 数据源类型硬编码 `type: 'postgres'`。文件模式与 PG 模式下预计都不会加载 sqlite 插件，但 `pnpm install` 阶段仍会解析该包，arm64 预编译产物需在构建时可用（离线自构建风险点）。 |
| `bcrypt` 6.0.0 | 原生哈希模块；仅 DB 模式 DAO 路径 `UserDaoDbImpl.ts` import | 文件模式走纯 JS `bcryptjs`，不触碰原生 `bcrypt`；**若我方用文件模式，该原生模块不在运行期路径上**。DB 模式 + arm64 时需确认 bcrypt 6 的 arm64 预编译或编译工具链（镜像内有 `build-essential`，见 Dockerfile 第 9 行）。 |
| `@huggingface/tokenizers` 0.2.0 | 含原生/Rust 绑定可能 | 未在本次深入核对其 arm64 产物；属离线自构建时需补测项。 |
| `quickjs-emscripten` / `@jitl/quickjs-ng-wasmfile-release-sync` | WASM/Emscripten 产物 | 架构中性，预计无 arm64 编译问题（推测，未实测）。 |
| Playwright Chrome/Firefox | 预编译浏览器二进制 | 仅 full 变体、仅 amd64 安装；base 变体与 arm64 均不安装（证据 3）。 |

Dockerfile 中**未发现硬编码 amd64 的二进制下载地址**；Rust 工具链、Docker Engine、浏览器均为 `INSTALL_EXT=true` 才安装的可选项。默认 base 变体的构建期网络动作：apt 源、NodeSource 源、`uv tool install mcp-server-fetch`、`pnpm fetch`/`pnpm install`（这些都发生在镜像构建期，不发生在离线运行期）。

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/Dockerfile`：

```dockerfile
RUN uv tool install mcp-server-fetch
...
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm config set store-dir /pnpm/store && pnpm fetch --frozen-lockfile
...
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile --offline \
  && pnpm build \
  && CI=true pnpm prune --prod \
  && rm -rf /root/.local/share/pnpm /root/.cache/pnpm /root/.npm /app/mcp_settings.json
```

> 注：`Dockerfile` 第 51-52 行 `pnpm fetch --frozen-lockfile` 在构建上下文内拉取 store；若在完全隔离网络自行构建，需预先准备 pnpm store 或离线镜像层。这是构建期条件，不是运行期条件。

### 2.4 镜像体积量级、是否自带前端静态资源

**前端静态资源已烘焙进镜像。** 构建脚本同时编译后端与前端；运行期从 `frontend/dist` 目录以静态文件服务。

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/package.json`：

```json
"scripts": {
  "build": "pnpm backend:build && pnpm frontend:build",
  "frontend:build": "cd frontend && vite build"
},
"files": ["dist", "bin", "mcp_settings.json", "servers.json", "frontend/dist", "README.md", "LICENSE"]
```

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/src/server.ts`（原文节选）：

```ts
this.frontendPath = this.findFrontendDistPath();
...
this.app.use(this.basePath, express.static(this.frontendPath));
...
const frontendDistPath = path.join(packageRoot, 'frontend', 'dist');
```

**体积：官方文档未公布镜像 MB 数（文档内未检索到镜像体积声明）。** 可观测到的参照量：npm 包 `@samanhappy/mcphub@1.2.5` 解包大小 16,392,088 字节（约 15.6 MiB，含 `dist` 与 `frontend/dist`）；Docker 运行镜像在此之上另含 Node 22 运行时、Python 3.13、uv/uvx、Git、`build-essential`、pnpm 等基础层。**镜像实际磁盘占用需在可联网环境 `docker images` 实测，本次不给出估计数值。**

[证据] npm registry `https://registry.npmjs.org/@samanhappy%2Fmcphub/1.2.5`：`dist.unpackedSize = 16392088`，`license = Apache-2.0`，`bin = {"mcphub":"bin/cli.js"}`。

> 对离线导入的影响：前端随镜像分发，无需额外前端资源包；离线导入难度主要在镜像层体积与 arm64 兼容性，不在前端拆包。

---

## 3. k3s / 离线部署可行性

### 3.1 官方部署物料清单

| 物料 | 是否存在 | 证据 |
| --- | --- | --- |
| Docker Compose（DB 模式参考） | 有，仓库根 `docker-compose.db.yml`（pgvector/pgvector:pg17 + mcphub） | `https://raw.githubusercontent.com/samanhappy/mcphub/main/docker-compose.db.yml` |
| Compose（多副本参考） | 有，`examples/replicas/compose.yml`（两副本 + PG + Nginx + setup job） | 仓库树 `examples/replicas/`；`docs/configuration/replicas.mdx` |
| Kubernetes 清单（多副本） | 有，`examples/kubernetes/replicas/`：`deployment.yaml`、`configmap.yaml`、`service.yaml`、`setup-job.yaml` | `https://raw.githubusercontent.com/samanhappy/mcphub/main/examples/kubernetes/replicas/deployment.yaml` 等 |
| Kubernetes 清单（单副本文件模式） | 文档内嵌示例（ConfigMap + Deployment + Service + Ingress），仓库 `examples/kubernetes/` 下未单列文件模式 YAML | `docs/zh/installation.mdx`「Kubernetes 部署」节 |
| Helm Chart | **未发现**：仓库树中无 `Chart.yaml` / `charts/` 目录；搜索全仓未命中 helm 物料 | 仓库树 `git/trees/main` 全量文件列表 |
| 离线 / 气隙部署文档 | **文档未覆盖**专门的 air-gap 指南；官方路径是 Docker 镜像 + 挂载配置 + 环境变量注入 | 文档站目录（Getting Started / Installation / Configuration / Docker / Replicas） |

多副本 K8s 示例要点（供对照，我方单 Pod 不需要）：

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/examples/kubernetes/replicas/configmap.yaml`：

```yaml
data:
  NODE_ENV: production
  PORT: '3000'
  USE_DB: 'true'
  DB_SYNCHRONIZE: 'false'
  MCPHUB_REPLICA_MODE: 'true'
  MCPHUB_SETTING_PATH: /etc/mcphub/mcp_settings.json
  INSTALL_BASE_URL: https://mcphub.example.com
  TRUST_PROXY: '1'
```

[证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/examples/kubernetes/replicas/deployment.yaml`：探针 `/livez`、`/readyz`；`envFrom` 引用 ConfigMap 与 Secret；设置文件以只读 ConfigMap 挂载 `/etc/mcphub`。

单副本文件模式文档示例（无 PG、无 Redis）：

[证据] `docs/zh/installation.mdx`「Kubernetes 部署」：

> 「以下示例是单副本文件模式部署。」Deployment 中 `image: samanhappy/mcphub:latest`，`volumeMounts: - name: config; mountPath: /app/mcp_settings.json; subPath: mcp_settings.json`，env 仅 `PORT=3000`。

### 3.2 配置能否全量通过文件 / 环境变量注入（不依赖 UI 首启）？

**可以，这是官方支持的部署路径。**
- 配置文件：`mcp_settings.json` 通过挂载注入（legacy 路径 `/app/mcp_settings.json`，默认数据目录 `/app/data/mcp_settings.json`，可用 `MCPHUB_SETTING_PATH` 覆盖）；K8s 示例用只读 ConfigMap 挂载。
- 环境变量：应用设置、鉴权密钥、DB 连接、智能路由、转发认证、Better Auth、限流等均可由 env 注入；进程环境变量优先于 `.env` 文件。
- 首启管理员：可用 `ADMIN_PASSWORD` 环境变量设置首个 admin 密码；未设置时非开发模式随机生成密码并打印到日志。
- 声明式同步（DB 模式可选）：`MCPHUB_SETTINGS_SYNC=upsert|prune` 可在每次启动从只读 ConfigMap 同步服务器与分组声明。

[证据] `https://docs.mcphub.app/zh/configuration/database-configuration`「声明式服务器与分组（GitOps）」：

> 「在数据库模式下设置 `MCPHUB_SETTINGS_SYNC=upsert`，每次启动都会从 `mcp_settings.json` 同步 `mcpServers` 和 `groups`。可用 `MCPHUB_SETTING_PATH` 指向只读 ConfigMap。修改文件后需重启；暂不支持文件监听或 SIGHUP。」

[证据] `https://docs.mcphub.app/zh/configuration/environment-variables`「环境变量加载」：

> 「MCPHub 启动时只读取工作目录下的 `.env` 一个文件……进程环境中已经存在的变量（shell、Docker 的 `-e` / `env_file`、Kubernetes 清单等）优先，`.env` 不会覆盖它们。」

[证据] 文档站首页 Quick Start：「Access the dashboard at `http://localhost:3000` with username `admin`. On first launch, a random password is generated and printed to the server logs. Set `ADMIN_PASSWORD` env var to use a custom password.」

### 3.3 配置文件路径与关键环境变量清单（仅列在文档 / 源码中实际见到的）

**配置文件路径**

| 项 | 值 / 默认 | 证据 |
| --- | --- | --- |
| 默认设置文件 | `/app/data/mcp_settings.json` | `entrypoint.sh` |
| legacy 挂载路径（优先于数据目录） | `/app/mcp_settings.json` | `entrypoint.sh` |
| 显式覆盖 | `MCPHUB_SETTING_PATH`（最高优先级） | `entrypoint.sh`；env 文档 |
| 凭据绑定加密密钥 | `MCPHUB_CREDENTIAL_ENCRYPTION_KEY`（32 字节 base64；DB 模式 / 副本模式必需；文件模式可落本地 `.credentials.key`） | `src/services/credentialBindingService.ts`；`src/utils/replicaMode.ts` |
| 个人凭据伴随文件 | `.credentials.json`、`.credentials.key`（与设置文件同目录） | `docs/zh/configuration/database-configuration.mdx` |
| 通行密钥文件 | `<设置文件>.passkeys.json` | `docs/zh/features/authentication.mdx` |
| 文件暂存根目录 | `MCPHUB_STAGING_ROOT`（默认工作目录 `data/uploads/staging`）；状态目录 `MCPHUB_STAGING_STATE_DIR`（默认 `data/staging-state`） | env 文档「文件暂存」 |

**核心应用 / 网络**

| 变量 | 默认 | 说明（原文口径） |
| --- | --- | --- |
| `PORT` | `3000` | HTTP 端口 |
| `MCPHUB_HOST` | 未设置（所有接口） | 监听地址；绑定失败不回退监听全网卡 |
| `NODE_ENV` | `development` | `development` / `production` / `test` |
| `BASE_PATH` | `''` | 反代理子路径 |
| `READONLY` | `false` | 只读模式 |
| `INSTALL_BASE_URL` | - | 公网安装地址，用于 OAuth 回调等；Docker/K8s 声明式部署推荐设置 |
| `TRUST_PROXY` | - | 信任反向代理头 |
| `DISABLE_WEB` | `false` | `true` 时不加载前端静态资源（无头/纯 API 场景） |
| `DEFAULT_REQUEST_TIMEOUT` | `60000` | 上游请求默认超时（ms） |
| `INIT_TIMEOUT` | `300000` | 初始超时 |
| `STARTUP_CONNECT_CONCURRENCY` | `0` | 启动时上游并发连接上限 |
| `REQUEST_TIMEOUT` | - | entrypoint 日志输出项 |

**鉴权 / 密钥**

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `ADMIN_PASSWORD` | 开发模式 `admin123`；其他启动随机生成 | 首启无用户时创建 admin 的密码 |
| `JWT_SECRET` | 未设置 | JWT 签名密钥。源码在未设置时随机生成 32 字节并打告警日志（临时密钥，生产需持久化设置）；文档表中标注为「必需」 |
| `FORWARD_AUTH_ENABLED` | `false` | 转发认证总开关 |
| `FORWARD_AUTH_MODE` | - | 目前仅 `jwks` |
| `FORWARD_AUTH_JWKS_URI` | - | IdP 的 JWKS 端点（必填，须 https，localhost 除外） |
| `FORWARD_AUTH_ISSUER` / `FORWARD_AUTH_AUDIENCE` | - | 期望 iss / 接受 aud |
| `FORWARD_AUTH_ALGORITHMS` | `RS256,ES256` | 非对称算法；不接受 HS* / none |
| `FORWARD_AUTH_TOKEN_HEADER` | 授权头 | 携带 JWT 的请求头 |
| `FORWARD_AUTH_USERNAME_CLAIM` / `FORWARD_AUTH_EMAIL_CLAIM` | `preferred_username` / `email` | 新建用户取值声明 |
| `FORWARD_AUTH_AUTO_CREATE` | `true` | 为新身份创建非管理员本地用户 |

**数据库（可选）**

| 变量 | 必需性 | 说明 |
| --- | --- | --- |
| `DB_URL` | DB 模式必需 | PostgreSQL 连接 URL；设置即自动启用 DB 模式；库需启用 pgvector |
| `USE_DB` | 否 | 显式 `true/false`，覆盖 `DB_URL` 自动检测 |
| `DB_SYNCHRONIZE` | - | 副本接入设 `false`；独立 `pnpm db:setup` 设 `true` |
| `DB_CONNECTION_TIMEOUT` | `60000` | 连接超时（ms） |
| `DB_CONNECTION_RETRY_DELAY` | `3000` | 重连延迟（ms） |

**智能路由 / 嵌入（可选，需 DB 模式）**

| 变量 | 默认 |
| --- | --- |
| `SMART_ROUTING_ENABLED`（旧别名 `ENABLE_SMART_ROUTING`） | `false` |
| `SMART_ROUTING_PATH` | `$smart` |
| `SMART_ROUTING_EMBEDDING_PROVIDER` | `openai`（`openai` / `azure_openai`） |
| `EMBEDDING_MODEL` | `text-embedding-3-small` |
| `EMBEDDING_DIMENSIONS` / `EMBEDDING_MAX_TOKENS` | 未设置 / 按模型 |
| `OPENAI_API_KEY` / `OPENAI_API_BASE_URL` | - |
| `AZURE_OPENAI_API_KEY` / `AZURE_OPENAI_ENDPOINT` / `AZURE_OPENAI_API_VERSION` / `AZURE_OPENAI_EMBEDDING_DEPLOYMENT` / `AZURE_OPENAI_EMBEDDING_MODEL` | - |
| `SMART_ROUTING_SIMILARITY_THRESHOLD` / `SMART_ROUTING_FULL_SCHEMA_TOP_N` / `SMART_ROUTING_TOOL_DEFINITION_FIELDS` / `SMART_ROUTING_PROGRESSIVE_DISCLOSURE` / `SMART_ROUTING_SERVER_DESCRIPTION_MODE` | 见 env 文档 |

**副本 / hosted 模式（我方不用）**

| 变量 | 说明 |
| --- | --- |
| `MCPHUB_REPLICA_MODE` | 显式启用多副本；要求 PG、共享持久密钥、`DB_SYNCHRONIZE=false` |
| `MCPHUB_NODE_ID` | 节点标识（默认主机名） |
| `HUB_MODE` | `hosted` 时进入托管数据平面模式 |
| `HUB_EVENT_REDIS_URL` / `HUB_EVENT_CHANNEL` | hosted 模式节点事件订阅 Redis（自托管不连） |
| `INTERNAL_API_SECRET` | 与 mcphub.app 控制面共享 HMAC |

**网络 / 包缓存**

| 变量 | 说明 |
| --- | --- |
| `NPM_REGISTRY` | npm registry，默认 `https://registry.npmjs.org/`（entrypoint 写入 npm 配置） |
| `HTTP_PROXY` / `HTTPS_PROXY` | 代理（entrypoint 注入 npm 与进程） |
| 限流系列 | `AUTH_RATE_LIMIT_MAX/WINDOW_MS`、`REGISTER_RATE_LIMIT_MAX/WINDOW_MS`、`API_RATE_LIMIT_MAX/WINDOW_MS`、`MCP_RATE_LIMIT_MAX/WINDOW_MS`、`TEMPLATE_RATE_LIMIT_MAX/WINDOW_MS`、`SPA_RATE_LIMIT_MAX/WINDOW_MS`、`HOSTED_EVENT_RATE_LIMIT_MAX/WINDOW_MS`、`PASSKEY_RATE_LIMIT_MAX/WINDOW_MS` |

> 以上变量名均来自 `.env.example`、`docs/zh/configuration/environment-variables.mdx` 或对应源码读取处；未在其中出现的名称不予列出。

### 3.4 启动时是否必须联网？

**文件模式单进程启动，不强制联网。** 逐项核对：

1. **数据库连接：** 文件模式不连 PG（1.1 节源码证据）。
2. **遥测 / 上报：** 在 `src/` 源码中未检索到 posthog / sentry / 埋点 SDK / 遥测上报客户端；未发现启动期向后端统计服务发包的代码（「文档未覆盖」级别的反向核对：源码 grep 无命中）。
3. **嵌入模型 / 外部 LLM：** 仅智能路由启用后才调用嵌入服务；默认关闭，启动不调用。
4. **Hosted 控制面：** 仅 `HUB_MODE=hosted` 时才连控制面与 Redis；默认自托管不启用。
5. **stdio 上游服务器包：** 这是**运行期最主要的出站依赖**。`npx -y <pkg>` / `uvx <pkg>` 形式的 stdio 服务器在首次使用时下载安装；npm 每次运行还会向 registry 校验元数据。离线环境内：要么在镜像内预装对应包与缓存（`/root/.npm`、`/root/.cache/uv`），要么把上游服务器改为本地已有命令/HTTP 连接。
   [证据] `docs/zh/configuration/docker-setup.mdx`「持久化 stdio 包缓存」：「`stdio` 服务器在首次使用时会下载并安装对应的包：`npx` 使用 npm 的缓存，`uvx` 以及其他基于 `uv` 的命令使用 uv 的缓存。」「npm 每次运行仍会向 registry 重新校验包的元数据，因此 registry（或你的代理）必须保持可达——缓存省下的是安装成本，不是这一次网络往返。」
6. **版本检查：** 包版本查询走子进程、带 TTL 负缓存，registry 失败不抛错、不阻断启动。
   [证据] `https://raw.githubusercontent.com/samanhappy/mcphub/main/src/utils/packageUpdate.ts`：「Query the newest version a registry offers for an npx/uvx package, with a TTL… Never throws: registry failures surface…」
7. **登录期出站：** Better Auth OIDC / Forward Auth JWKS 在登录或校验时访问 IdP 端点；这是认证流程期网络，不是启动期网络。我方文件模式若不接 SSO，则无此依赖。

**离线部署路径（可落地形态）：** 离线导入 arm64 镜像 → 单 Pod Deployment → ConfigMap 挂载 `mcp_settings.json`（声明 mcpServers/groups/users 初始态）→ Secret / env 注入 `JWT_SECRET`、`ADMIN_PASSWORD`、`MCPHUB_CREDENTIAL_ENCRYPTION_KEY`（如使用凭据绑定）→ 不设 `DB_URL`/`USE_DB`、不设 `SMART_ROUTING_ENABLED` → 上游 MCP 服务器使用镜像内预装或内网可达地址。

---

## 4. 版本与成熟度基线段

### 4.1 版本时间线与发版节奏

[证据] GitHub API `https://api.github.com/repos/samanhappy/mcphub`：

- 仓库创建：2025-03-31；主语言 TypeScript；许可证 Apache-2.0；Star 2592 / Fork 354；open issues 计数 13（API 字段）。
- 最近一次推送：2026-10-28（API `pushed_at`；注意发布节奏实际延续到 11 月下旬，见下）。

[证据] GitHub Releases API `https://api.github.com/repos/samanhappy/mcphub/releases`（近 10 条，UTC）：

| Tag | 发布时间 |
| --- | --- |
| v1.3.2 | 2026-11-27 09:38:47 |
| v1.3.1 | 2026-11-25 08:44:16 |
| v1.3.0 | 2026-11-21 12:47:33 |
| v1.2.6 | 2026-11-18 09:00:37 |
| **v1.2.5** | **2026-11-16 08:45:37** |
| v1.2.4 | 2026-11-14 04:33:44 |
| v1.2.3 | 2026-11-11 10:22:41 |
| v1.2.2 | 2026-11-07 09:21:28 |
| v1.2.1 | 2026-11-03 10:39:43 |
| v1.2.0 | 2026-11-01 13:30:06 |

[证据] npm registry `https://registry.npmjs.org/@samanhappy%2Fmcphub`：

- `1.2.5` 发布时间：2026-11-16 08:52:36 UTC；npm 最新 `1.3.2`：2026-11-27 09:48:34 UTC。
- 版本序列从 0.0.x 一路到 1.3.2，1.2.x 期间约每 2-4 天一个补丁版本，**发版节奏很快、迭代密集**。

**成熟度判断（推测，基于上述数据）：** 项目处于活跃快速迭代期，补丁/新功能并发；接口与配置在 1.1→1.3 间有过破坏性调整（如 Better Auth 回调路径变更，见认证文档警告）。生产选型建议锁定具体 tag 而非 `latest`，并在升级前读 release notes。

### 4.2 鉴权 / 作用域 / 多用户相关已知问题（open 与已关闭分别列）

**仍 open 的相关条目**（GitHub Issues API，2026-11-28 拉取；仅列与鉴权、作用域、多用户、会话相关者）：

| Issue | 状态 | 主题 |
| --- | --- | --- |
| #1532 | open / enhancement / area:auth / **deferred** | 「OIDC single sign-on without PostgreSQL (file mode)」：文件模式下实现 OIDC SSO（SQLite 会话或原生 PKCE 流程）。当前现状即 SSO 必须 PG。 |
| #1527 | open / feature | 「Suspend a user without deleting the account」：挂起用户而不删号。 |
| #1528 | open / feature | 「Store OAuth tokens and client secrets hashed, and revoke the grant on refresh-token reuse」：OAuth 令牌/客户端密钥哈希存储。 |
| #1529 | open / feature | 「Keep the dashboard session in an httpOnly cookie instead of localStorage」：会话改造为 httpOnly Cookie。 |
| #1530 | open / feature | 「Audit trail for configuration and access changes」：配置与访问变更审计 trail。 |
| #1531 | open / feature | 「Let regular users see their own activity」：普通用户查看自身活动记录。 |
| #1489 | open / feature | 「Add optional two-factor authentication (2FA) for dashboard login」：仪表盘登录 2FA。 |
| #1477 | open / feature | 「support enterprise-managed authorization with ID-JAG」：企业托管授权对接。 |
| #1535 | open / feature | 「Bare /mcp serves the union of the key's groups, next to the per-skill Global switch」：作用域路由粒度调整。 |

> 其余 open 条目多为 Skills/Prompts/Resources 市场、MCPB 打包、代码模式沙箱等功能请求；未在 open 列表中看到未修复的核心鉴权崩溃类 bug（以下两条为近期已关闭的安全修复）。

**近期已关闭、与鉴权 / 镜像安全直接相关的条目：**

| Issue | 状态 / 标签 | 要点 |
| --- | --- | --- |
| #1565 | closed / `bug,area:auth,priority:p0,owner:review` | 「Better-Auth Session Resolution Matches IdP-Declared Email/Username Against Local Accounts, Enabling Administrative Account Takeover」。CWE-287/863，**Critical，CVSS 3.1 9.8**；受影响版本 **≤ v1.3.1**（tag v1.3.1 与 main 提交 `da4185f6` 核实存在）；问题代码 `src/services/betterAuthSession.ts`；2026-11-26 当天关闭。**注意：我方调研基线 1.2.5（11-16）早于该修复，若选用 1.2.5 且启用 Better Auth SSO，需评估该漏洞；文件模式本地密码路径不经过 Better Auth 会话解析。** |
| #1558 | closed / `bug,priority:p1,area:deployment` | 「`samanhappy/mcphub:latest` ships 5 critical CVEs…」：Trivy 扫描 2026-11-25 镜像（dashboard v1.3.1）5 critical / 84 high / 83 medium / 7 low；涉及 handlebars、tar、proxy-addr、Go stdlib 等；2026-11-26 关闭。离线镜像导入前建议自行扫一遍基础层与 npm 依赖 CVE。 |
| #1526 | closed / feature | Bearer Key 过期时间与最近使用时间（已落地）。 |
| #1577 | closed / bug | macOS Chrome 下无法添加 Passkey（浏览器侧问题修复）。 |

[证据] Issues API：`https://api.github.com/repos/samanhappy/mcphub/issues/1565`、`/1558`、`/1532`（标题、标签、时间、正文摘录如上）。

### 4.3 许可证与商用限制

- 许可证：**Apache-2.0**。
  [证据] GitHub API repo 元数据：`license.spdx_id = "Apache-2.0"`；`https://raw.githubusercontent.com/samanhappy/mcphub/main/package.json`：`"license": "Apache-2.0"`；`https://raw.githubusercontent.com/samanhappy/mcphub/main/README.md`：「Licensed under the Apache 2.0 License」；`LICENSE` 文件头为 Apache License Version 2.0。
- **额外商用限制：在 README、LICENSE、package.json 与文档中均未发现附加条款**（无商用授权费、无专用企业 license 标识、无源码开放例外条款）。Apache-2.0 本身允许商用、修改、再分发，需保留版权与许可声明。
- 项目含 Sponsor/微信赞赏入口（README `assets/reward.png`），属捐赠性质，**不是商业授权条件**。

---

## 5. 结合我方生产基准的适配判断（供架构决策参考）

我方基准：鲲鹏 920 ARM64 + 麒麟 V10（4.19 内核）+ k3s v1.30（cgroup v1），物理隔离；离线导入 Harbor 再 load/tag/push；单人维护，组件越少越好；新组件唯一有状态件只允许 NATS；内网既有 PG 可复用但不为新组件新增一套部署。

1. **是否新增有状态组件：文件模式下不需要。** 基础网关、本地账号密码鉴权、分组路由、Bearer Key、转发认证、Passkey、凭据绑定均可落 `/app/data` 目录（PVC 持久化）。PG 只在下列任一诉求出现时才需要复用内网既有 PG：SSO 登录、多副本、智能路由、活动审计。
2. **我方不可用/需裁剪的能力：** Better Auth OIDC/GitHub/Google 登录（文件模式不支持，#1532 仍 deferred）；`$smart` 向量检索（需 PG+pgvector+嵌入服务，隔离环境无嵌入服务时无意义）；多副本；活动审计 trail。
3. **离线导入前置动作（待在可联网环境完成）：**
   - 取得 arm64 镜像并在可联网 ARM64 环境（或 arm64 VM）验证 `node dist/index.js` 正常启动、前端可访问；**当前未能从 Docker Hub manifest 实证 arm64 条目，这一步是上线前必过的验证关**。
   - 镜像内预装所用 stdio 上游 MCP 服务器及其 npm/uv 缓存；上游优先使用内网 HTTP 地址或镜像内本地命令。
   - 锁定具体版本 tag（不追 `latest`）；鉴于 #1565 为 11-26 修复的 P0 鉴权漏洞，**不建议停留在 1.2.5；应在 1.3.2（或其后稳定 tag）上重新评估依赖与 CVE**，并在导入前离线扫描镜像。
4. **K8s 物料：** 官方无 Helm；可按文档单副本文件模式示例（ConfigMap 挂 `mcp_settings.json` + Deployment + Service）改造为我方清单；`/livez`、`/readyz` 探针可直接复用。
5. **残留风险（文档未覆盖 / 需实测）：**
   - 已发布镜像的 arm64 manifest 未能直接读取；arm64 运行期兼容性（原生模块、Node 22 在麒麟 V10 上的行为）未在我方内核版本上验证。
   - `better-sqlite3`、`bcrypt`、`@huggingface/tokenizers` 等原生/绑定类依赖在 arm64 离线构建或安装时的产物完整性，需在构建环境补测；文件模式运行期主路径已规避 `bcrypt` 原生模块。
   - 上游 stdio 服务器自身的 arm64 可用性与离线安装方式，需逐台核对。

---

## 附录：主要证据 URL 清单

**官方文档站（中文）**
- 首页 / Quick Start：`https://docs.mcphub.app/index`
- 安装指南：`https://docs.mcphub.app/zh/installation`
- 数据库配置：`https://docs.mcphub.app/zh/configuration/database-configuration`
- 环境变量：`https://docs.mcphub.app/zh/configuration/environment-variables`
- Docker 部署：`https://docs.mcphub.app/zh/configuration/docker-setup`
- 身份认证：`https://docs.mcphub.app/zh/features/authentication`
- 智能路由：`https://docs.mcphub.app/zh/features/smart-routing`
- 文件暂存：`https://docs.mcphub.app/zh/features/file-staging`
- 多副本：`https://docs.mcphub.app/zh/configuration/replicas`

**GitHub 源码（main 分支 raw）**
- Dockerfile：`https://raw.githubusercontent.com/samanhappy/mcphub/main/Dockerfile`
- 数据库 compose：`https://raw.githubusercontent.com/samanhappy/mcphub/main/docker-compose.db.yml`
- 环境变量样例：`https://raw.githubusercontent.com/samanhappy/mcphub/main/.env.example`
- 入口脚本：`https://raw.githubusercontent.com/samanhappy/mcphub/main/entrypoint.sh`
- package.json：`https://raw.githubusercontent.com/samanhappy/mcphub/main/package.json`
- CI 构建 workflow：`https://raw.githubusercontent.com/samanhappy/mcphub/main/.github/workflows/build.yml`
- CI 测试 workflow：`https://raw.githubusercontent.com/samanhappy/mcphub/main/.github/workflows/ci.yml`
- Docker 测试规程：`https://raw.githubusercontent.com/samanhappy/mcphub/main/.github/DOCKER_CLI_TEST.md`
- DAO 工厂（文件/DB 双模式）：`https://raw.githubusercontent.com/samanhappy/mcphub/main/src/dao/DaoFactory.ts`
- DB 连接（postgres 驱动 / 扩展）：`https://raw.githubusercontent.com/samanhappy/mcphub/main/src/db/connection.ts`
- 启动入口（DB 模式判定）：`https://raw.githubusercontent.com/samanhappy/mcphub/main/src/index.ts`
- Redis 订阅（hosted 门禁）：`https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/hostedEventSubscriber.ts`
- hosted 模式判定：`https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/hostedMode.ts`
- JWT 密钥（未设置时随机生成）：`https://raw.githubusercontent.com/samanhappy/mcphub/main/src/config/jwt.ts`
- 凭据加密密钥：`https://raw.githubusercontent.com/samanhappy/mcphub/main/src/services/credentialBindingService.ts`
- 版本检查（非阻断）：`https://raw.githubusercontent.com/samanhappy/mcphub/main/src/utils/packageUpdate.ts`
- 前端静态资源服务：`https://raw.githubusercontent.com/samanhappy/mcphub/main/src/server.ts`
- K8s 多副本 Deployment：`https://raw.githubusercontent.com/samanhappy/mcphub/main/examples/kubernetes/replicas/deployment.yaml`
- K8s 多副本 ConfigMap：`https://raw.githubusercontent.com/samanhappy/mcphub/main/examples/kubernetes/replicas/configmap.yaml`
- K8s 启动 Job：`https://raw.githubusercontent.com/samanhappy/mcphub/main/examples/kubernetes/replicas/setup-job.yaml`
- pnpm-lock.yaml（arm64 平台包）：`https://raw.githubusercontent.com/samanhappy/mcphub/main/pnpm-lock.yaml`

**registry / API**
- 仓库元数据：`https://api.github.com/repos/samanhappy/mcphub`
- Releases：`https://api.github.com/repos/samanhappy/mcphub/releases`
- npm 元数据：`https://registry.npmjs.org/@samanhappy%2Fmcphub`；1.2.5 具体版本：`https://registry.npmjs.org/@samanhappy%2Fmcphub/1.2.5`
- Issue #1565（P0 鉴权）：`https://github.com/samanhappy/mcphub/issues/1565`
- Issue #1558（镜像 CVE）：`https://github.com/samanhappy/mcphub/issues/1558`
- Issue #1532（文件模式 OIDC，deferred）：`https://github.com/samanhappy/mcphub/issues/1532`
