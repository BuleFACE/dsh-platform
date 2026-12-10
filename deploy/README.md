# DSH 平台部署清单（k8s/k3s）

本目录是平台栈的声明式部署骨架。代码与镜像内不写死环境地址；环境差异全部走
ConfigMap 覆盖、Secret 注入与部署 overlay（base + local/test/prod），清单本身零改动。

## 1. 目录与清单作用

| 路径 | 资源 | 作用 |
|---|---|---|
| `deps/00-namespace.yaml` | Namespace `dsh-deps` | 依赖栈命名空间（外置依赖时不创建） |
| `deps/mongodb.yaml` | Secret / StatefulSet / Service | Mongo（会话/用户库 + 平台库），27017 |
| `deps/minio.yaml` | Secret / PVC / Deployment / Service / Init Job | 对象存储，9000（S3）/ 9001（控制台） |
| `deps/postgres.yaml` | Secret / ConfigMap / StatefulSet / Service | 四库库 + 审计库，5432 |
| `platform-core/00-namespace.yaml` | Namespace `dsh-platform` | 平台/门户命名空间 |
| `platform-core/01-config.yaml` | ConfigMap `platform-core-config` | 非敏感 `DSH__*` 覆盖项 |
| `platform-core/02-secret.yaml` | Secret `platform-core-secret` | 守卫凭据模板（占位，内网注入） |
| `platform-core/03-data-pvc.yaml` | PVC `platform-data` | 归档本地盘 / 运行态状态卷 |
| `platform-core/04-platform-core.yaml` | SA / Deployment / Service | 平台常驻服务，3100，探针 `/healthz` |
| `platform-core/cronjob-audit-prune.yaml` | CronJob `audit-prune` | 周期调 CLI `dist/audit/prune.js` 清理超期审计行；与进程内定时二选一 |
| `portal/01-config.yaml` | ConfigMap `portal-config` | `librechat.yaml`（custom endpoint 指向 platform-core）+ 非敏感环境项 |
| `portal/02-secret.yaml` | Secret `portal-secret` | JWT/CREDS/Mongo URI/门面密钥模板 |
| `portal/03-portal.yaml` | Deployment / Service | LibreChat 二开门户，3080，探针 `/health` |
| `engine/` | Dockerfile / patch.yml / `01-secret.yaml` | 引擎镜像构建、内网模型端点覆盖（CR-037）与引擎 Pod 凭据 Secret 模板 |
| `overlays/prod/` | prod overlay 骨架 | 生产取值表、变量示例与渲染说明；只改配置不改代码（CR-036） |

## 2. 部署顺序

严格按依赖顺序 apply（先底座后上游，门户最后接门面）：

1. **deps**：`kubectl apply -f deploy/deps/`（外置依赖时跳过，改填连接变量）。
2. **platform-core**：`kubectl apply -f deploy/platform-core/`。
3. **engine**：按 `deploy/engine/Dockerfile` 构建/载入镜像；内网模型端点经 patch 覆盖。
4. **portal**：`kubectl apply -f deploy/portal/`。

> 顺序依据：platform-core 依赖 PG/Mongo/MinIO；
> 门户 custom endpoint 反向调用 platform-core `/v1`。颠倒顺序会以探活失败或 503 体现。

## 3. 必填变量表

### 3.1 镜像与注册表（overlay 替换占位，禁止 `latest`）

| 占位 | 含义 | 注入方式 |
|---|---|---|
| `__REGISTRY__` | 内网镜像仓库地址（生产 Harbor 仅出现在内网变量说明/overlay，不写入清单） | envsubst / helm / kustomize |
| `__NAMESPACE__` | 仓库命名空间 | 同上 |
| `__IMAGE_TAG__` | 固定版本 tag（语义化或构建哈希） | 同上 |

### 3.2 platform-core Secret（`platform-core-secret`，非 local 守卫 fail-fast）

| Secret 键 | 对应环境变量 | 用途 | 缺失行为 |
|---|---|---|---|
| `facade-api-key` | `DSH__FACADE__APIKEY` | 门户 Bearer 门面密钥 | 拒绝启动 |
| `mcp-fragment-hmac-secret` | `DSH__MCP__FRAGMENT__HMACSECRET` | MCP 片段验签 | 拒绝启动 |
| `archive-internal-token` | `DSH__ARCHIVE__INTERNALTOKEN` | 存档内部端点令牌 | 拒绝启动 |
| `audit-ingest-token` | `DSH__AUDIT__INGESTTOKEN` | 审计写入令牌 | 拒绝启动 |
| `audit-admin-token` | `DSH__AUDIT__ADMINTOKEN` | 审计管理令牌 | 拒绝启动 |
| `engine-scheduler-token` | `DSH__ENGINE__SCHEDULERTOKEN` | 平台→调度器令牌 | 拒绝启动 |
| `fourlib-pg-url` | `DSH__FOURLIB__PG__URL` | 四库 PG 连接串 | 拒绝启动 |
| `audit-pg-url` | `DSH__AUDIT__PG__URL` | 审计 PG 连接串 | 拒绝启动 |
| `archive-minio-access-key` | `DSH__ARCHIVE__STORE__ACCESSKEY` | MinIO AK（minio 后端必填） | 条件凭据，可选 |
| `archive-minio-secret-key` | `DSH__ARCHIVE__STORE__SECRETKEY` | MinIO SK（minio 后端必填） | 条件凭据，可选 |
| `gateway-mnemon-token` 等 | `DSH__GATEWAY__*__TOKEN` | 远端记忆/四库 Bearer | 未接入时可选 |

