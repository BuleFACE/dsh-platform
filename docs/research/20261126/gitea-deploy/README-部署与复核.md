# Gitea 28.4.0 + PostgreSQL 16-alpine  k3s 部署与复核说明

> 适用环境：k3s v1.36.x 单节点/多节点；离线内网可直接 `kubectl apply`。
> 已在测试 VM（Debian 13.7 x86_64，k3s v1.36.5）真跑验证；ARM64 麒麟 v10 真机复核项见第 6 节。
> 部署口径为已拍板结论，本文不改判；实测偏差与残留如实标注在第 8 节。

## 1. 交付清单

| 文件 | 用途 |
| --- | --- |
| `gitea-k3s.yaml` | 完整部署清单：Namespace、Secret、PG StatefulSet+Service+PVC、Gitea StatefulSet+Service+PVC |
| `check-gitea.sh` | 离线只读复核脚本：架构/Pod/PVC/落盘路径/Service/HTTP/API/配置口径/LFS 两层/时区/CA/非 root，退出码反映不通过项 |
| 本 README | apply 步骤、参数含义、生产替换、已验证/待复核、回滚、LFS 实验最终状态 |
| `../_evidence/w2/证据.md` | 全流程实测记录（命令原文 + 实际输出 + 判定），原始日志在 `../_evidence/w2/raw/` |

## 2. 架构与口径

- 单实例 Gitea + 单实例 PostgreSQL，各 1 副本 StatefulSet。
- 两个 PVC 均走 k3s 自带 `local-path`（`WaitForFirstConsumer`），**不引 NFS**；PVC 显式 `storageClassName: local-path`。
- 配置全部走 `GITEA__<section>__<key>` 环境变量注入，**不挂载 app.ini 文件**（只读 ConfigMap 会被安装向导回写导致启动失败）。
- `INSTALL_LOCK=true` 跳过向导；不开 SSH（执行器全走 HTTPS + access token）；Actions 关闭；禁开放注册；必须登录可见；新建仓库默认私有；**内置 LFS 交付基线开启**（`LFS_START_SERVER=true`，大文件走 LFS）。
- PG 只走 ClusterIP；Gitea HTTP 走 NodePort。
- 不配 `imagePullSecret`（生产 Harbor push 免登录、yaml 无需 secret）。
- 容器时区 `TZ=Asia/Shanghai`；资源 requests/limits 保守（100m/256Mi，500m/512Mi）。

### 2.1 拓扑

```
                    NodePort 30083 (HTTP, 仅内网)
  执行器/浏览器 ───────────────────────────────► Service/gitea
                                                  │  1/1  gitea-0
                                                  │  /data  ← PVC gitea-data-gitea-0 (local-path 5Gi)
                                                  ▼
                                          Service/gitea-postgres (ClusterIP 5432)
                                                  │  1/1  gitea-postgres-0
                                                  │  /var/lib/postgresql/data ← PVC pgdata-gitea-postgres-0 (local-path 5Gi)
```

## 3. 前置条件

1. k3s 已就绪，存在 StorageClass `local-path`（本清单不创建 SC）。
   - 核对：`kubectl get sc`；`kubectl get sc local-path`。
2. 镜像已就位（离线内网先导入 containerd，或从 Harbor 拉取）。
   - 测试 VM 已导入（linux/amd64）：`gitea/gitea:28.4.0`、`postgres:16-alpine`。
   - **ARM64 真机必须使用含 arm64 清单与 blob 的镜像**；x86 镜像不可外推（见第 6 节）。
3. NodePort 未被占用：
   - 核对：`kubectl get svc -A | grep <端口>`；`ss -ltn | grep <端口>`。
   - 测试 VM 原定 30081 已被既有 `weknora/frontend`（80:30081/TCP）占用，按边界不动既有资源，清单实测改用 **30083**。真机 apply 前必须复核端口。

### 3.1 离线镜像导入（k3s containerd，与 docker 缓存互相独立）

```bash
# 打包环境（有网/有 docker）；生产 ARM64 用 arm64，x86 测试机才用 amd64
ARCH=${ARCH:-arm64}
docker pull --platform linux/${ARCH} gitea/gitea:28.4.0
docker pull --platform linux/${ARCH} postgres:16-alpine
docker save gitea/gitea:28.4.0 postgres:16-alpine -o images.tar

# 拷贝到目标机后导入 k3s containerd（需 root）
sudo k3s ctr images import images.tar
sudo k3s ctr -n k8s.io images ls | grep -E 'gitea|postgres'
```

