# 依赖栈清单（deps）

本目录提供 MongoDB / MinIO / PostgreSQL 的**可选**集群内模板。平台也支持外置依赖：
内网已有共享 Mongo / 对象存储 / PG 实例时，**不要 apply 本目录任何清单**，按下方
「外置依赖声明」在 platform-core / portal 的 Secret 中注入连接变量即可。

## 一、清单与作用

| 文件 | 组件 | 端口 | 持久化 | 说明 |
|---|---|---|---|---|
| `mongodb.yaml` | MongoDB 7+ | 27017 | 10Gi PVC | LibreChat 会话/用户库 + 平台库；含 root 账号 Secret 模板 |
| `minio.yaml` | MinIO | 9000（S3）/ 9001（控制台） | 10Gi PVC | 平台归档段；`minio-bucket-init` Job 首次创建 `dsh-archive` 桶 |
| `postgres.yaml` | PostgreSQL 16+ | 5432 | 20Gi PVC | 四库库 `dsh_fourlib` + 审计库 `dsh_audit`；initdb 脚本建库 |

## 二、外置依赖声明（推荐生产口径）

下列依赖若由内网既有栈提供，部署时**不创建**本目录工作负载，仅在对应 Secret 中填连接信息：

| 依赖 | 提供方 | 必填连接变量（注入位置） | 说明 |
|---|---|---|---|
| MongoDB | 内网共享 Mongo | `portal-secret.mongo-uri`（`MONGO_URI`）；`platform-core-secret` 无独立 Mongo 凭据项时复用同一 URI | 连接串格式 `mongodb://<user>:<password>@<host>:27017/LibreChat` |
| MinIO / S3 | 内网共享对象存储 | `platform-core-secret.archive-minio-access-key / archive-minio-secret-key`；`platform-core-config` 的 `DSH__ARCHIVE__STORE__ENDPOINT / BUCKET` | 仅 `archive.store.type=minio` 时必填；local 磁盘归档不需要 |
| PostgreSQL（四库） | 内网共享 PG | `platform-core-secret.fourlib-pg-url`（`DSH__FOURLIB__PG__URL`） | 连接串 `postgres://<user>:<password>@<host>:5432/dsh_fourlib` |
| PostgreSQL（审计） | 内网共享 PG | `platform-core-secret.audit-pg-url`（`DSH__AUDIT__PG__URL`） | 连接串 `postgres://<user>:<password>@<host>:5432/dsh_audit`；可与四库同实例不同库 |

> 外置口径下，本目录的 StatefulSet / Deployment / PVC / Secret 模板均不生效；
> 连接变量中出现的内网地址由部署 overlay 或 Secret 注入，仓库清单不写死任何网段。

## 三、集群内模板使用条件

1. 仅当干净集群需要自包含拉起、且内网无共享依赖时，才按 `mongodb → minio → postgres` 顺序 apply。
2. 镜像全部为占位（`__REGISTRY__/__NAMESPACE__/<image>:__IMAGE_TAG__`），上线前由 overlay 替换为内网 Harbor 地址与固定 tag；禁止使用 `latest`。
3. MinIO 桶初始化：`minio-bucket-init` Job 幂等，已存在桶不报错；如需门户附件桶，按 `dsh-archive` 同款命令在 mc 中补建。
4. PG 建库：initdb 脚本只在空数据目录首次初始化时执行；已有实例补库需手工 `CREATE DATABASE`。
5. 备份与高可用：本目录模板为单副本基线；生产备份、主从、容灾由内网 DBA 方案承担，不在清单内固化。

## 四、与平台清单的衔接

- platform-core 经 `DSH__FOURLIB__PG__URL` / `DSH__AUDIT__PG__URL` / `DSH__ARCHIVE__STORE__*` 访问 PG 与 MinIO。
- portal 经 `MONGO_URI` 访问 Mongo；模型清单由 platform-core `/v1/models` 提供。
- 部署顺序与回滚方式见上级 [`../README.md`](../README.md)。