### 3.3 portal Secret（`portal-secret`）

| Secret 键 | 对应环境变量 | 用途 | 规格 |
|---|---|---|---|
| `creds-key` | `CREDS_KEY` | 已存凭据加密密钥 | 64 hex |
| `creds-iv` | `CREDS_IV` | 加密 IV | 32 hex |
| `jwt-secret` | `JWT_SECRET` | 访问会话签发密钥 | 96 hex |
| `jwt-refresh-secret` | `JWT_REFRESH_SECRET` | 刷新会话签发密钥 | 96 hex |
| `mongo-uri` | `MONGO_URI` | Mongo 连接串 | 含账号密码 |
| `dsh-facade-apikey` | `DSH_FACADE_APIKEY` | 与 platform-core `facade-api-key` 同值 | — |
| `dsh-platform-admin-token` | `DSH_PLATFORM_ADMIN_TOKEN` | 与 platform-core `audit-admin-token` 同值 | — |

### 3.4 依赖栈连接变量（外置依赖口径）

| 依赖 | 变量 | 说明 |
|---|---|---|
| MongoDB | `portal-secret.mongo-uri` | `mongodb://<user>:<password>@<host>:27017/LibreChat` |
| MinIO | `platform-core-secret.archive-minio-*` + ConfigMap endpoint/bucket | S3 兼容地址与桶名 |
| PostgreSQL 四库 | `platform-core-secret.fourlib-pg-url` | `postgres://.../dsh_fourlib` |
| PostgreSQL 审计 | `platform-core-secret.audit-pg-url` | `postgres://.../dsh_audit` |

### 3.5 引擎 Pod Secret（`dsh-engine-secret`，namespace `dsh-engine`）

| Secret 键 | 容器环境变量 | 用途 | 可选性 |
|---|---|---|---|
| `doubaoApiKey` | `DOUBAO_API_KEY` | 模型提供方凭据；patch.yml 仅以 `apiKeyEnv` 引用，key 不入镜像 | optional: true |
| `internalToken` | `DSH_INTERNAL_TOKEN` | 桥内部端点 X-Internal-Token；与 platform-core `archive-internal-token` 同值对齐 | optional: true |
| `mcpHmacSecret` | `DSH_MCP_HMAC_SECRET` | 桥侧 MCP 片段验签；与 platform-core `mcp-fragment-hmac-secret` 同值对齐 | optional: true |

## 4. 探针说明

| 工作负载 | 端口 | readinessProbe | livenessProbe | 说明 |
|---|---|---|---|---|
| platform-core | 3100 | `GET /healthz` | `GET /healthz` | 等价健康端点；`/v1/models` 为门面模型清单端点 |
| portal | 3080 | `GET /health` | `GET /health` | LibreChat 原生 `/health`，返回 200 OK |
| mongodb | 27017 | TCP 探活 27017 | TCP 探活 27017 | 镜像内是否带 mongosh 视镜像而定，模板用 TCP 保持中立 |
| minio | 9000 | `GET /minio/health/ready` | `GET /minio/health/live` | 控制台 9001 仅管理面 |
| postgres | 5432 | TCP 探活 5432 | TCP 探活 5432 | — |

探针失败阈值/周期在各清单内按基线设置；生产容量调整时优先改 overlay 配置，不直接 edit 集群资源。

## 5. 回滚方式

1. **工作负载回滚**：`kubectl rollout undo deployment/<name> -n <namespace>`；
   平台 `platform-core`、门户 `portal`、依赖组件均可按 Deployment/StatefulSet 历史版本回退。
2. **配置回滚**：ConfigMap/Secret 变更先在上一版本基线副本留存；`kubectl apply` 旧版
   ConfigMap 后 `rollout restart` 对应 Deployment。
3. **数据回滚**：PVC 内归档/库数据不在清单回滚范围；依赖定时备份（内网 DBA 方案）恢复，
   清单不提供快照声明。
4. **整体撤回**：按部署逆序 `kubectl delete -f`（portal → engine → platform-core → deps）；
   外置依赖不删除其共享实例与数据。
5. 回滚后核对：各探针恢复 200/就绪，平台一轮会话端到端通过，审计尾字段可查。

## 6. 凭据与地址纪律（强制）

- **清单内不写凭据**：所有 token / 密码 / 连接串 / AK/SK 均为 `CHANGE_ME_*` 占位；
  真实值只经 `kubectl create secret`、内网密钥管理或 overlay 注入，禁止提交入库。
- **清单内不写环境地址**：测试 VM 网段与生产内网网段均不出现在本目录清单；
  地址以 Service DNS 或占位表达，真实端点由部署层替换。
- **镜像禁止 `latest`**：占位 tag 上线前替换为固定版本；可复现构建、可追溯回滚。
- **Secret 轮换**：轮换 JWT/CREDS 时评估历史会话与已存凭据的兼容窗口；轮换后按第 5 节重启负载。
- CR-035（Secret 覆盖面）、CR-036（地址/镜像参数化 + prod overlay）已在本批闭环；
  残余接线项与内网复验项见 `overlays/prod/README.md` 第 5 节及交付回执。
