# Q-03 Gitea `DB_TYPE` 取值核定（28.4.0）

- 日期：2026-11-27
- 实测环境：测试 VM `192.168.66.10`（Debian 13 / x86_64 / docker 26.1.5），镜像 `gitea/gitea:28.4.0`（本地 amd64 blob `c64bcdead6a0`，186,966,666 B）
- 范围：核定 `[database] DB_TYPE`（env `GITEA__database__DB_TYPE`）在 28.4.0 接受哪些取值、大小写是否敏感、有无别名、无效值报错原文。**未触碰内网 / 生产 / 192.168.11.x。**
- 架构替换说明：测试集群导入的是 amd64 blob（arm64 在 x86 上跑不起来）。DB_TYPE 解析是纯 Go 字符串相等比较，源码无架构分支，结论与 CPU 架构无关，可沿用至麒麟 ARM64。
- 证据：原始容器日志 `_evidence/q03/<case>.log`；tag 源码留档 `_evidence/q03/src/`。

---

## 一、结论（取值 → 判定 → 实测证据）

| `DB_TYPE` 取值 | 判定 | 实测关键日志（照抄） | 退出码 | 源码出处 |
|---|---|---|---|---|
| `sqlite3` | **接受** | `PING DATABASE sqlite3`，内嵌库迁移完成 | **0** | `models/db/conn.go:106-117`；`modules/setting/database.go:96` |
| `mysql` | **接受** | `PING DATABASE mysql` → `Failed to initialize ORM engine: dial tcp 127.0.0.1:3306: connect: connection refused` | 1（连库被拒，**非**类型拒绝） | `models/db/conn.go:82-90` |
| `postgres` | **接受** | `PING DATABASE postgres` → `Failed to initialize ORM engine: dial tcp 127.0.0.1:5432: connect: connection refused` | 1（同上） | `models/db/conn.go:92-96` |
| `mssql` | **接受** | `PING DATABASE mssql` → `unable to open tcp connection with host '127.0.0.1:1433': dial tcp 127.0.0.1:1433: connect: connection refused` | 1（同上） | `models/db/conn.go:98-104` |
| `sqlite` | 拒绝 | `unknown database type: sqlite` | 1 | `models/db/conn.go:119` |
| `postgresql` | 拒绝 | `unknown database type: postgresql` | 1 | `models/db/conn.go:119` |
| `mariadb` | 拒绝 | `unknown database type: mariadb` | 1 | `models/db/conn.go:119` |
| `tidb` | 拒绝 | `unknown database type: tidb` | 1 | `models/db/conn.go:119` |
| `cockroach` | 拒绝 | `unknown database type: cockroach` | 1 | `models/db/conn.go:119` |
| `POSTGRES` | 拒绝（大小写） | `unknown database type: POSTGRES` | 1 | `database.go:110-111` 精确比较 |
| `Sqlite3` | 拒绝（大小写） | `unknown database type: Sqlite3` | 1 | `database.go:98-99` 精确比较 |
| `bogusdb` | 拒绝（对照） | `unknown database type: bogusdb` | 1 | `models/db/conn.go:119` |

**接受值完整清单（仅 4 个，全小写）：`mysql`、`postgres`、`mssql`、`sqlite3`。**

旁证（首轮缺库名/路径的跑法，均已进入对应方言分支，证明类型被接受）：

- `postgres` 不带 `NAME`：`failed to init database engine: dbname is empty`（postgres 分支参数校验，不是类型拒绝）
- `mssql` 不带 `NAME`：`failed to init database engine: no db name provided`（mssql 分支参数校验）
- `sqlite3` 路径不可写：`failed to init database engine: failed to create directories: mkdir /app/gitea/data: permission denied`（sqlite3 分支目录创建）

## 二、大小写与别名结论

- **大小写敏感，不做归一化。** 源码读取配置后原样强转：`database.go:56` `Database.Type = DatabaseType(sec.Key("DB_TYPE").String())`，无 `ToLower` / `TrimSpace`；类型判定是精确字符串相等：
  - `database.go:98-99` `IsSQLite3(): t == DatabaseTypeSQLite3`（`"sqlite3"`）
  - `database.go:102-103` `IsMySQL(): t == "mysql"`
  - `database.go:106-107` `IsMSSQL(): t == "mssql"`
  - `database.go:110-111` `IsPostgreSQL(): t == "postgres"`