> 注意：本地 docker 与 k3s containerd 是两套缓存；仅 `docker load` 不会进 k3s。
> 导入前若有人改过同名 tag 的平台，务必先显式 `docker pull --platform linux/${ARCH}` 再 save。
> 导出的单架构镜像在 Harbor 内不是 manifest list；ARM64 节点必须确认拉的是 arm64 那份（按 `imageID`/架构核对，不能只看 tag）。

## 4. 部署步骤

```bash
# 1. 应用清单
kubectl apply -f gitea-k3s.yaml

# 2. 等待 Pod Ready（约 25~30s）
kubectl get pods -n gitea -w

# 3. 健康检查（集群内 / 节点 IP 均可）
curl -s http://<节点IP>:30083/api/healthz
curl -o /dev/null -w '%{http_code}\n' http://<节点IP>:30083/user/login   # 期望 200

# 4. 创建管理员（容器内必须以 git 用户执行 gitea CLI；root 会被 mustNotRunAsRoot 拒绝）
kubectl exec -n gitea gitea-0 -- su-exec git /usr/local/bin/gitea admin user create \
  --username admin --password '<强口令>' --email admin@gitea.local --admin --must-change-password=false

# 5. 创建 access token（API；响应体 sha1 字段即明文 token，仅返回这一次）
curl -u 'admin:<口令>' -X POST http://<节点IP>:30083/api/v1/users/admin/tokens \
  -H 'Content-Type: application/json' \
  -d '{"name":"deploy-token","scopes":["read:user","read:repository","write:repository"]}'

# 6. 复核（脚本只读，离线可跑）
NS=gitea NODE_IP=<节点IP> NODE_PORT=30083 \
ADMIN_USER=admin ADMIN_PASS='<口令>' GITEA_TOKEN=<token> \
EXPECT_ARCH=aarch64 bash check-gitea.sh
```

## 5. 配置参数与 env 含义

| env | 段/键 | 取值 | 说明 |
| --- | --- | --- | --- |
| `GITEA__database__DB_TYPE` | `[database] DB_TYPE` | postgres | 数据库类型 |
| `GITEA__database__HOST` | `[database] HOST` | `gitea-postgres.gitea.svc.cluster.local` | PG 集群内域名 |
| `GITEA__database__NAME/USER` | `[database]` | gitea | 库名/用户 |
| `GITEA__database__PASSWD` | `[database] PASSWD` | Secret 引用 | 口令不入明文 env |
| `GITEA__server__DOMAIN` | `[server] DOMAIN` | 节点 IP/域名 | 用于生成克隆地址 |
| `GITEA__server__ROOT_URL` | `[server] ROOT_URL` | `http://<IP>:30083/` | 站点根 URL |
| `GITEA__server__DISABLE_SSH` | `[server] DISABLE_SSH` | true | 关闭 SSH 展示与服务 |
| `GITEA__server__START_SSH_SERVER` | `[server] START_SSH_SERVER` | false | 不启内置 SSH 服务 |
| `GITEA__server__LFS_START_SERVER` | `[server] LFS_START_SERVER` | true | 交付基线开启内置 LFS；出厂默认 false。注意 `[lfs] ENABLED`（`GITEA__lfs__ENABLED`）是惰性键，只写 app.ini 不注册路由，不能用它开关 LFS |
| `GITEA__actions__ENABLED` | `[actions] ENABLED` | false | 不自托管 CI Runner |
| `GITEA__service__DISABLE_REGISTRATION` | `[service] DISABLE_REGISTRATION` | true | 禁开放注册 |
| `GITEA__service__REQUIRE_SIGNIN_VIEW` | `[service] REQUIRE_SIGNIN_VIEW` | true | 必须登录才能浏览 |
| `GITEA__repository__DEFAULT_PRIVATE` | `[repository] DEFAULT_PRIVATE` | private | 新建仓库默认私有 |
| `GITEA__security__INSTALL_LOCK` | `[security] INSTALL_LOCK` | true | **段名是 `[security]`**；误写 `[installation]` 会被忽略，仍进安装页（实测踩坑） |
| `GITEA__security__SECRET_KEY` | `[security] SECRET_KEY` | Secret 引用 | 会话 Cookie/签名密钥 |
| `GITEA__security__INTERNAL_TOKEN` | `[security] INTERNAL_TOKEN` | Secret 引用 | 内部 API 签名令牌 |
| `TZ` | — | Asia/Shanghai | 容器时区 |

> `LFS_JWT_SECRET` 不在清单中设置：不设置时 Gitea 自动生成并持久化到 `/data/gitea/conf/app.ini`，非必填；如需固定密钥，用 env `GITEA__server__LFS_JWT_SECRET` 注入。

### 5.1 生产替换示例（sed）

