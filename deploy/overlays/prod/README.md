# prod overlay 骨架（CR-036）

本目录是生产环境覆盖层的**骨架与口径说明**。环境差异全部走配置注入：base 清单只含占位
与非敏感默认，prod overlay 只覆盖配置、注入变量与 Secret，**不改代码、不改 base 清单结构**。

## 1. 与 base 的关系

```
deploy/  (base：非敏感默认 + 占位，环境中立)
  ├── deps/            Mongo / MinIO / PG 可选模板
  ├── platform-core/   平台常驻服务清单 + Secret 模板
  ├── portal/         LibreChat 二开门户清单 + Secret 模板
  ├── scheduler/      调度器 + 暖池快照清单 + Secret 模板
  ├── engine/         引擎镜像构建上下文（Dockerfile / patch / 引擎 Pod Secret 模板）
  └── overlays/
      └── prod/       本目录：生产覆盖层（变量取值表 + 渲染骨架）
```

- **base 不写任何环境地址**：测试 VM 网段、生产内网网段均不出现在 base 清单；
  地址以 Service DNS 或 `${HARBOR}` / `__EXTERNAL_HOST__` 等占位表达。
- **overlay 只做三件事**：① 替换镜像/地址占位；② 覆盖环境相关 ConfigMap 项；
  ③ 下发 Secret（真实值不入库）。代码与镜像内不出现环境差异。
- 本地开发（local）、测试环境（test）、生产（prod）共用同一套 base 与同一套代码。

## 2. 变量取值表（现场取值，部署层注入）

> 下表右侧为**生产口径记录值**，仅出现在本 overlay 文档；base 清单与镜像内不固化。
> 实际注入时复制 `values.env.example` 为 `values.env`（不入库、不进交付包明文），
> 经 envsubst / helm / kustomize 渲染后再 `kubectl apply`。

| 占位变量 | 含义 | 生产取值（记录口径） | 注入位置 |
|---|---|---|---|
| `${HARBOR}` | 内网镜像仓库 `host:port` | `192.168.11.50:30090` | scheduler/engine/portal 等镜像字段 |
| `${HARBOR_NAMESPACE}` | 仓库项目/命名空间 | `weknora` | 镜像路径段 |
| `${IMAGE_TAG}` | 固定版本 tag（语义化版本或构建哈希） | 现场按构建记录填写；**禁止 `latest`** | 镜像 tag 段 |
| `__EXTERNAL_HOST__` | 调度器 allocate 返回 engineUrl 的对外可达主机/IP | 现场节点/Ingress 地址 | `scheduler-config` `DSH__K8S__EXTERNAL_HOST` |
| `__ARCHIVE_PLATFORM_URL__` | 桥出站归档访问 platform-core 内部端点的基址 | 集群内 Service DNS，如 `http://platform-core.dsh-platform:3100` | `scheduler-config` `DSH__K8S__ARCHIVE_PLATFORM_URL`（契约别名 `DSH__SCHEDULER__K8S__ARCHIVEPLATFORMURL`） |
| `__PORTAL_INGRESS_HOST__` | 门户对外入口主机 | 现场 Ingress/NodePort 主机 | `portal-config` `DOMAIN_CLIENT` / `DOMAIN_SERVER` |
| `__REGISTRY__` / `__NAMESPACE__` / `__IMAGE_TAG__` | platform-core / portal / deps 镜像占位（base 既有口径） | 同上 Harbor / `weknora` / 固定 tag | 对应 Deployment 镜像字段 |

## 3. 渲染与部署顺序

1. **Secret 先行**：按 base 各 Secret 模板（`platform-core/02-secret.yaml`、
   `portal/02-secret.yaml`、`scheduler/03-secret.yaml`、`engine/01-secret.yaml`、
   `deps/*-secret.yaml`）由内网凭据服务或 `kubectl create secret generic` 注入真实值；
   清单模板内的 `CHANGE_ME_*` 不落明文。
2. **变量渲染**：用本目录 `values.env.example` 生成现场 `values.env`，经 envsubst
   （或 helm/kustomize）把占位替换为第 2 节取值，渲染出最终清单。
3. **按序 apply**：deps（外置依赖时跳过）→ platform-core → engine 镜像载入 →
   scheduler/暖池 → portal；顺序依据见 `../../README.md` 第 2 节。
4. **上线后核对**：各探针 200/就绪；一轮会话端到端通过；审计尾字段可查。

## 4. 纪律（强制）

- 本 overlay 及任何清单内**不写真实凭据**：token / 密码 / 连接串 / AK/SK 只经 Secret 注入。
- **镜像禁止 `latest`**：必须固定可追溯 tag；回滚按 tag/历史版本。
- 生产 Harbor 地址、仓库命名空间只在本取值表记录；base 清单保持环境中立。
- 依赖外置（内网共享 Mongo/PG/对象存储）时，不 apply `deps/` 工作负载，仅在对应
  Secret 中填连接变量，口径见 `../../deps/README.md` 第 2 节。

## 5. 待内网固化项（本轮不做代码改造）

- 生产 Harbor 实际可达性、镜像拉取凭据（如 Harbor 需 pull secret）在集群内复验。
- 桥令牌 / MCP 验签密钥 / 归档基址的暖池 env 接线：代码侧清单生成器已补 env 引用
  （`DSH_INTERNAL_TOKEN`、`DSH_MCP_HMAC_SECRET` 走 Secret，`DSH_ARCHIVE_PLATFORM_URL`
  走 ConfigMap）；内网待办为两处 Secret 同值对齐（见 `../../README.md` §3.5/§3.6 跨命名空间
  对齐方案）与归档钩子连通性复验。
- 多副本选主 / 状态外置（PG）属 backlog，不在本 overlay 范围；上线拓扑口径见
  `../../README.md`「调度器上线拓扑与多副本 backlog（CR-008）」。
