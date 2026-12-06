# deploy/gitea · B31 测试机 Gitea（配置仓 / 项目仓后端）

B31-I03：在测试 VM（`192.168.66.10`）起一个**真 Gitea**，作为后续批次配置仓 / 项目仓的
Git 后端。本条只起后端本体；业务用户与仓库种子归 **B31-I04**，本条不建任何业务用户 / 仓库。

## 1. 边界与隔离口径

- **独立 compose 项目 `dsh-gitea`**：项目名、默认桥接网络、数据目录均与 `dsh-b30` 完全隔离；
  不加入 `dsh-net`，不挂 `dsh-b30` 任何卷，不读写 `b30-pg` / `dsh-postgres`。
- **内嵌 SQLite**（`GITEA__database__DB_TYPE=sqlite3`）：不接外部 PostgreSQL；外部 PG 等
  生产形态另立 issue。
- **LFS 显式开启**：`GITEA__server__LFS_START_SERVER=true`。该开关默认 `false`，**没有仓库级
  开关**，全平台一刀切，必须在服务端 env 显式打开。
- 端口避开既占 / 易混端口：HTTP `3300:3000`、SSH `2222:22`（不用 3000 / 3001 / 222）。
- 数据卷落宿主 `/home/raticat/dsh-gitea/data`（绑定挂载，不走命名卷）。

## 2. 前置条件

1. **先看磁盘再起栈**：根盘 139G 单盘承载 docker + containerd + Harbor，kubelet 可用
   `<15%`（约 21G）即驱逐；拉镜像 / 起栈前必须 `df -h /`，可用不足先清理，不要硬拉。
2. 端口未被占用：`ss -lntp | grep -E ':(3300|2222)\b'` 应为空。
3. 管理员凭据文件就位：VM 上 `~/.dsh-secrets/gitea.env`（权限 600），键：
   `GITEA_ADMIN_USER` / `GITEA_ADMIN_PASSWORD` / `GITEA_ADMIN_EMAIL`。
   文件不存在时由部署脚本生成随机口令，**只写该文件、不打印明文、不入库**。
   > 官方镜像不据这些 env 自动建号；镜像只把它们留在容器环境里，建号走下文「管理员初始化」。

## 3. 起停

```bash
# 起栈（在 VM 上，compose 文件放在 /home/raticat/dsh-gitea/）
cd /home/raticat/dsh-gitea
docker compose up -d
docker compose ps
docker compose logs -f gitea

# 停栈（保留绑定卷内数据）
docker compose down
# ⚠ 禁止 `docker compose down -v`：/data 是绑定挂载，删卷不影响宿主目录，但本栈口径一律不做 -v。
```

镜像 tag 可用环境变量覆盖：`GITEA_IMAGE=<repo>:<tag> docker compose up -d`；缺省
`gitea/gitea:1.24.1`。

## 4. 端口与目录

| 项 | 容器内 | 宿主 | 说明 |
|---|---|---|---|
| HTTP | 3000 | `192.168.66.10:3300` | Web / API / LFS HTTP 端点 |
| SSH | 22 | `192.168.66.10:2222` | 克隆 SSH 端口；`GITEA__server__SSH_PORT=2222` 使克隆 URL 公布该端口 |
| 数据目录 | `/data` | `/home/raticat/dsh-gitea/data` | 仓库库体 `git/`、LFS 对象 `git/lfs/`、SQLite `gitea/`、配置 `gitea/conf/` |

## 5. 管理员初始化（一次性）

栈起来后，用凭据文件里的值在容器内建管理员（幂等：已存在则跳过）：

```bash
set -a; . ~/.dsh-secrets/gitea.env; set +a
# 先查是否已建。注意：docker exec 必须带 --user git（gitea 拒绝以 root 运行）。
if ! docker exec --user git dsh-gitea gitea admin user list | awk '{print $1}' | grep -qx "$GITEA_ADMIN_USER"; then
  docker exec --user git dsh-gitea gitea admin user create \
    --username "$GITEA_ADMIN_USER" \
    --password "$GITEA_ADMIN_PASSWORD" \
    --email "$GITEA_ADMIN_EMAIL" \
    --admin --must-change-password=false
fi
```

口令只从 `gitea.env` 读，不在命令行回显、不进 shell 历史明文记录。

## 6. LFS 生效校验（冒烟）

1. 建一个临时测试仓（API basic auth，管理员账号）。
2. 克隆后：
   ```bash
   git lfs track '*.bin'
   git add .gitattributes
   # 造一个 1MB 随机 .bin
   head -c 1048576 /dev/urandom > sample.bin
   git add sample.bin && git commit -m 'lfs smoke' && git push
   ```
3. 服务端 LFS 对象落盘核验：
   ```bash
   sudo du -sh /home/raticat/dsh-gitea/data/git/lfs
   sudo ls -R /home/raticat/dsh-gitea/data/git/lfs/objects
   ```
   目录**非空**即 LFS 真的走了服务端存储（否则对象只在客户端 .git/lfs）。
4. 换一个干净目录重新克隆，工作区 `sample.bin` 应被 LFS 拉回；`git lfs ls-files` 列出该文件，
   裸看 blob 内容是 pointer（`version https://git-lfs.github.com/spec/v1` 开头）。
5. 冒烟仓验完可删；若删除，回执里注明删除动作与时间。

## 7. 与 `dsh-b30` 互不影响的核验口径

- `docker ps`：`dsh-b30` 项目容器（`dsh-platform-core` / `dsh-engine-bridge` /
  `dsh-runtime` / `dsh-postgres` / `dsh-nats` / `dsh-mongo` / `dsh-mcp-demo` 等）
  仍为 Up；`b30-2ff0e37` 镜像仍在被使用。
- 网络：`docker inspect dsh-gitea` 的网络与 `dsh-b30` 容器网络不相交（各自项目默认桥）。
- 本栈不重启、不 `down` 任何 `dsh-b30` 容器；不动 `matrix-*` / `mm-*` / `b30-pg`。

## 8. 未做项（移交，不在本条实现）

| 项 | 去处 | 说明 |
|---|---|---|
| 备份口径（SQLite + 仓库库体 + LFS 对象的定期备份 / 恢复演练） | **B32** | 本条只把数据目录落定，备份策略留空，不在此写预案。 |
| 服务端 force-push 钩子 | **另立 issue** | 本条**不实现**服务端拒绝 force-push 的钩子；`proj-*` 禁止 force push 现阶段靠**分支保护规则 + 客户端纪律**兜底，钩子作为独立议题单开。 |
| 生产形态（外部 PG、TLS、SMTP、反向代理、备份 / 监控） | 后续批次 | 测试机单机 SQLite 口径，不等同生产部署。 |
| 业务用户 / 组织 / 仓库种子（含 `proj-<slug>` 与 LFS 规则） | **B31-I04** | 本条不建业务仓。 |
| 服务端注册 / 匿名访问策略、访问控制细化 | 后续批次 | 测试联调口径，不做生产级加固。 |