- **无别名映射。** `postgresql` 不映射到 `postgres`；`sqlite` 不映射到 `sqlite3`；`mariadb` 不走 `mysql` 分支；`tidb`、`cockroach` 同样拒绝（实测见上表）。源码中不存在别名表，方言分支仅上述四个 `Is*` 方法（`conn.go:81-118`）。
- `tidb` 说明：老版本 Gitea 曾作为编译标签可选驱动；本官方 28.4.0 二进制未编入，实测拒绝。

## 三、无效值报错原文

类型不被接受时，启动即 Fatal，完整报错（`bogusdb` 实测原样）：

```text
Command error: unable to initialize the database using the configuration in "/data/gitea/conf/app.ini". Error: failed to init database engine: unknown database type: bogusdb
```

- 包装层：`models/db/engine_init.go:52` `return fmt.Errorf("failed to init database engine: %w", err)`
- 拒绝串：`models/db/conn.go:119` `return "", "", fmt.Errorf("unknown database type: %s", opts.Type)`

**排障区分**：日志已出现 `PING DATABASE <type>` 或进入方言分支的参数报错（`dbname is empty` / `no db name provided`）= 类型写对了，问题在连库参数或库不可达；出现 `unknown database type:` = 类型拼写/大小写/别名写错。

## 四、版本确证与出处

### 版本确证：tag `28.4.0` 名副其实

```text
$ docker run --rm gitea/gitea:28.4.0 gitea --version
gitea version 28.4.0 built with go1.27.4 : bindata, timetzdata,
```

- 既往记录 `/api/v1/version` 返回 `{"version":"28.4.0"}`（见 `Gitea镜像与LFS-验证记录-20261127.md` §4.4）。
- 上游发布清单：`https://github.com/go-gitea/gitea/releases/tag/v28.4.0`（源码包 `gitea-src-28.4.0.tar.gz`，FreshPorts `www/gitea` 28.4.0_1 佐证）。
- 镜像 tag 与二进制版本一致，**不存在 tag 与真实版本不符**。

### 官方文档（可点开）

- Configuration Cheat Sheet — Database (`database`)：https://docs.gitea.com/administration/config-cheat-sheet#database-database
  - 原文：`` `DB_TYPE`: **mysql** : The database type in use [mysql, postgres, mssql, sqlite3]. ``
  - 文档为 main 分支口径；枚举集合已与 v28.4.0 tag 源码逐条比对一致。

### 源码（tag `v28.4.0`，文件:行）

| 作用 | 链接 |
|---|---|
| 在线支持类型表（不含 sqlite3，sqlite3 由编译标签驱动注册） | https://github.com/go-gitea/gitea/blob/v28.4.0/modules/setting/database.go#L15 |
| 类型显示名映射 | https://github.com/go-gitea/gitea/blob/v28.4.0/modules/setting/database.go#L17 |
| 读取 `DB_TYPE`，原样强转、无归一化 | https://github.com/go-gitea/gitea/blob/v28.4.0/modules/setting/database.go#L56 |
| `DatabaseType` 类型 / sqlite3 常量 / 四个 `Is*` 精确比较 | https://github.com/go-gitea/gitea/blob/v28.4.0/modules/setting/database.go#L94-L111 |
| 方言 switch（mysql / postgres / mssql / sqlite3 四分支） | https://github.com/go-gitea/gitea/blob/v28.4.0/models/db/conn.go#L80-L118 |
| 拒绝分支 `unknown database type: %s` | https://github.com/go-gitea/gitea/blob/v28.4.0/models/db/conn.go#L119 |
| 错误包装 `failed to init database engine: %w` | https://github.com/go-gitea/gitea/blob/v28.4.0/models/db/engine_init.go#L52 |
| 示例文件注释枚举与示例默认值 | https://github.com/go-gitea/gitea/blob/v28.4.0/custom/conf/app.example.ini#L357 ；`L363 DB_TYPE = mysql` |

## 五、部署建议（内网 yaml）

- **写确定字符串：`postgres`**（全小写）。当前交付清单 `gitea-deploy/gitea-k3s.yaml:199-200` 已是 `GITEA__database__DB_TYPE=postgres`，**正确，无需改**。
- 禁止写法：`postgresql`、`POSTGRES`、`Postgres`、`sqlite`、`mariadb`、`tidb`——进程启动即 Fatal，Pod 起不来。
- 选错的现场现象：`migrate`/`web` 启动阶段退出码 1，日志 `failed to init database engine: unknown database type: <值>`；不是连库超时，重试 DB 连接无用，必须改配置。
- 示例文件出厂默认是 `mysql`（`app.example.ini:363`）；本平台基线外接 PostgreSQL，必须显式写 `postgres`，不要依赖默认。