```bash
# 镜像地址（生产 Harbor，免 pull secret）
sed -i 's#image: gitea/gitea:28.4.0#image: 192.168.11.50:30090/weknora/gitea:28.4.0#' gitea-k3s.yaml
sed -i 's#image: postgres:16-alpine#image: 192.168.11.50:30090/weknora/postgres:16-alpine#' gitea-k3s.yaml

# 访问地址（按真机节点 IP / 域名改）
sed -i 's#192.168.66.10#<真机节点IP>#g' gitea-k3s.yaml
sed -i 's#30083#<未占用 NodePort>#g' gitea-k3s.yaml

# Secret 口令与密钥（生产不要沿用演示值）
#   POSTGRES_PASSWORD：数据库口令
#   SECRET_KEY / INTERNAL_TOKEN：openssl rand -hex 32 重新生成后填入 Secret
```

Secret 生成参考（在可离线执行 openssl 的机器上）：

```bash
openssl rand -hex 32   # SECRET_KEY
openssl rand -hex 32   # INTERNAL_TOKEN
```

## 6. 已在 x86 验证 / 待 ARM64 真机复核

### 6.1 已在测试 VM（x86_64）实测通过

- 清单 `kubectl apply` 成功，幂等；两 Pod 1/1 Running，两 PVC Bound（local-path 5Gi）。
- PG ClusterIP 仅集群内可达；Gitea NodePort 对外。
- 纯 env 配置 + `INSTALL_LOCK=true` 首启跳过向导，登录页 200，ORM 初始化成功；未挂载只读 app.ini。
- 管理员创建（`su-exec git`）、API token 鉴权、仓库创建（私有）、HTTPS clone/push（token 鉴权）。
- 出厂默认对照（无任何 LFS env）：全局 LFS 关闭，batch 404、真实 `git lfs push` 在 pre-push 中止、远端无 LFS 对象目录、DB `lfs_size=0`。
- LFS 全局开启（`GITEA__server__LFS_START_SERVER=true`）：batch 200、真实 push 成功、对象落盘 `/data/git/lfs/<oid 前缀>/`、全新 clone smudge 还原且 sha256 一致、DB `lfs_size=2048`。
- **交付基线开启 LFS 后复验**：两仓库 batch upload 均 200；一条新对象（4096 字节）真实 `git lfs push` 成功（`Uploading LFS objects: 100% (1/1), 4.1 KB`）；新对象落盘 `/data/git/lfs/98/8c/988c94d8...`；`lfs_size` 2048 → 6144；app.ini 第 24 行 `LFS_START_SERVER = true`。
- 仓库层：Gitea 28.4.0 不存在仓库级 LFS 开关（DB 列、API 字段、设置页表单、二进制符号四处取证一致）。
- 全局显式关闭后 batch 回到 404，已落盘对象保留不删。
- 主进程以 `git`(uid 1000) 非 root 运行；PID1 为 s6 监管进程（预期）。
- 既有命名空间、既有 28 个 Bound PVC、既有 Service/端口未被改动。

### 6.2 只能在 ARM64 麒麟 v10 真机复核（x86 结论不外推）

| 项 | 复核要点 |
| --- | --- |
| 镜像架构 | 导入/拉取的 gitea、postgres 镜像必须含 arm64 blob；`crictl images` 与 Pod `imageID` 核对；容器内 `uname -m` = aarch64 |
| local-path 落盘 | 真机 PV 主机路径、目录属主/权限、数据持久化重建 Pod 后保留 |
| NodePort 占用 | 真机 `kubectl get svc -A` + `ss -ltn` 复核 30083（或替换端口）未被占用 |
| 时区 | 应用日志时间是否 +08；如要求系统层 `date` 也是 +08，需在镜像内补 `tzdata`（当前基础镜像缺，见 8.2） |
| 离线拉取 | Harbor `192.168.11.50:30090/weknora/` 推送/拉取链路、免登录免 secret |
| 资源配额 | 真机负载下 100m/256Mi ~ 500m/512Mi 是否够用，按监控调整 |
| 浏览器/SSO 对接 | 真机域名、反向代理、（如需要）LDAP/OAuth2 对接，本部署未涉及 |

## 7. 回滚方式

```bash
# 仅删除工作负载（保留 PVC 与数据）
kubectl delete sts -n gitea --all
kubectl delete svc -n gitea --all

# 完整卸载（含数据，不可逆）
kubectl delete -f gitea-k3s.yaml
kubectl delete pvc -n gitea gitea-data-gitea-0 pgdata-gitea-postgres-0
# 主机 local-path 残留目录（root）：
#   /var/lib/rancher/k3s/storage/pvc-*_gitea_*

# 如需关闭内置 LFS：将 GITEA__server__LFS_START_SERVER 改为 false（或删除该项）后
# 对照 gitea-k3s.yaml 的 env 列表复核，delete pod 重建
```