## 六、实测记录

### 方法与判别法

- 每个取值起一个一次性容器：挂载最小 `app.ini`（`[security] INSTALL_LOCK=true` + `[database] DB_TYPE=<值>`，外部库另给 `HOST/NAME/USER/PASSWD`），`DB_RETRIES=1` 加速连库失败，以 `su-exec git /app/gitea/gitea migrate` 触发引擎初始化。
- 判别：出现 `PING DATABASE <type>`，或进入方言分支的参数/路径校验（`dbname is empty`、`no db name provided`、`mkdir ...`）→ **类型被接受**；出现 `unknown database type:` → **类型被拒绝**。"连不上库（connection refused）"是类型被接受后的连库失败，不计为类型拒绝。

### 代表性命令原文

```bash
# 拒绝组（以 bogusdb 为例）
docker run --rm --name q03-bogusdb \
  -v /tmp/q03/app.ini:/data/gitea/conf/app.ini \
  -e GITEA__database__DB_RETRIES=1 \
  --entrypoint sh gitea/gitea:28.4.0 -c \
  'mkdir -p /data/gitea/log /data/git /data/ssh && su-exec git /app/gitea/gitea migrate'

# 接受-外部库组（以 postgres 为例，ini 内含 HOST=127.0.0.1:5432 NAME=gitea USER=gitea PASSWD=gitea）
# 同上容器，日志：PING DATABASE postgres → dial tcp 127.0.0.1:5432: connect: connection refused
```

### 退出码与清理

| 组 | 退出码 | 说明 |
|---|---|---|
| `sqlite3`（PATH 指到 /data 可写目录） | 0 | 内嵌 SQLite 迁移成功 |
| `mysql` / `postgres` / `mssql` | 1 | 类型接受，连 127.0.0.1 对应端口被拒（容器内无外部库） |
| 全部拒绝取值 | 1 | `unknown database type: <值>` |

- 清理：所有容器 `--rm`；收尾 `docker ps -a --filter name=q03-` 复核**无残留容器**。`gitea/gitea:28.4.0` 镜像为既往测试环境既有镜像，未删除、未改动。
- 原始日志：`_evidence/q03/`（`sqlite3-path.log`、`mysql.log`、`postgres-full.log`、`mssql-full.log`、`sqlite.log`、`postgresql.log`、`mariadb.log`、`tidb.log`、`cockroach.log`、`upper-postgres.log`、`mixed-sqlite3.log`、`bogusdb.log`、`default-unset.log`、`results.json`、`results3.json`）。
- 源码留档：`_evidence/q03/src/`（`modules-setting-database.go`、`models-db-conn.go`、`models-db-engine_init.go`、`app.example.ini-db-section.txt`）。

### 未证实 / 边界

- **`DB_TYPE` 留空或整段 `[database]` 缺失**：实测被前置配置完整性校验拦下——`cmd/helper.go:56 initDB() [F] Database settings are missing from the configuration file ... complete the [database] section.`，未进到引擎层。空串在引擎层是否落到 `conn.go:119` 报 `unknown database type: `（空值）**未单独实测**；按源码 `database.go:56` 空串不匹配任何 `Is*`，应走拒绝分支。
- 未测 `mysql8`、`postgres_ssl` 等其他拼写；按源码精确匹配逻辑，非四枚举串均会拒绝。
- 本次只验 `DB_TYPE` 取值；`HOST/NAME/USER/PASSWD/SCHEMA/SSL_MODE` 等连库参数不在本报告范围。

---

## 附：对既有记录的补丁建议（由负责人落改，本报告未改动原文件）

`Gitea镜像与LFS-验证记录-20261127.md` 中 `DB_TYPE` 标"待核"处，建议改写为：

> `DB_TYPE` 仅接受 `mysql` / `postgres` / `mssql` / `sqlite3`（全小写，大小写敏感，无别名；`postgresql`、`sqlite`、`mariadb`、`tidb` 等均拒绝）。核定证据与报错原文见 `Q-03-Gitea-DB_TYPE取值-20261127.md`。