> 当前交付基线为 LFS 开启（STS env 19 项，含 `GITEA__server__LFS_START_SERVER=true`）；部署保留运行供复查。

## 8. 已知偏差、限制与残留

### 8.1 端口偏差

- 口径原定 NodePort 30081；实测被既有 `weknora/frontend` 占用，清单改用 30083。真机必须重新选空闲端口。

### 8.2 时区限制

- env `TZ=Asia/Shanghai` 已设；Gitea 应用日志按 +08 渲染。但基础镜像 Alpine 未装 `tzdata`，容器内系统 `date` 仍显示 UTC。若运维脚本依赖容器系统时钟，需在镜像内补 `tzdata`。

### 8.3 测试 PVC 上的 app.ini 残留（不影响全新首装）

- 测试 PVC 经历过 LFS 开/关实验，其 `/data/gitea/conf/app.ini` 曾残留实验期写入的键（惰性 `[lfs] ENABLED`、自动生成的 `LFS_JWT_SECRET`、早期误写的 `[installation] INSTALL_LOCK`）。
- 已在收尾时删除 app.ini 由 env 重新生成；**全新 PVC（生产首装）不会出现这些残留**。生产首装后可 `grep -i lfs /data/gitea/conf/app.ini` 核对基线。

### 8.4 API 端点实测情况（28.4.0）

- `/api/v1/version`：basic auth 200，返回 `{"version":"28.4.0"}`。
- `/api/v1/admin/repos`、`/api/v1/admin/config`：本版返回 404 `404 page not found`（端点缺失/更名）；仓库清单用 `/api/v1/user/repos`。
- `/api/v1/swagger`：403。
- token scope：创建时申请的 `read:repository` 未被保留；返回 scope 以响应体为准；调 `/api/v1/user` 需要 `read:user`，窄 scope token 会报 `token does not have at least one of required scope(s)`。

### 8.5 其他注意

- 密码含 `@`/`!` 等特殊字符时，不能直接拼进 git URL（会被解析成主机部分）；HTTPS 推拉请用 token 或 credential helper。
- 镜像内置 s6 监管的 system sshd 默认自启；清单用 emptyDir 遮蔽 `/etc/s6/openssh` 阻止其启动，容器内无 sshd 子进程。
- 本部署为 HTTP 内网直连，未配置 TLS/业务 CA；如需 HTTPS，在入口（反向代理/Ingress）终止 TLS 后补 `ROOT_URL` 与证书挂载。

## 9. LFS 状态摘要（出厂默认 vs 交付基线）

| 层 | Gitea 出厂默认 | 本交付基线 |
| --- | --- | --- |
| 全局 LFS 服务 | **关闭**：无任何 LFS env 时 batch upload/download 均 404（路由未注册，`web.registerWebRoutes`）；真实 push pre-push 中止；远端无对象目录；DB `lfs_size=0` | **开启**：`GITEA__server__LFS_START_SERVER=true`，两仓库 batch 200，真实 push 成功，对象落盘 `/data/git/lfs/<oid 前缀>/` |
| 生效开关 | 实测生效的是 `[server] LFS_START_SERVER`（env `GITEA__server__LFS_START_SERVER`，默认 false）；`GITEA__lfs__ENABLED` 是**惰性键**，只把 `[lfs] ENABLED` 写进 app.ini，不注册路由，带它=true 时 batch 仍 404，不能用它开关 LFS | 同左；基线显式置 true |
| 仓库层 | **无仓库级开关**：所有仓库跟随全局；`.lfsconfig` 仅客户端端点重定向，不是服务端开关 | 同左 |
| 客户端走 LFS 的条件 | 服务端开启端点不等于客户端自动走 LFS；仓库仍需 `.gitattributes`（`* filter=lfs diff=lfs merge=lfs -text`）跟踪大文件，推送才真正经 LFS | 同左 |
| 全局显式关（对照） | `LFS_START_SERVER=false`：两仓库 batch 404，无 LFS 启动日志；已落盘对象保留不删 | 基线不采用此对照态 |
| `LFS_JWT_SECRET` | 位于 `[server]` 段；未设置且 LFS 开启时自动生成并持久化到 app.ini，非必填；与 `[oauth2] JWT_SECRET` 是两个不同密钥 | 同左；不手工设置，自动生成 |
| 当前运行态 | — | 开启；数据卷保留 2 个 LFS 对象（2048 + 4096 字节），`lfs-demo` 计量 6144 |

完整命令与原始输出见 `../_evidence/w2/证据.md` 及 `../_evidence/w2/raw/`。
